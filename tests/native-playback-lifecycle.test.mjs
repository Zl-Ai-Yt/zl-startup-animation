import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import playback from '../native-scene-playback.js';
import timing from '../scene-timing.js';
import inputModule from '../extension/scene-input.js';
import { hasNativePointerInteractions } from '../extension/scene-interactions.mjs';

const canvas = () => ({ getContext: () => ({ drawImage() {} }) });
const move = u => ({ u, v: 0.5, active: true });
const click = u => ({ ...move(u), click: true });
const bitmap = { ok: true, blob: async () => new Blob(['frame']) };

function page({ fetch, nativeFrame, nativePointer, pointerInteractions, sceneScripts = true, Image }) {
  const timers = new Map();
  let id = 0, emit;
  const view = {
    performance, crypto, URLSearchParams, fetch, Image,
    createImageBitmap: async () => ({ width: 320, height: 180, close() {} }),
    innerWidth: 320, innerHeight: 180, devicePixelRatio: 1,
    location: { protocol: nativeFrame ? 'app:' : 'http:', search: '' },
    setTimeout(fn, ms) { timers.set(++id, { fn, ms }); return id; },
    clearTimeout(key) { timers.delete(key); },
    addEventListener() {}, removeEventListener() {}
  };
  const player = playback.createNativeScenePlayer({
    ownerDocument: { defaultView: view }, canvas: canvas(), timing: timing.sceneTiming(),
    options: { fps: 60, sceneScripts }, nativeFrame, nativePointer, nativeEndpoint: { item: 'test', revision: 1 },
    manifest: { canvas: { width: 320, height: 180 }, pointerInteractions },
    createInput({ onPointer }) {
      emit = onPointer;
      return { setFit() {}, setEnabled() {}, dispose() {} };
    }
  });
  return {
    player, emit,
    runTimer(matches = () => true) {
      const timer = [...timers].find(([, item]) => matches(item.ms));
      assert.ok(timer, 'expected timer');
      timers.delete(timer[0]);
      timer[1].fn();
    }
  };
}

test('two real pointer releases before the next display frame retain both click positions', () => {
  const listeners = new Map(), values = [];
  const ownerDocument = {
    addEventListener(type, fn) { listeners.set(type, fn); }, removeEventListener() {},
    defaultView: { addEventListener() {}, removeEventListener() {}, performance,
      requestAnimationFrame: () => 1, cancelAnimationFrame() {} }
  };
  const input = inputModule.createSceneInput({
    ownerDocument, getRect: () => ({ left: 0, top: 0, width: 320, height: 180 }),
    manifest: { canvas: { width: 320, height: 180 } }, options: { pointerClick: true },
    immediateClicks: true, onPointer: value => values.push(value)
  });
  input.setEnabled(true);
  for (const x of [64, 192]) {
    const point = { clientX: x, clientY: 90, pointerId: 1, pointerType: 'mouse', button: 0 };
    listeners.get('pointerdown')(point);
    listeners.get('pointerup')(point);
    listeners.get('pointermove')({ ...point, clientX: 288 });
  }
  assert.deepEqual(values.filter(v => v.click).map(v => v.u), [.2, .6]);
  input.dispose();
});

test('after a blocked conversation switch draw only the newest decoded image and keep the player alive', async () => {
  let now = 1, next = 0, stopCount = 0;
  const timers = [], shown = [], sizes = [];
  const view = {
    performance:{now:()=>now}, location:{protocol:'app:'}, innerWidth:180,innerHeight:180,
    setTimeout(fn){timers.push(fn);return timers.length;},clearTimeout(){},
    addEventListener(){},removeEventListener(){},
    Image:class {width=184;height=180;async decode(){}}
  };
  const player = playback.createNativeScenePlayer({
    ownerDocument:{defaultView:view},timing:timing.sceneTiming(),options:{quality:'4k',fps:60,fit:'cover'},
    canvas:{getContext:()=>({drawImage(image){shown.push(image.src.split('?')[0]);}})},
    manifest:{canvas:{width:320,height:180}},
    async nativeFrame({width:w,height:h,stop,local,pointer,enabled,output:out}) {
      if(stop){stopCount++;return;}
      sizes.push(out);return {url:'app://fs/frame'+ ++next};
    }
  });
  player.start(); player.handoff(); timers.shift()(); await turn();
  assert.equal(next,3);
  assert.deepEqual(sizes[0],{width:184,height:180,fullWidth:320,fullHeight:180});
  now+=160; timers.shift()(); await turn();
  assert.deepEqual(shown,['app://fs/frame1','app://fs/frame3']);
  assert.equal(player.getStatus().skippedStaleFrames,1);
  now+=17;timers.shift()();await turn();
  assert.equal(shown.at(-1),'app://fs/frame4');
  assert.equal(stopCount,0);
  player.dispose();await turn();
  assert.equal(stopCount,1);
});

