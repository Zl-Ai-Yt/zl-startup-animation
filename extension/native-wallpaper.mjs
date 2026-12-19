import { requireSceneAccess } from './update/guards.mjs';
import { validRenderSize } from '../shared/limits.mjs';
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { stat, mkdir, mkdtemp, copyFile, writeFile, rename } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { inspectNativeFile, writeNativePackage } from './native-package.mjs';
import {
  scopedPath,
  claimFrameSlots,
  releaseFrameSlots,
  nativeCacheTouchMs,
  pruneNativeCache
} from './native-storage.mjs';
export {
  nativeCacheTouchMs,
  nativeCacheIdleMs,
  pruneNativeCache,
  claimFrameSlots,
  releaseFrameSlots
} from './native-storage.mjs';
export { bitmapStats, waitForSceneContent } from './native-cover.mjs';
export {
  inspectNativeFile,
  inspectNativePackage,
  writeNativePackage,
  validateNativeManifest,
  nativeManifest,
  nativeProfile
} from './native-package.mjs';
import { fileURLToPath } from 'node:url';
import { locateWallpaperEngine } from './wallpaper-engine.mjs';
import { adaptInteractions, hasNativePointerInteractions, pointerProperties } from './scene-interactions.mjs';
import { nativePointer } from './native-pointer.mjs';
const codeRoot = fileURLToPath(new URL('../', import.meta.url));
// Setup can stage a library outside the app. Always check the same binaries
// that playback will use, independently of Steam's Workshop location.
const copied = join(codeRoot, 'Windows', 'wallpaper-engine', 'wallpaper64.exe');
const capture = join(codeRoot, 'extension', 'native-wallpaper', 'capture.exe');
async function hasComponent(path) {
  try {
    const info = await stat(path);
    return info.isFile() && info.size > 0;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}
export async function nativeSceneIssue() {
  if (!(await hasComponent(copied))) {
    if (!(await hasComponent(join(codeRoot, 'index.html'))))
      return {
        code: 'SETUP_REQUIRED',
        message: '此目录尚未准备好。请从已安装的 ZL-Prelude\\app 打开「修改图片配置.bat」。尚未安装时请先运行「安装.bat」。'
      };
    return {
      code: 'ENGINE_REQUIRED',
      message: '此副本缺少 Wallpaper Engine 场景组件。请确认 Steam 已安装 Wallpaper Engine，再从已安装的 ZL-Prelude\\app 运行「安装.bat」补齐组件。'
    };
  }
  if (!(await hasComponent(capture)))
    return { code: 'CAPTURE_REQUIRED', message: '场景捕获组件 capture.exe 缺失或不完整，请检查安装包是否完整。' };
  return null;
}
const sha = buffer => createHash('sha256').update(buffer).digest('hex');
function playbackChanges(info, options, properties) {
  let changed = adaptInteractions(info, options.interactions, properties, options.sceneScripts !== false);
  function stripScripts(obj) {
    if (!obj || typeof obj !== 'object') return;
    for (const k of Object.keys(obj)) {
      if (k === 'script' && typeof obj[k] === 'string') {
        delete obj[k];
        changed = true;
      } else stripScripts(obj[k]);
    }
  }
  if (options.sceneScripts === false) stripScripts(info.scene);
  for (const o of info.scene.objects) {
    if (!Array.isArray(o?.sound)) continue;
    if (options.sceneSound !== true) {
      o.sound = [];
      changed = true;
    } else if (Number.isFinite(options.sceneVolume) && options.sceneVolume !== 1) {
      const volume = o.volume;
      if (volume && typeof volume === 'object') volume.value = (Number(volume.value) || 0) * options.sceneVolume;
      else o.volume = (typeof volume === 'number' ? volume : 1) * options.sceneVolume;
      changed = true;
    }
  }
  if (changed) info.files.set('scene.json', Buffer.from(JSON.stringify(info.scene)));
  return changed;
}
// One owner, one original preview window and a single outstanding lossless frame.
// Files belong to the selected library item; the renderer never supplies an input path.
export async function openNativeScene({
  root,
  source,
  sourceHash,
  properties,
  options = {},
  width,
  height,
  info,
  signal
}) {
  requireSceneAccess(root);
  if (!validRenderSize(width, height)) throw Error('原版场景输出尺寸无效。');
  signal?.throwIfAborted();
  await scopedPath(root, source);
  const issue = await nativeSceneIssue();
  if (issue) throw Object.assign(new Error(issue.message), { expose: true, status: 503, code: issue.code });
  const installedEngine = locateWallpaperEngine().catch(() => null);
  // Keep playback copies with their owner so discarding an upload also retires
  // its cache. Leave room for the engine's own nested shader hash filenames.
  const base = join(dirname(source), 'w');
  await scopedPath(root, base);
  await mkdir(base, { recursive: true });
  const identity = await stat(source, { bigint: true });
  const key = sha(
    Buffer.from(
      JSON.stringify([
        'zl-prelude-windows-playback-v1',
        options.interactions ?? null,
        sourceHash || String(identity.size) + ':' + String(identity.mtimeNs),
        properties || null,
        options.sceneScripts !== false,
        options.sceneSound === true,
        options.sceneSound === true ? (options.sceneVolume ?? 1) : 1
      ])
    )
  ).slice(0, 24);
  const directory = join(base, key),
    title = 'ZL-Prelude-Windows-WE-' + randomUUID().replaceAll('-', '');
  const outputDir = join(resolve(root), 'Windows', 'native-output', title);
  const bridge = hasNativePointerInteractions(options.interactions, options.sceneScripts);
  let proc,
    pointerBridge,
    usedTimer = null,
    markUsed = null,
    closed = false,
    closing = null,
    waiting = null,
    ended = false,
    stderr = '',
    buffer = [],
    received = 0,
    expected = 0,
    readerError;
  function reject(cause) {
    readerError = cause;
    if (waiting) {
      clearTimeout(waiting.timer);
      waiting.reject(cause);
      waiting = null;
    }
  }
  function onData(chunk) {
    buffer.push(chunk);
    received += chunk.length;
    if (!expected && received >= 4) {
      const first = buffer[0].length >= 4 ? buffer[0] : Buffer.concat(buffer, received);
      if (first !== buffer[0]) buffer = [first];
      expected = first.readUInt32LE(0) + 4;
      if (expected > width * height * 4 + 65536) {
        reject(Error('原版帧长度异常。'));
        close();
        return;
      }
    }
    if (expected && received >= expected) {
      const packet = buffer.length === 1 ? buffer[0] : Buffer.concat(buffer, received);
      if (received !== expected || !waiting) {
        reject(Error('原版帧协议异常。'));
        close();
        return;
      }
      const w = waiting;
      clearTimeout(w.timer);
      waiting = null;
      buffer = [];
      received = expected = 0;
      w.resolve(packet.subarray(4));
    }
  }
  const abort = () => {
    void close();
  };
  async function dispose() {
    closed = true;
    signal?.removeEventListener('abort', abort);
    clearInterval(usedTimer);
    reject(Error('原版场景已关闭。'));
    if (proc && !ended) {
      proc.stdin.end();
      await new Promise(done => {
        if (ended) return done();
        proc.once('close', done);
      });
    }
    // The playback copy was in use until now (see pruneNativeCache).
    await markUsed?.();
    try {
      await releaseFrameSlots(root, outputDir);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  function close() {
    pointerBridge?.close();
    return (closing ||= dispose().catch(e => {
      console.error('原版会话收尾：', e.message);
    }));
  }
  try {
    await scopedPath(root, join(directory, 'project.json'));
    await scopedPath(root, join(directory, 'scene.pkg'));
    try {
      await stat(join(directory, 'project.json'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      const stage = await mkdtemp(join(base, 'prep-'));
      let published = false;
      try {
        if (!info) info = await inspectNativeFile(source, bridge, signal);
        const sceneFile = join(stage, 'scene.pkg');
        if (playbackChanges(info, options, properties) || info.files.renamedEntry)
          await writeNativePackage(sceneFile, info.files, source, signal);
        else await copyFile(source, sceneFile);
        await writeFile(
          join(stage, 'project.json'),
          JSON.stringify({
            type: 'scene',
            file: 'scene.json',
            title: 'Wallpaper',
            general: { properties: bridge ? pointerProperties(properties) : properties || {} }
          }),
          { flag: 'wx' }
        );
        try {
          await rename(stage, directory);
          published = true;
        } catch (race) {
          await stat(join(directory, 'project.json')).catch(() => {
            throw race;
          });
        }
      } finally {
        if (!published) {
          const trash = join(resolve(root), '待删除', '原版播放准备');
          await scopedPath(root, join(trash, title));
          await mkdir(trash, { recursive: true });
          await rename(stage, join(trash, title));
        }
      }
    }
    const usedPath = join(base, key + '.used');
    await scopedPath(root, usedPath);
    markUsed = () => writeFile(usedPath, '').catch(() => {});
    await markUsed();
    if (!closed) {
      usedTimer = setInterval(markUsed, nativeCacheTouchMs);
      usedTimer.unref?.();
    }
    pruneNativeCache(root, base, key).catch(() => {});
    signal?.throwIfAborted();
    const installed = await installedEngine;
    signal?.throwIfAborted();
    requireSceneAccess(root);
    const installedPath = installed ? join(installed.root, 'wallpaper64.exe') : copied;
    // The interactions' pointer goes to the engine through one resident `capture.exe --control`
    // (see native-pointer.mjs); the engine's own control client stays as the fallback.
    if (bridge)
      pointerBridge = nativePointer(copied, title, properties, spawn, {
        channel: () =>
          spawn(
            capture,
            ['--control', title, copied, installedPath],
            {
              cwd: codeRoot,
              windowsHide: true,
              stdio: ['pipe', 'pipe', 'ignore']
            }
          )
      });
    proc = spawn(
      capture,
      [title, copied, installedPath, String(width), String(height), directory, outputDir],
      { cwd: codeRoot, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    proc.on('error', reject);
    proc.stdin.on('error', reject);
    proc.stderr.on('data', chunk => {
      stderr = (stderr + chunk.toString()).slice(-2048);
      if (process.env.ZL_PRELUDE_WINDOWS_NATIVE_FRAME_TIMING) process.stderr.write(chunk);
    });
    proc.stdout.on('data', onData);
    proc.once('close', () => {
      pointerBridge?.close();
      ended = true;
      reject(
        Error(
          stderr.includes('WALLPAPER_ENGINE_NOT_RUNNING')
            ? '请启动 Wallpaper Engine 后重新打开场景。'
            : '原版渲染窗口已结束。' + stderr.trim()
        )
      );
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) {
      await close();
      signal.throwIfAborted();
    }
    let directoryReady,
      firstFrame = true,
      outputWidth = width,
      outputHeight = height,
      fullWidth = width,
      fullHeight = height,
      // Once the page supplies its own pointer channel, do not replay frame input.
      immediatePointer = false,
      earlyPointer = null;
    const earlyClicks = [];
    const validPointer = point =>
      point && (point.cancel === true || [point.u, point.v].every(n => Number.isFinite(n) && n >= 0 && n <= 1));
    return {
      title,
      width,
      height,
      outputDir,
      close,
      // A pointer update straight from the page, sent to the engine without waiting for the
      // next frame request (which waits for the engine's next frame, up to 1/15 s).
      pointer(point) {
        if (closed || ended || !pointerBridge || !validPointer(point)) return;
        immediatePointer = true;
        if (firstFrame) {
          if (point.click || !!point.down !== !!earlyPointer?.down) {
            if (earlyClicks.length === 8) earlyClicks.shift();
            earlyClicks.push(point);
          }
          earlyPointer = point;
        } else pointerBridge.update(point);
      },
      get pointerDelivery() {
        return pointerBridge ? pointerBridge.delivery : null;
      },
      // output: the bitmap size for local frames ({width, height}, at most the render
      // size). The capture program area-averages the render down to it; the scene keeps
      // rendering at width x height.
      async frame(local = false, pointer, output) {
        if (closed || ended || readerError) return Promise.reject(readerError || Error('原版引擎已退出。'));
        if (waiting) return waiting.promise;
        if (local) {
          await (directoryReady ||= claimFrameSlots(root, outputDir));
          if (closed) throw Error('原版场景已关闭。');
        }
        if (waiting) throw Error('原版画面请求正在执行。');
        let accept, fail;
        const promise = new Promise((r, j) => {
          accept = r;
          fail = j;
        });
        waiting = {
          promise,
          resolve: accept,
          reject: fail,
          timer: setTimeout(() => {
            reject(Error('原版画面读取超时。'));
            close();
          }, 30000)
        };
        const readCommand = local ? 'L' : 'F';
        if (local) {
          const ow = Number.isInteger(output?.width) ? Math.max(16, Math.min(width, output.width)) : width,
            oh = Number.isInteger(output?.height) ? Math.max(16, Math.min(height, output.height)) : height;
          const fw = output?.fullWidth ?? ow,
            fh = output?.fullHeight ?? oh;
          if (
            ![fw, fh].every(Number.isInteger) ||
            fw < ow ||
            fw > width ||
            fh < oh ||
            fh > height ||
            (fw - ow) % 2 ||
            (fh - oh) % 2 ||
            (fw !== ow && fh !== oh)
          ) {
            reject(Error('原版画面裁剪范围无效。'));
            return promise;
          }
          if (ow !== outputWidth || oh !== outputHeight || fw !== fullWidth || fh !== fullHeight) {
            const crop = fw !== ow || fh !== oh;
            const size = Buffer.alloc(crop ? 9 : 5);
            size[0] = crop ? 86 : 83; // 'V' visible part of the grid, 'S' whole grid
            size.writeUInt16LE(ow, 1);
            size.writeUInt16LE(oh, 3);
            if (crop) {
              size.writeUInt16LE(fw, 5);
              size.writeUInt16LE(fh, 7);
            }
            proc.stdin.write(size);
            outputWidth = ow;
            outputHeight = oh;
            fullWidth = fw;
            fullHeight = fh;
          }
        }
        if (!firstFrame && !immediatePointer && validPointer(pointer)) pointerBridge?.update(pointer);
        // Capture only reads the engine's frame. There are no pointer or effect
        // commands on this pipe; author input goes to pointerBridge instead.
        proc.stdin.write(readCommand);
        if (firstFrame) {
          const bytes = await promise;
          firstFrame = false;
          const first = earlyPointer || (immediatePointer || !validPointer(pointer) ? null : pointer);
          for (const click of earlyClicks) pointerBridge?.update(click);
          if (first && first !== earlyClicks.at(-1)) pointerBridge?.update(first);
          earlyClicks.length = 0;
          earlyPointer = null;
          return bytes;
        }
        return promise;
      }
    };
  } catch (e) {
    await close();
    throw e;
  }
}
