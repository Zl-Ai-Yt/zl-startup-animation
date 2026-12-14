// 首帧内容检测，避免将尚未加载完成的黑帧保存为封面。
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
// Luma statistics of a 24-bit top-down bitmap slot written by the capture program.
export function bitmapStats(bytes) {
  if (bytes.length < 54 || bytes.toString('latin1', 0, 2) !== 'BM' || bytes.readUInt16LE(28) !== 24) return null;
  const width = bytes.readInt32LE(18),
    height = Math.abs(bytes.readInt32LE(22)),
    stride = (width * 3 + 3) & ~3;
  if (width < 1 || height < 1 || bytes.length < 54 + stride * height) return null;
  const luma = new Float32Array(width * height);
  let sum = 0,
    squares = 0;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const o = 54 + y * stride + x * 3,
        value = 0.114 * bytes[o] + 0.587 * bytes[o + 1] + 0.299 * bytes[o + 2];
      luma[y * width + x] = value;
      sum += value;
      squares += value * value;
    }
  const count = width * height,
    mean = sum / count;
  let detail = 0;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (x + 1 < width) detail += Math.abs(luma[i + 1] - luma[i]);
      if (y + 1 < height) detail += Math.abs(luma[i + width] - luma[i]);
    }
  return {
    width,
    height,
    luma,
    mean,
    std: Math.sqrt(Math.max(0, squares / count - mean * mean)),
    detail: detail / count
  };
}
function lumaChange(a, b) {
  if (!a || !b || a.luma.length !== b.luma.length) return Infinity;
  let total = 0;
  for (let i = 0; i < a.luma.length; i++) total += Math.abs(a.luma[i] - b.luma[i]);
  return total / a.luma.length;
}
// Loading scenes can produce black frames. Probe at low resolution until a picture
// is present and stable, then request the full-size cover.
// Resolves with { settled, ms, probes }; never rejects except on abort or a closed scene.
export async function waitForSceneContent(
  player,
  {
    signal = undefined,
    timeoutMs = 30000,
    intervalMs = 300,
    now = Date.now,
    wait = ms => new Promise(r => setTimeout(r, ms)),
    readBitmap = readFile,
    onProbe = undefined
  } = {}
) {
  const probeWidth = Math.min(player.width, 128),
    output = {
      width: probeWidth,
      height: Math.max(16, Math.min(player.height, Math.round((probeWidth * player.height) / player.width)))
    };
  const started = now();
  let previous = null,
    steady = 0,
    contentSince = 0,
    windowStart = null,
    probes = 0;
  // More of the scene arriving shows as a jump in overall brightness or amount of detail
  // (measured: a day-night scene's video layer arrived 3.5 s after its first picture,
  // brightness 105 -> 123, detail 16 -> 24). Animation moves pixels but keeps those
  // overall figures (an orchard scene: every probe ~7 apart pixel by pixel, brightness
  // drifting only between 147 and 159 over seconds).
  const jump = (a, b, meanLimit, detailShare, detailMin) =>
    Math.abs(a.mean - b.mean) > meanLimit ||
    Math.abs(a.detail - b.detail) > Math.max(detailMin, b.detail * detailShare);
  while (now() - started < timeoutMs) {
    signal?.throwIfAborted();
    const reply = await player.frame(true, undefined, output);
    probes++;
    const name = reply.length && reply.length <= 16 ? reply.toString('latin1') : '';
    let stats = null;
    if (/^[01]-\d{1,9}\.bmp$/.test(name)) stats = bitmapStats(await readBitmap(join(player.outputDir, name)));
    // An empty reply means the engine drew nothing new: the picture is unchanged.
    const current = stats || previous,
      content = !!current && current.std >= 2.5 && current.detail >= 0.5,
      change = stats ? lumaChange(previous, stats) : 0;
    if (content) {
      // The 4 s window starts again when more of the scene arrives: a jump since the
      // previous probe, or a slow fade that has drifted far since the window began.
      const arrived =
        !!stats &&
        ((previous && jump(stats, previous, 4, 0.08, 1.5)) || (windowStart && jump(stats, windowStart, 12, 0.15, 2)));
      if (!contentSince || arrived) {
        contentSince = now();
        windowStart = current;
      }
      steady = change <= 2 ? steady + 1 : 0;
    } else {
      contentSince = 0;
      windowStart = null;
      steady = 0;
    }
    onProbe?.({
      ms: now() - started,
      mean: current?.mean,
      std: current?.std,
      detail: current?.detail,
      change,
      content,
      steady
    });
    // Settled: two unchanged looks at a picture with content, or content that has kept
    // moving only a little (video, particles, ripples) for 4 s.
    if (steady >= 2 || (contentSince && now() - contentSince >= 4000))
      return { settled: true, ms: now() - started, probes };
    if (stats) previous = stats;
    await wait(intervalMs);
  }
  return { settled: false, ms: now() - started, probes };
}