test('quick window switches drain both bitmap decoders before reusing a slot', async () => {
  const readers = [0, 0], finish = [], collisions = [];
  let requests = 0, stops = 0;
  class Image {
    width = 320;
    height = 180;
    decode() {
      const slot = Number(/slot(\d)/.exec(this.src)[1]);
      readers[slot]++;
      return new Promise(resolve => finish.push(() => { readers[slot]--; resolve(); }));
    }
  }
  const p = page({ Image, nativeFrame: async ({width:w,height:h,stop}) => {
    if (stop) { stops++; return; }
    const slot = requests++ % 2;
    if (readers[slot]) collisions.push(slot);
    return { url: 'app://fs/slot' + slot };
  } });
  p.player.start();
  p.runTimer();
  await turn();
  finish.shift()();
  await turn();
  assert.deepEqual(readers, [1, 1]);
  const boundary = requests;
  for (let i = 0; i < 3; i++) {
    p.player.pause('visibility');
    p.player.resume('visibility');
  }
  p.runTimer();
  await turn();
  assert.equal(requests, boundary);
  finish.pop()();
  await turn();
  assert.equal(requests, boundary, 'both slots must drain');
  finish.shift()();
  await turn();
  assert.ok(requests > boundary);
  assert.deepEqual(collisions, []);
  assert.deepEqual(readers, [1, 1]);
  p.player.dispose();
  await turn();
  assert.equal(stops, 0);
  for (const done of finish.splice(0)) done();
  await turn();
  assert.equal(stops, 1);
});

test('HTTP preview delivers clicks, subsequent motion and leave independently of frame reads', async () => {
  const posts = [], frames = [];
  const ack = Promise.withResolvers();
  const p = page({ pointerInteractions: true, fetch: async (url, init) => {
    const data = JSON.parse(init.body);
    if (url.endsWith('native-pointer')) {
      posts.push(data);
      if (posts.length === 1) await ack.promise;
    } else if (!data.stop) frames.push(data.pointer);
    return bitmap;
  } });
  p.player.handoff();
  p.emit(click(.1));
  await p.player.prepare();
  assert.equal(frames[0], undefined, 'capture reads never carry effect or pointer input');
  assert.equal(posts.length, 1);
  p.emit(click(.3));
  p.emit(click(.6));
  p.emit(move(.7));
  p.emit(move(.9));
  p.player.start();
  p.runTimer(ms => ms < 100);
  await turn();
  assert.ok(frames.every(point => point === undefined));
  p.emit({ cancel: true });
  ack.resolve();
  await turn();
  assert.deepEqual(posts.filter(p => p.pointer.click).map(p => p.pointer.u), [.1, .3, .6]);
  assert.equal(posts.at(-2).pointer.u, .9);
  assert.equal(posts.at(-1).pointer.cancel, true);
  assert.equal(new Set(posts.map(p => p.sequence)).size, posts.length);
  p.player.dispose();
});

test('preview retries a failed acknowledgement with the same sequence and releases stale input on pause', async () => {
  const posts = [];
  const p = page({ pointerInteractions: true, fetch: async (url, init) => {
    if (!url.endsWith('native-pointer')) return bitmap;
    posts.push(JSON.parse(init.body));
    return { ok: posts.length > 1 };
  } });
  await p.player.prepare();
  p.emit(click(.3));
  p.emit(click(.6));
  await turn();
  p.runTimer(ms => ms === 100);
  await turn();
  assert.deepEqual(posts.map(p => p.pointer.u), [.3, .3, .6]);
  assert.equal(posts[0].sequence, posts[1].sequence);
  assert.ok(posts[2].sequence > posts[1].sequence);
  p.player.pause('visibility');
  p.emit(click(.8));
  p.player.resume('visibility');
  p.player.start();
  p.runTimer(ms => ms < 100);
  await turn();
  assert.equal(posts.at(-1).pointer.cancel, true);
  assert.ok(posts.every(p => p.pointer.u !== .8));
  p.player.dispose();
});

test('idle scenes and unsupported effects never send pointer input; native author input uses a separate channel', async () => {
  for (const [ids, scripts, expected] of [
    [undefined, true, false], [[], true, false], [['ripple:0:0'], true, false],
    [['position:0'], false, false], [['events:0'], true, true], [['particle:1', 'ripple:0:0'], true, true]
  ]) {
    const capability = hasNativePointerInteractions(ids, scripts);
    assert.equal(capability, expected);
    const calls = [], frames = [];
    const p = page({
      pointerInteractions: capability, sceneScripts: scripts, nativePointer: value => calls.push(value),
      nativeFrame: async ({width:w,height:h,stop,local,pointer:point}) => {
        if (!stop) frames.push(point);
        return new Blob(['frame']);
      }
    });
    await p.player.prepare();
    assert.equal(typeof p.emit, expected ? "function" : "undefined");
    if (expected) for (let i = 0; i < 60; i++) p.emit(move(i / 60));
    p.player.start();
    p.runTimer();
    await turn();
    assert.equal(calls.length, expected ? 60 : 0);
    assert.ok(frames.every(point => point === undefined));
    if (expected) assert.equal(calls.at(-1).u, 59 / 60);
    p.player.dispose();
  }
});

