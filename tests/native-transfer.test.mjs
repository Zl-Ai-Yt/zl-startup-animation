import { test } from 'node:test';
import { testOutput } from './test-output.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import timingModule from '../scene-timing.js';
import nativePlayback from '../native-scene-playback.js';
import { createSceneResourceBridge } from '../extension/scene-resource-bridge.mjs';

// Keep the engine render quality and transfer only the pixels visible in the window.

const root = fileURLToPath(new URL('..', import.meta.url));
const timing = timingModule.sceneTiming();
const render4k = { width: 3840, height: 2160 };

test('frames travel at the shown size, never enlarged and never below it', () => {
  // A 1098 x 767 CSS window at 150 % shows a 16:9 cover frame at 2048 x 1152 device pixels.
  assert.deepEqual(timing.sceneTransferSize({ render: render4k, fit: 'cover', viewWidth: 1098.7, viewHeight: 767.3, dpr: 1.5 }), {
    width: 2048,
    height: 1152
  });
  // A window that shows the whole render gets it unchanged.
  assert.deepEqual(timing.sceneTransferSize({ render: render4k, fit: 'cover', viewWidth: 2560, viewHeight: 1440, dpr: 1.5 }), render4k);
  // A lower render is never enlarged.
  const render1080 = { width: 1920, height: 1080 };
  assert.deepEqual(timing.sceneTransferSize({ render: render1080, fit: 'cover', viewWidth: 1098, viewHeight: 767, dpr: 1.5 }), render1080);
  for (const [viewWidth, viewHeight, dpr, fit] of [
    [800, 600, 1, 'cover'],
    [1366, 768, 1.25, 'contain'],
    [1000, 1800, 2, 'cover']
  ]) {
    const out = timing.sceneTransferSize({ render: render4k, fit, viewWidth, viewHeight, dpr });
    assert.ok(out.width <= 3840 && out.height <= 2160);
    assert.ok(Math.abs(out.width / out.height - 16 / 9) < 0.01, 'same aspect as the render');
    const shown = fit === 'cover' ? Math.max(viewWidth * dpr, viewHeight * dpr * (16 / 9)) : Math.min(viewWidth * dpr, viewHeight * dpr * (16 / 9));
    assert.ok(out.width >= Math.min(3840, shown) - 1, 'at least as many pixels as the window shows');
  }
});

function fakePageClient() {
  const handlers = new Map(),
    replies = [];
  const client = {
    closed: false,
    targetId: 'page',
    on(name, fn) {
      handlers.set(name, fn);
      return () => handlers.delete(name);
    },
    emit(name, params) {
      handlers.get(name)?.(params);
    },
    onReply: null,
    async call(method, params) {
      if (method === 'Runtime.enable') {
        client.emit('Runtime.executionContextCreated', { context: { id: 7, auxData: { isDefault: true, frameId: 'main' } } });
        return {};
      }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Runtime.evaluate') {
        replies.push(params.expression);
        await client.onReply?.(params.expression);
        return { result: { value: true } };
      }
      return {};
    }
  };
  return { client, replies };
}

