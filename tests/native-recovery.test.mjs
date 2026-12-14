import { test } from 'node:test';
import { testOutput } from './test-output.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { setImmediate as settled } from 'node:timers/promises';
import playback from '../native-scene-playback.js';
import timing from '../scene-timing.js';
import { createNativeStream } from '../extension/native-stream.mjs';
import { createLibraryRuntime } from '../extension/library-runtime.mjs';

function testWindow(fps = 60, decodeMs = 0, sceneSound = false) {
  let now = 100, id = 0, stops = 0, frame = async () => ({ url: 'bitmap' });
  const timers = new Map(), listeners = new Map(), paints = [], controls = [];
  function later(fn, delay) {
    timers.set(++id, { fn, at: now + delay });
    return id;
  }
  const view = {
    performance: { now: () => now }, setTimeout: later, clearTimeout: key => timers.delete(key),
    requestAnimationFrame: fn => later(fn, 1000 / 144), cancelAnimationFrame: key => timers.delete(key),
    addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name),
    location: { protocol: 'app:' }, devicePixelRatio: 1, innerWidth: 1920, innerHeight: 1080,
    Image: class { width = 1920; height = 1080; async decode() { now += decodeMs; } }
  };
  const doc = { defaultView: view, hidden: false };
  const player = playback.createNativeScenePlayer({
    ownerDocument: doc, canvas: { width: 1920, height: 1080, getContext: () => ({ drawImage: () => paints.push(now) }) },
    manifest: { canvas: { width: 1920, height: 1080 } }, timing: timing.sceneTiming(), options: { fps, sceneSound },
    nativeFrame: async ({width:w,height:h,stop,local,pointer,enabled}) => {
      if (stop) { stops++; controls.push('stop'); return; }
      if (typeof enabled === 'boolean') { controls.push(enabled); return; }
      return frame();
    }
  });
  return {
    player, paints, timers, listeners, controls, doc, get stops() { return stops; }, readWith(fn) { frame = fn; },
    advance(ms) { now += ms; },
    get nextDelay() { return Math.min(...[...timers.values()].map(event => event.at - now)); },
    async next() {
      assert.ok(timers.size, 'expected a scheduled callback');
      const [key, event] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      timers.delete(key);
      now = Math.max(now, event.at);
      await event.fn(now);
      await settled();
    }
  };
}

test('thirty focus changes, quick hide/returns and long minimizations each resume the same player', async () => {
  const win = testWindow(), p = win.player;
  await p.prepare();
  p.start();
  for (const mode of ['focus', 'brief', 'long']) {
    for (let i = 0; i < 30; i++) {
      const before = win.paints.length;
      if (mode === 'focus') win.listeners.get('focus')();
      else {
        win.doc.hidden = true;
        p.pause('visibility');
        if (mode === 'long') await win.next();
        win.doc.hidden = false;
        p.resume('visibility');
      }
      await win.next();
      assert.equal(win.paints.length, before + 1, mode);
      assert.equal(win.stops, mode === 'long' ? i + 1 : 0);
    }
  }
  p.dispose();
  assert.equal(win.timers.size, 0);
});

test('only repeated short silent hides retain the scene for up to five seconds', async () => {
  const win = testWindow(), p = win.player;
  await p.prepare();
  p.start();
  p.pause('visibility');
  assert.equal(win.nextDelay, 1000);
  await win.next();
  assert.equal(win.stops, 1);
  win.advance(350);
  p.resume('visibility');
  await win.next();

  p.pause('hidden');
  assert.equal(win.nextDelay, 5000);
  win.advance(1350);
  p.resume('hidden');
  await win.next();
  assert.equal(win.stops, 1);
  p.pause('hidden');
  await win.next();
  assert.equal(win.stops, 2);
  p.resume('hidden');
  await win.next();
  p.pause('visibility');
  assert.equal(win.nextDelay, 1000, 'a long absence ends repeat-switch mode');
  p.resume('visibility');
  await win.next();
  win.advance(10100);
  p.pause('visibility');
  assert.equal(win.nextDelay, 1000, 'the repeat-switch allowance expires on screen');
  p.dispose();
});

test('manual pause while hidden retires the silent scene immediately and just once', async () => {
  const win = testWindow(), p = win.player;
  await p.prepare();
  p.start();
  p.pause('visibility');
  p.resume('visibility');
  await win.next();
  p.pause('visibility');
  assert.equal(win.nextDelay, 5000);
  p.pause('user');
  p.resume('visibility');
  await settled();
  assert.equal(win.stops, 1);
  assert.equal(win.timers.size, 0);
  p.resume('user');
  await win.next();
  p.pause('visibility');
  assert.equal(win.nextDelay, 1000);
  p.dispose();
});