function foregroundFixture({ quality = '4k', sceneSound = false } = {}) {
  let now = 0, serial = 0;
  const listeners = new Map(), timers = new Map(), frames = [], paints = [], controls = [];
  const ownerDocument = { hidden: false, defaultView: {
    performance: { now: () => now }, location: { protocol: 'app:' },
    innerWidth: 320, innerHeight: 180, devicePixelRatio: 1,
    createImageBitmap: async () => ({ width: 320, height: 180, close() {} }),
    setTimeout(fn, ms) { timers.set(++serial, { fn, at: now + ms }); return serial; },
    clearTimeout(id) { timers.delete(id); },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); }
  } };
  const player = playback.createNativeScenePlayer({
    ownerDocument,
    canvas: { getContext: () => ({ drawImage: () => paints.push(now) }) },
    options: { fps: 60, quality, sceneSound }, manifest: { canvas: { width: 1920, height: 1080 } },
    timing: timing.sceneTiming(),
    nativeFrame: async ({width:w,height:h,stop,local,pointer,enabled}) => {
      if (stop || typeof enabled === 'boolean') { controls.push(stop ? 'stop' : enabled); return; }
      frames.push({ now, w, h });
      return new Blob(['frame']);
    }
  });
  async function until(end) {
    for (;;) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      now = next[1].at;
      timers.delete(next[0]);
      await next[1].fn();
      await turn();
    }
    now = end;
  }
  return { player, ownerDocument, frames, paints, controls, listeners, until };
}

test('a visible muted 4K scene throttles after a real blur, stays live, and paints promptly on focus', async () => {
  const f = foregroundFixture();
  f.player.start();
  await f.until(350);
  const beforeHandoff = f.paints.length;
  f.listeners.get('blur')();
  await f.until(650);
  assert.ok(f.paints.length - beforeHandoff >= 16, 'do not throttle the opening before handing off');
  f.player.handoff();
  const beforeBlur = f.paints.length;
  await f.until(850);
  assert.ok(f.paints.length - beforeBlur >= 10, 'short blur grace should not change frame pacing');
  await f.until(950);
  const afterGrace = f.paints.length;
  await f.until(1950);
  assert.ok([11, 12, 13].includes(f.paints.length - afterGrace), 'blurred but visible still paints at 12 fps');
  assert.deepEqual(f.controls, [], 'no stop or audio control on blur');
  assert.ok(f.frames.every(({ w, h }) => w === 3840 && h === 2160), 'do not reduce native engine quality');
  const beforeFocus = f.paints.length;
  f.listeners.get('focus')();
  await f.until(1950);
  assert.equal(f.paints.length, beforeFocus + 1, 'focus does not wait for the throttled cadence');
  await f.until(2150);
  assert.ok(f.paints.length - beforeFocus >= 11, 'restore original pacing');
  f.listeners.get('blur')();
  await f.until(2250);
  f.listeners.get('focus')();
  const briefFocus = f.paints.length;
  await f.until(2700);
  assert.ok(f.paints.length - briefFocus >= 25, 'an outdated blur timer cannot throttle a focused scene');
  f.player.dispose();
  assert.equal(f.listeners.size, 0);
});

test('muted 4K retains the first two-second real hide without rendering; other qualities still retire after a second', async () => {
  for (const quality of ['4k', '1080p']) {
    const f = foregroundFixture({ quality });
    f.player.handoff();
    f.player.start();
    await f.until(50);
    f.ownerDocument.hidden = true;
    f.player.pause('visibility');
    const beforeHide = f.paints.length;
    await f.until(2250);
    assert.equal(f.paints.length, beforeHide, 'a genuinely hidden page must not capture or paint');
    assert.deepEqual(f.controls, quality === '4k' ? [] : ['stop']);
    f.ownerDocument.hidden = false;
    f.player.resume('visibility');
    await f.until(2250);
    assert.equal(f.paints.length, beforeHide + 1);
    f.player.dispose();
  }
  const f = foregroundFixture();
  f.player.handoff();
  f.player.start();
  await f.until(50);
  f.ownerDocument.hidden = true;
  f.player.pause('visibility');
  await f.until(3049);
  assert.deepEqual(f.controls, []);
  await f.until(3050);
  assert.deepEqual(f.controls, ['stop'], 'a long first hide still releases the real engine / GPU resources');
  f.player.dispose();
});

test('the authored soundtrack stops when hidden even at 4K', async () => {
  const f = foregroundFixture({ sceneSound: true });
  f.player.handoff();
  f.player.start();
  assert.equal(f.listeners.has('blur'), false);
  await f.until(100);
  f.ownerDocument.hidden = true;
  f.player.pause('visibility');
  await turn();
  assert.deepEqual(f.controls, [true, 'stop']);
  f.player.dispose();
});
