// An import's cover is the scene's first frame, drawn by Wallpaper Engine. Large scenes
// show black frames until they have loaded, and a black cover made the import fail with
// "首帧轮廓太少". These tests drive waitForSceneContent with made-up probe frames and a
// fake clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { testOutput } from './test-output.mjs';
import { join } from 'node:path';
import { bitmapStats, waitForSceneContent } from '../extension/native-wallpaper.mjs';
import { MAX_ARTWORK_DATA_URL, MAX_PREPARED_REQUEST, validateSettings } from '../extension/settings-file.mjs';

// A 24-bit top-down bitmap, as the capture program writes it; pixel(x, y) gives a grey level.
function bitmap(width, height, pixel) {
  const stride = (width * 3 + 3) & ~3,
    bytes = Buffer.alloc(54 + stride * height);
  bytes.write('BM', 0, 'latin1');
  bytes.writeUInt32LE(bytes.length, 2);
  bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14);
  bytes.writeInt32LE(width, 18);
  bytes.writeInt32LE(-height, 22);
  bytes.writeUInt16LE(1, 26);
  bytes.writeUInt16LE(24, 28);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) bytes.fill(Math.max(0, Math.min(255, Math.round(pixel(x, y)))), 54 + y * stride + x * 3, 54 + y * stride + x * 3 + 3);
  return bytes;
}
const black = () => 0;
const picture = (base, amplitude = 60, phase = 0) => (x, y) => base + amplitude * Math.sin((x + phase) / 5) * Math.cos(y / 7);

// A scene player whose probe frames come from frameAt(ms, probe): a pixel function, or
// null when the engine drew nothing new (an empty reply).
function scene(frameAt, { timeoutMs = 30000 } = {}) {
  let clock = 0,
    probe = 0,
    full = 0;
  const files = new Map(),
    player = {
      width: 3840,
      height: 2160,
      outputDir: 'probe',
      async frame(local, pointer, output) {
        assert.equal(local, true);
        if (!output) {
          full++;
          return Buffer.from('cover');
        }
        assert.ok(output.width <= 128 && output.height >= 16, 'probes are small frames');
        const pixel = frameAt(clock, probe++);
        if (!pixel) return Buffer.alloc(0);
        const name = `${probe % 2}-${probe}.bmp`;
        files.set(join(player.outputDir, name), bitmap(output.width, output.height, pixel));
        return Buffer.from(name, 'latin1');
      }
    };
  const options = {
    timeoutMs,
    now: () => clock,
    wait: async ms => {
      clock += ms;
    },
    readBitmap: async path => {
      const bytes = files.get(path);
      assert.ok(bytes, `probe file ${path} was written`);
      return bytes;
    }
  };
  return { player, options, fullFrames: () => full };
}

test('the default native importer reads real bitmap files without a mock file reader', async () => {
  await writeFile(join(testOutput,'0-1.bmp'),bitmap(128,72,picture(100)));
  let now=1;
  const player={width:1920,height:1080,outputDir:testOutput,frame:async()=>Buffer.from('0-1.bmp')};
  const result=await waitForSceneContent(player,{now:()=>now,wait:async ms=>{now+=ms;},timeoutMs:2000});
  assert.equal(result.settled,true);
});

test('bitmap statistics read brightness, contrast and detail, with row padding', () => {
  const flat = bitmapStats(bitmap(3, 2, () => 80));
  assert.equal(flat.width, 3);
  assert.equal(flat.height, 2);
  assert.ok(Math.abs(flat.mean - 80) < 0.01);
  assert.ok(flat.std < 0.01 && flat.detail < 0.01);

  const stripes = bitmapStats(bitmap(5, 4, x => (x % 2 ? 200 : 0)));
  assert.ok(Math.abs(stripes.mean - 80) < 0.01, 'two of five columns are bright');
  assert.ok(stripes.std > 90 && stripes.detail > 100);

  assert.equal(bitmapStats(Buffer.from('not a bitmap')), null);
  assert.equal(bitmapStats(bitmap(4, 4, black).subarray(0, 60)), null, 'a short file is refused');
});

