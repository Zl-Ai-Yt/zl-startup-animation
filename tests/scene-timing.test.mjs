import { test } from 'node:test';
import assert from 'node:assert/strict';
import timing from '../scene-timing.js';

const { createFramePacer, sceneOutputSize, sceneFps, sceneTiming } = timing;

// Feeds one second of refreshes at `hz` after a warm-up second; returns drawn fps.
function drawnFps(fps, hz) {
  const pacer = createFramePacer(fps);
  let now = 0,
    draws = 0;
  for (let i = 0; i < hz * 2; i++) {
    now += 1000 / hz;
    if (pacer.step(now) >= 0 && i >= hz) draws++;
  }
  return { draws, ...pacer.stats() };
}

test('fps targets are normalized to 0, 30 or 60', () => {
  assert.deepEqual([0, 30, 60, 45, '60', undefined, null, -1].map(sceneFps), [0, 30, 60, 30, 30, 30, 30, 30]);
  const pacer = createFramePacer(45);
  assert.equal(pacer.fps, 30);
  assert.equal(pacer.setFps(60), 60);
});

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} ≉ ${expected}`);

test('frames land on whole display refreshes', () => {
  const panel = drawnFps(60, 165);
  assert.equal(panel.draws, 55);
  assert.equal(panel.refreshesPerFrame, 3);
  near(panel.displayIntervalMs, 1000 / 165);
  assert.equal(drawnFps(30, 165).refreshesPerFrame, 6);
  assert.equal(drawnFps(60, 144).refreshesPerFrame, 2);
  assert.equal(drawnFps(30, 60).draws, 30);
  assert.equal(drawnFps(60, 60).draws, 60);
  assert.equal(drawnFps(0, 240).draws, 240);
});

test('the refresh estimate ignores dropped and stalled frames', () => {
  const pacer = createFramePacer(60);
  let now = 0;
  for (let i = 0; i < 60; i++) {
    now += i % 10 === 0 ? 1000 / 165 + 40 : 1000 / 165; // occasional long frames
    pacer.step(now);
  }
  near(pacer.stats().displayIntervalMs, 1000 / 165);
  pacer.step(now + 500); // a stall longer than 50 ms is not a sample
  near(pacer.stats().displayIntervalMs, 1000 / 165);
});

test('the first refresh after reset draws with a zero delta', () => {
  const pacer = createFramePacer(30);
  assert.equal(pacer.step(100), 0);
  assert.equal(pacer.step(116), -1);
  assert.ok(Math.abs(pacer.step(133) - 0.033) < 1e-9);
  pacer.reset();
  assert.equal(pacer.step(5000), 0);
});

test('auto quality renders the fitted window at device pixels', () => {
  const view = { quality: 'auto', ratio: 16 / 9, viewWidth: 1792, viewHeight: 1008, dpr: 1.25 };
  assert.deepEqual(sceneOutputSize({ ...view, fit: 'cover' }), { width: 2240, height: 1260 });
  const tall = { quality: 'auto', ratio: 16 / 9, viewWidth: 800, viewHeight: 1200, dpr: 1 };
  assert.deepEqual(sceneOutputSize({ ...tall, fit: 'cover' }), { width: 2144, height: 1206 });
  assert.deepEqual(sceneOutputSize({ ...tall, fit: 'contain' }), { width: 800, height: 450 });
});

test('every size stays within 3840 px and keeps the aspect ratio', () => {
  for (const quality of ['auto', '720p', '1080p', '4k'])
    for (const ratio of [32 / 9, 21 / 9, 16 / 9, 1, 9 / 16])
      for (const fit of ['cover', 'contain'])
        for (const [viewWidth, viewHeight, dpr] of [
          [3840, 2160, 2],
          [1280, 720, 1],
          [0, 0, 0]
        ]) {
          const size = sceneOutputSize({ quality, ratio, fit, viewWidth, viewHeight, dpr });
          const label = JSON.stringify({ quality, ratio, fit, viewWidth, viewHeight, dpr, size });
          assert.ok(size.width <= 3840 && size.height <= 3840 && size.width >= 16 && size.height >= 16, label);
          assert.ok(Math.abs(size.width / size.height - ratio) / ratio < 0.02, label);
        }
  assert.deepEqual(sceneOutputSize({ quality: '1080p', ratio: 16 / 9 }), { width: 1920, height: 1080 });
  assert.deepEqual(sceneOutputSize({ quality: '4k', ratio: 16 / 9 }), { width: 3840, height: 2160 });
  assert.deepEqual(sceneOutputSize({ quality: '720p', ratio: 1 }), { width: 720, height: 720 });
});

test('the serialized factory is self-contained', () => {
  // The payload sends sceneTiming as source text into the page and the worker.
  const copy = new Function(`return (${sceneTiming})();`)();
  assert.deepEqual(Object.keys(copy).sort(), ['createFramePacer', 'sceneFps', 'sceneOutputSize', 'sceneTransferSize', 'visibleTransfer']);
  assert.deepEqual(copy.visibleTransfer({width:2275,height:1280},960,1280),
    {width:965,height:1280,fullWidth:2275,fullHeight:1280});
  assert.deepEqual(copy.visibleTransfer({width:1280,height:2275},1280,960),
    {width:1280,height:965,fullWidth:1280,fullHeight:2275});
  assert.deepEqual(copy.visibleTransfer({width:1920,height:1080},1920,1080), {width:1920,height:1080});
  assert.deepEqual(copy.sceneOutputSize({ quality: '1080p', ratio: 2 }), { width: 2160, height: 1080 });
  // The transfer size also works from the serialized copy (it calls sceneOutputSize).
  assert.deepEqual(
    copy.sceneTransferSize({ render: { width: 3840, height: 2160 }, fit: 'cover', viewWidth: 1098.7, viewHeight: 767.3, dpr: 1.5 }),
    { width: 2048, height: 1152 }
  );
});

test('watching the refresh rate before playback paces the very first frames', () => {
  const pacer = createFramePacer(60);
  let now = 0,
    known = false;
  // Prepared but not playing: only observed, nothing drawn.
  for (let i = 0; i < 40 && !known; i++) {
    now += 1000 / 165;
    known = pacer.observe(now);
  }
  assert.equal(known, true);
  near(pacer.stats().displayIntervalMs, 1000 / 165);
  // Playback starts: the first refresh draws, then every third one (55 fps on 165 Hz).
  pacer.reset();
  const drawn = [];
  for (let i = 0; i < 12; i++) {
    now += 1000 / 165;
    drawn.push(pacer.step(now) >= 0);
  }
  assert.deepEqual(drawn, [true, false, false, true, false, false, true, false, false, true, false, false]);
});

test('without that watch a 60 fps target draws every refresh of a fast display at first', () => {
  const pacer = createFramePacer(60);
  let now = 0,
    draws = 0;
  for (let i = 0; i < 12; i++) {
    now += 1000 / 165;
    if (pacer.step(now) >= 0) draws++;
  }
  assert.equal(draws, 12);
});