test('a late frame error after returning is ignored; an active transient failure retries', async () => {
  const win = testWindow(), p = win.player;
  await p.prepare();
  p.start();
  const delayed = Promise.withResolvers();
  win.readWith(() => delayed.promise);
  const drawing = win.next();
  await settled();
  p.pause('visibility');
  p.resume('visibility');
  delayed.reject(Error('old frame timed out'));
  await drawing;
  assert.equal(p.getStatus().error, null);
  win.readWith(async () => { throw Error('current frame timed out'); });
  await win.next();
  assert.equal(win.paints.length, 1);
  assert.equal(win.stops, 1);
  win.readWith(async () => ({ url: 'recovered' }));
  await win.next();
  assert.equal(win.paints.length, 2);
  assert.equal(p.getStatus().error, null);
  p.dispose();
});

test('fixed rate includes decode time; follow-display uses the refresh callback', async () => {
  for (const [fps, cost, period] of [[60, 12, 1000 / 60], [30, 12, 1000 / 30], [0, 0, 1000 / 144]]) {
    const win = testWindow(fps, cost);
    await win.player.prepare();
    win.player.start();
    for (let i = 0; i < 12; i++) await win.next();
    assert.ok(Math.abs(win.player.getStatus().frameIntervalsMs.median - period) < 0.001);
    win.player.dispose();
  }
});

test('focus rearms a player after its bounded retries are exhausted', async () => {
  const win = testWindow(), p = win.player;
  await p.prepare();
  p.start();
  win.readWith(async () => { throw Error('unavailable'); });
  for (let i = 0; i < 4; i++) await win.next();
  assert.ok(p.getStatus().error);
  assert.equal(win.timers.size, 0);
  win.readWith(async () => ({ url: 'back' }));
  win.listeners.get('focus')();
  await win.next();
  assert.equal(p.getStatus().error, null);
  assert.equal(win.paints.length, 2);
  p.dispose();
});

test('a sounding background stops when hidden and restores the audio cue once after the stop', async () => {
  const win = testWindow(60, 0, true), p = win.player;
  await p.prepare();
  p.handoff();
  p.start();
  await win.next();
  p.pause('visibility');
  p.resume('visibility');
  p.resume('opening');
  await win.next();
  assert.deepEqual(win.controls, [true, 'stop', true]);
  p.dispose();
});

test('an unknown window warms only the engine, without a speculative 4K read', async () => {
  const calls = [];
  let opens = 0;
  const stream = createNativeStream('root', {images:{},scene:{manifest:{}}}, async () => {
    opens++;
    return {outputDir:'buffer',close:async()=>{},frame:async (local,pointer,output)=>{
      calls.push(output);return Buffer.from('0-1.bmp');
    }};
  });
  stream.preload(3840,2160,true,Promise.resolve(null));
  await settled();
  assert.equal(opens,1);
  assert.equal(calls.length,0);
  const actual={width:1650,height:1152,fullWidth:2048,fullHeight:1152};
  await stream.frame(3840,2160,true,undefined,actual);
  assert.deepEqual(calls,[actual]);
  assert.equal(opens,1);
  await stream.close();
});

test('the actual page outruns a late size estimate or a slow engine without a duplicate read', async () => {
  for (const slow of ['hint','engine','cancel']) {
    const hint=Promise.withResolvers(),opening=Promise.withResolvers(),calls=[];
    let closed=0;
    const stream=createNativeStream('root',{images:{},scene:{manifest:{}}},async()=>{
      if(slow!=='hint')await opening.promise;
      return {outputDir:'buffer',close:async()=>{closed++;},frame:async (local,pointer,out)=>{
        calls.push(out);return Buffer.from('1-2.bmp');
      }};
    });
    const guessed={width:1744,height:1161}, actual={width:1650,height:1152,fullWidth:2048,fullHeight:1152};
    stream.preload(3840,2160,true,slow==='hint'?hint.promise:guessed);
    await settled();
    const answer=slow==='cancel'?stream.close():stream.frame(3840,2160,true,undefined,actual);
    opening.resolve();hint.resolve(guessed);
    await answer;await settled();
    assert.deepEqual(calls,slow==='cancel'?[]:[actual]);
    await stream.close();assert.equal(closed,1);
  }
});