test('the next frame request is taken while the previous reply is still on its way', async () => {
  const frames = [];
  const bridge = createSceneResourceBridge({
    store: {},
    sessionId: 'abcd0123',
    nativeURL: path => 'app://fs/@fs/' + path.replace(/\\/g, '/'),
    nativeStream: () => ({
      async frame(width, height, local, pointer, output) {
        frames.push({ width, height, local, output });
        return { path: 'C:\\pkg\\Windows\\native-output\\ZL-Prelude-Windows\\' + (frames.length % 2) + '-1.bmp' };
      },
      async close() {},
      async stop() {},
      cue() {}
    })
  });
  const descriptor = bridge.select({
    selectionId: '00000000-0000-4000-8000-000000000042',
    revision: 1,
    scene: { nativeSource: 'C:\\pkg\\original.pkg', manifest: { rendererProfile: 'wallpaper-engine-native-v1', assets: [] } }
  });
  const { client, replies } = fakePageClient();
  await bridge.attach(client);
  const ask = (requestId, region = {}) =>
    client.emit('Runtime.bindingCalled', {
      name: descriptor.binding,
      executionContextId: 7,
      payload: JSON.stringify({
        version: 1,
        token: descriptor.token,
        generation: descriptor.generation,
        requestId,
        type: 'native-frame',
        width: 3840,
        height: 2160,
        outWidth: 2048,
        outHeight: 1152,
        ...region,
        local: true
      })
    });
  // The page asks for the next frame as soon as the first reply reaches it.
  client.onReply = async () => {
    if (replies.length === 1) ask('second',{outWidth:1000, fullWidth:2048, fullHeight:1152});
    await delay(5);
  };
  ask('first');
  await delay(60);
  assert.equal(frames.length, 2, 'the early request is not dropped');
  assert.deepEqual(frames[0].output, { width: 2048, height: 1152 });
  assert.deepEqual(frames[1].output, { width: 1000, height: 1152, fullWidth:2048, fullHeight:1152 });
  assert.match(replies[0], /nativeURL/);
  await bridge.close();
});