test('a scene that is black while it loads gets its cover only after the picture appears', async () => {
  const { player, options } = scene(ms => (ms < 3000 ? black : picture(120)));
  const result = await waitForSceneContent(player, options);
  assert.equal(result.settled, true);
  assert.ok(result.ms >= 3000, `waited for the picture (${result.ms} ms)`);
  assert.ok(result.ms < 4500, `then took it promptly (${result.ms} ms)`);
});

test('a scene whose video layer arrives late waits for it', async () => {
  // First picture at 1 s (dim, little detail), then the video layer at 4.5 s.
  const { player, options } = scene((ms, probe) =>
    ms < 1000 ? black : ms < 4500 ? picture(105, 30, probe) : picture(123, 60, probe)
  );
  const result = await waitForSceneContent(player, options);
  assert.equal(result.settled, true);
  assert.ok(result.ms >= 4500 + 4000, `the 4 s window started again when the video arrived (${result.ms} ms)`);
});

test('a constantly animated scene settles after 4 s of content instead of timing out', async () => {
  const { player, options } = scene((ms, probe) => (ms < 600 ? black : picture(150, 60, probe * 3)));
  const result = await waitForSceneContent(player, options);
  assert.equal(result.settled, true);
  assert.ok(result.ms >= 4000 && result.ms < 6000, `${result.ms} ms`);
});

test('a still scene that stops drawing new frames settles', async () => {
  // After its first picture the engine has nothing new to show and replies empty.
  const { player, options } = scene((ms, probe) => (probe === 0 ? black : probe === 1 ? picture(140) : null));
  const result = await waitForSceneContent(player, options);
  assert.equal(result.settled, true);
  assert.ok(result.ms < 2000, `${result.ms} ms`);
});

test('a scene that never shows a picture gives up after the timeout without failing', async () => {
  const { player, options } = scene(() => black, { timeoutMs: 5000 });
  const result = await waitForSceneContent(player, options);
  assert.equal(result.settled, false);
  assert.ok(result.ms >= 5000);
});

test('cancelling an import stops the wait', async () => {
  const controller = new AbortController();
  const { player, options } = scene((ms, probe) => {
    if (probe === 2) controller.abort();
    return black;
  });
  await assert.rejects(waitForSceneContent(player, { ...options, signal: controller.signal }), { name: 'AbortError' });
});

test('the import cover is taken only after the scene has content', async () => {
  const source = readFileSync(new URL('../extension/media-library/import.mjs', import.meta.url), 'utf8');
  assert.match(source, /await waitForSceneContent\(player, \{ signal \}\);\s*return await player\.frame\(\);/);
});

test('a large first frame accepted by the settings page is accepted when saved', () => {
  // An 8K scene's cover is about 43 MiB as a data URL; both paths must accept that size.
  const page = readFileSync(new URL('../image-settings.js', import.meta.url), 'utf8');
  assert.match(page, /DATA_LIMIT\s*=\s*scope\.ZLPreludeWindowsDefaults\.artworkBytes/);
  assert.equal(MAX_ARTWORK_DATA_URL, 96 * 1024 * 1024);
  assert.ok(MAX_PREPARED_REQUEST > MAX_ARTWORK_DATA_URL + 1024 * 1024, 'room for the contours');

  const prefix = 'data:image/png;base64,',
    contours = [
      [
        [0, 0],
        [10, 10]
      ]
    ];
  const large = prefix + 'A'.repeat(44 * 1024 * 1024);
  assert.equal(validateSettings({ artwork: large, contours }).artwork.length, large.length);
  assert.throws(() => validateSettings({ artwork: prefix + 'A'.repeat(MAX_ARTWORK_DATA_URL), contours }), {
    code: 'INVALID_SETTINGS'
  });

  const server = readFileSync(new URL('../tools/settings-server.mjs', import.meta.url), 'utf8');
  for (const route of ['/api/library/prepare', '/api/library/scene/commit'])
    // The route's own body (up to the next route) reads the request with the larger limit.
    assert.match(
      server.slice(server.indexOf(`url.pathname === '${route}'`)).split('url.pathname ===')[1],
      /jsonBody\(request, MAX_PREPARED_REQUEST\)/,
      route
    );
});