test('a failed speculative engine open does not disable the real first frame', async () => {
  let opens=0;
  const stream=createNativeStream('root',{images:{},scene:{manifest:{}}},async()=>{
    if(!opens++)throw Error('cold start');
    return {outputDir:'buffer',close:async()=>{},frame:async()=>Buffer.from('1-2.bmp')};
  });
  stream.preload(1920,1080,true,{width:1280,height:720}); await settled();
  assert.match((await stream.frame(1920,1080,true)).path,/1-2\.bmp$/);
  assert.equal(opens,2);await stream.close();
});

test('in-flight preload matches render, output pixels and encoding before reuse', async () => {
  const small = { width: 1280, height: 720 }, large = { width: 2560, height: 1440 };
  for (const [out, local, expected] of [[small, true, 1], [large, true, 2], [small, false, 2]]) {
    const delayed = Promise.withResolvers(), calls = [];
    const stream = createNativeStream('root', { images: {}, scene: { manifest: {} } }, async () => ({
      outputDir: 'buffer', close: async () => {},
      async frame(asBitmap, pointer, size) {
        calls.push([asBitmap, size]);
        if (calls.length === 1) await delayed.promise;
        return Buffer.from(asBitmap ? '0-1.bmp' : 'PNG');
      }
    }));
    stream.preload(3840, 2160, true, small);
    await settled(); // the speculative request has reached capture.exe
    const answer = stream.frame(3840, 2160, local, undefined, out);
    await settled();
    assert.equal(calls.length, 1);
    delayed.resolve();
    const result = await answer;
    assert.equal(calls.length, expected);
    assert.deepEqual(calls.at(-1), [local, out]);
    if (local) assert.match(result.path, /0-1\.bmp$/);
    else assert.equal(result.toString(), 'PNG');
    await stream.close();
  }
});

test('heartbeat tolerates isolated timeouts and revalidates the page after three consecutive misses', async t => {
  const output = testOutput;
  await mkdir(output, { recursive: true });
  const root = await mkdtemp(join(output, 'heartbeat-'));
  const noop = async () => {};
  const selection = { blank: true, images: {}, selectionId: null, revision: 1, commit: noop, rollback: noop };
  const store = { safe: noop, quarantine: noop, getState: async () => ({ revision: 1 }), prepareSelection: async () => selection };
  let heartbeat, missed = false;
  t.mock.method(globalThis, 'setInterval', (fn, ms) => { assert.equal(ms, 15000); heartbeat = fn; return { unref() {} }; });
  const runtime = await createLibraryRuntime({ root, store, buildInjection: async () => 'test' });
  const closers = [];
  const client = {
    closed: false, on: () => () => {}, onClose: fn => closers.push(fn),
    close() { this.closed = true; for (const fn of closers) fn(); },
    async call(method, params) {
      if (params?.expression?.includes('?.status()')) {
        if (missed) throw Error('temporary timeout');
        return { result: { value: { librarySessionId: runtime.id } } };
      }
      return { result: { value: { installed: true } } };
    }
  };
  try {
    await runtime.install(client, {});
    await runtime.ready({ ready: true, libraryRevision: 1, librarySessionId: runtime.id, librarySelectionId: null });
    for (const miss of [true, true, false, true, true]) {
      missed = miss;
      await heartbeat();
      assert.equal(client.closed, false);
    }
    await heartbeat();
    assert.equal(client.closed, true);
    assert.equal(runtime.closed, false);
    assert.equal(await runtime.whenLost(), true);
  } finally { await runtime.close(); }
});

test('rotation counts a scene poster that is actually installed, but retries if no poster was shown', async () => {
  const output = testOutput;
  await mkdir(output, { recursive: true });
  for (const imageBytes of [0, 45]) {
    const root = await mkdtemp(join(output, 'rotation-poster-'));
    const noop = async () => {};
    const actions = [];
    const selection = {
      blank: true, images: {}, selectionId: 'example', revision: 1,
      commit: async () => actions.push('commit'),
      rollback: async () => actions.push('rollback')
    };
    const store = { safe: noop, quarantine: noop, getState: async () => ({ revision: 1 }), prepareSelection: async () => selection };
    const runtime = await createLibraryRuntime({ root, store, buildInjection: async () => 'test' });
    try {
      const client = {
        closed: false, on: () => () => {}, onClose() {}, close() { this.closed = true; },
        async call() { return { result: { value: { installed: true } } }; }
      };
      await runtime.install(client, {});
      const status = { ready: true, wallpaper: true, imageBytes,
        libraryRevision: 1, librarySessionId: runtime.id, librarySelectionId: 'example',
        scene: { error: { message: '原引擎未能动态播放' } } };
      await runtime.ready(status);
      assert.equal(actions.at(-1), imageBytes ? 'commit' : 'rollback');
    } finally { await runtime.close(); }
  }
});