test('the player asks for the next frame while it decodes, and a pause waits for it', async () => {
  let now = 0;
  const timers = [],
    calls = [],
    decodes = [];
  const pending = [];
  const view = {
    performance: { now: () => (now += 1) },
    setTimeout(fn) {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout() {},
    addEventListener() {},
    removeEventListener() {},
    location: { protocol: 'app:' },
    devicePixelRatio: 1.5,
    innerWidth: 1098.7,
    innerHeight: 767.3,
    crypto: { randomUUID: () => 'client' },
    Image: class {
      width = 2048;
      height = 1152;
      decode() {
        return new Promise(resolve => decodes.push(resolve));
      }
    }
  };
  const canvas = { width: 0, height: 0, getContext: () => ({ drawImage() {} }) };
  const player = nativePlayback.createNativeScenePlayer({
    ownerDocument: { defaultView: view, createElement: () => canvas },
    canvas,
    manifest: { canvas: { width: 3840, height: 2160 } },
    options: { quality: '4k', fps: 60, fit: 'cover' },
    timing,
    nativeFrame({width,height,stop,local,pointer,enabled,output:out}) {
      calls.push({ width, height, stop, local, out });
      if (stop || typeof enabled === 'boolean') return Promise.resolve();
      return new Promise(resolve => pending.push(resolve));
    }
  });
  player.start();
  timers.shift()();
  await delay(0);
  assert.deepEqual(calls[0], { width: 3840, height: 2160, stop: false, local: true, out: { width: 2048, height: 1152 } });
  pending.shift()({ url: 'app://fs/@fs/C:/x/0-1.bmp' });
  await delay(0);
  assert.equal(calls.length, 2, 'the next frame is requested before this one is decoded');
  assert.equal(decodes.length, 1);
  decodes.shift()();
  await delay(0);
  assert.equal(player.getStatus().frames, 1);
  // A pause sends its stop only after the frame requested ahead has arrived, so the
  // stop is never followed by a request that would reopen the scene.
  player.pause('user');
  await delay(0);
  assert.equal(calls.filter(call => call.stop).length, 0);
  pending.shift()({ url: 'app://fs/@fs/C:/x/1-1.bmp' });
  await delay(5);
  assert.equal(calls.filter(call => call.stop).length, 1);
  assert.equal(calls.length, 3);
  player.dispose();
});

// capture.exe writes each frame it sends into the bitmap slot the frame before it did not use,
// and takes one request at a time. With two frames on their way, a request must still wait for
// the previous reply, and a slot must never be rewritten while its bitmap is being read.
test('two frames stay on their way, one request at a time, and no slot is rewritten while it is read', async () => {
  let now = 0,
    slot = 0,
    outstanding = 0,
    most = 0;
  const timers = [],
    pending = [],
    decodes = [],
    reading = [0, 0],
    problems = [];
  const view = {
    performance: { now: () => (now += 1) },
    setTimeout(fn) {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout() {},
    addEventListener() {},
    removeEventListener() {},
    location: { protocol: 'app:' },
    devicePixelRatio: 1.5,
    innerWidth: 1098.7,
    innerHeight: 767.3,
    crypto: { randomUUID: () => 'client' },
    Image: class {
      width = 2048;
      height = 1152;
      decode() {
        const s = Number(/slot-(\d)/.exec(this.src)[1]);
        reading[s]++;
        return new Promise(resolve =>
          decodes.push(() => {
            reading[s]--;
            resolve();
          })
        );
      }
    }
  };
  const canvas = { width: 0, height: 0, getContext: () => ({ drawImage() {} }) };
  const player = nativePlayback.createNativeScenePlayer({
    ownerDocument: { defaultView: view, createElement: () => canvas },
    canvas,
    manifest: { canvas: { width: 3840, height: 2160 } },
    options: { quality: '4k', fps: 60, fit: 'cover' },
    timing,
    nativeFrame({width,height,stop,local,pointer,enabled}) {
      if (stop || typeof enabled === 'boolean') return Promise.resolve();
      if (outstanding) problems.push('a request was sent before the previous reply');
      outstanding++;
      return new Promise(resolve =>
        pending.push(() => {
          outstanding--;
          const s = slot;
          slot ^= 1;
          if (reading[s]) problems.push('slot ' + s + ' was rewritten while it was read');
          resolve({ url: 'app://fs/@fs/C:/x/slot-' + s + '.bmp' });
        })
      );
    }
  });
  player.start();
  for (let i = 0; i < 80; i++) {
    for (const fn of timers.splice(0)) fn();
    await delay(0);
    // The engine answers faster than a frame is read and decoded.
    for (let reply = 0; reply < 4 && pending.length; reply++) {
      pending.shift()();
      await delay(0);
    }
    most = Math.max(most, decodes.length);
    if (decodes.length) decodes.shift()();
    await delay(0);
  }
  assert.deepEqual(problems, []);
  assert.equal(most, 2, 'two frames are read and decoded at once');
  assert.ok(player.getStatus().frames >= 60, 'frames: ' + player.getStatus().frames);
  player.dispose();
});

const gpp = 'C:\\msys64\\mingw64\\bin\\g++.exe';
function checkNative(name, libraries = []) {
  const output = testOutput;
  // MinGW cannot open a non-ASCII absolute path, and the scratch folder may have one: the
  // sources are copied next to the build and named relative to it. capture-resample.cpp
  // includes the capture program itself.
  for (const file of ['tests/' + name + '.cpp', 'extension/native-wallpaper/capture.cpp','extension/native-wallpaper/png.h','extension/native-wallpaper/bitmap.h','extension/native-wallpaper/gpu-scale.h','extension/native-wallpaper/frame-signal.h','extension/native-wallpaper/scene-window.h']) {
    mkdirSync(join(output, dirname(file)), { recursive: true });
    copyFileSync(join(root, file), join(output, file));
  }
  const env = { ...process.env, PATH: 'C:\\msys64\\mingw64\\bin;' + process.env.PATH, TEMP: output, TMP: output, TMPDIR: output };
  for (const args of [
    ['-pipe', '-O2', '-std=c++20', '-c', 'tests/' + name + '.cpp', '-o', name + '.o'],
    ['-static', name + '.o', '-o', name + '.exe', ...libraries]
  ]) {
    const build = spawnSync(gpp, args, { cwd: output, env, encoding: 'utf8', windowsHide: true, timeout: 170000 });
    assert.equal(build.status, 0, build.stdout + build.stderr);
  }
  const run = spawnSync(join(output, name + '.exe'), [], { cwd: output, env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /all ok/i);
}

test('the capture program area-averages exactly and quickly', { skip: !existsSync(gpp), timeout: 180000 }, () => {
  checkNative('capture-resample', ['-ld3d11', '-ldwmapi', '-lz', '-lwindowsapp']);
});
