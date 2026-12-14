import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { openingFixture } from './opening-fixture.mjs';
import { buildInjection } from '../extension/payload.mjs';
import { readPageScript } from '../extension/script-parts.mjs';

const require = createRequire(import.meta.url);
const geometry = require('../contour-geometry.js');
const root = await openingFixture();
const read = name => readPageScript(root, name);

test('the opening and its line worker share one copy of the contour geometry', async () => {
  const [animation, worker, html] = await Promise.all([read('animation.js'), read('animation-worker.js'), read('index.html')]);
  for (const [name, source] of [['animation.js', animation], ['animation-worker.js', worker]]) {
    assert.match(source, /=\s+ZLPreludeWindowsContourGeometry;/, `${name} uses the shared geometry`);
    for (const copy of ['function coarseVertices', 'function straightVertices', 'function splitPath', 'const noise ='])
      assert.ok(!source.includes(copy), `${name} has no private ${copy}`);
  }
  assert.match(worker, /importScripts\('contour-geometry\.js'\)/, 'a worker started from its own file loads it');
  assert.ok(html.indexOf('contour-geometry.js') < html.indexOf('animation.js'), 'the preview page loads it first');
});

test('the injected opening and worker carry the geometry in front of their own code', async () => {
  const source = await buildInjection(root, { sharedSettings: { images: { _libraryManaged: true } } });
  const start = source.indexOf('JSON.parse(') + 'JSON.parse('.length;
  let end = start + 1;
  while (source[end] !== '"') end += source[end] === '\\' ? 2 : 1;
  const payload = JSON.parse(JSON.parse(source.slice(start, end + 1)));
  assert.ok(payload.workerSource.startsWith("'use strict';\n"), 'the whole worker stays in strict mode');
  assert.ok(payload.workerSource.indexOf('const ZLPreludeWindowsContourGeometry') < payload.workerSource.indexOf('function drawMoving'));
  const mount = source.slice(end);
  assert.ok(mount.indexOf('const ZLPreludeWindowsContourGeometry') >= 0);
  assert.ok(mount.indexOf('const ZLPreludeWindowsContourGeometry') < mount.indexOf("const query = new URLSearchParams"));
});

test('contours are cut into deterministic fragments with the original span and seeds', () => {
  const paths = [
    [[0, 0], [100, 0], [100, 50]],
    [[10, 10], [10, 10], [40, 40], [70, 70]]
  ].map((points, index) => ({ points, total: geometry.pathLength(points), weightClass: index }));
  assert.equal(paths[0].total, 150);
  const span = geometry.fragmentSpan(paths);
  assert.equal(span, 18, 'short contours keep the 18-unit minimum span');
  const result = [];
  for (const path of paths) geometry.splitPath(path, span, result);
  const fragments = geometry.sortFragments(result);
  assert.ok(fragments.length > 10);
  assert.deepEqual(fragments.map(f => f.x), [...fragments.map(f => f.x)].sort((a, b) => a - b));
  for (const f of fragments) {
    assert.ok(f.points.length >= 2 && f.coarse.length >= 2 && f.coarse.length <= f.points.length);
    assert.ok(f.sx >= 0 && f.sx < 1536 && f.sy >= 0 && f.sy < 1024);
    assert.equal(f.scattered.length, f.coarse.length);
    assert.ok(Math.abs(Math.hypot(f.cs0, f.sn0) - 0.16) < 1e-12);
  }
  // Collinear vertices go; the straight run keeps only its ends.
  assert.deepEqual(geometry.straightVertices([[0, 0], [1, 1], [2, 2], [3, 3]]), [[0, 0], [3, 3]]);
});

test('the shared 2D stroke draws only fragments still in flight, one stroke each', () => {
  const calls = [];
  const ctx = new Proxy({}, { get: (_, key) => (...args) => calls.push(key), set: (_, key) => (calls.push(key), true) });
  const fragment = (x, weightClass, extra = {}) => ({
    x, y: 500, maxX: x + 5, radius: 5, weightClass, sx: 100, sy: 100, angle: 0.5, seed: 1,
    points: [[-5, 0], [5, 0]], coarse: [[-5, 0], [5, 0]], scattered: [[-0.8, 0], [0.8, 0]], ...extra
  });
  const classes = [{ width: 1, color: 'a' }, { width: 2, color: 'b' }];
  const groups = [[fragment(100, 0), fragment(1400, 0, { grounded: true })], [fragment(1500, 1)]];
  geometry.strokeMoving(ctx, groups, classes, 0.6, 1, { kx: 1, ky: 1, pixel: 1, radius: 5 });
  // p = 0.6: the left fragment has landed under the reveal; the grounded one is skipped.
  assert.equal(calls.filter(c => c === 'stroke').length, 1);
});

// The live scene of the original engine is covered by the opening until the collapse.
test('a native scene starts its frames shortly before the collapse, other motion at 3.35 s', async () => {
  const animation = await read('animation.js');
  const lead = Number(/const nativeSceneLead = ([\d.]+);/.exec(animation)?.[1]);
  assert.ok(lead >= 0.3 && lead <= 1, `the pipeline runs in step before it is uncovered (${lead} s)`);
  assert.match(animation.replace(/\s+/g,' '), /manifest\?\.rendererProfile === 'wallpaper-engine-native-v1' \? collapseStart - nativeSceneLead \* services\.setup\.timeScale : motionStart/);
  assert.match(animation, /if \(s >= services\.motion\.motionPlayAt && services\.setup\.playing\) playMotion\(\);/);
  assert.match(animation, /const motionStart = 3\.35;/);
});

// Rasterized when play() started them, the opening's layers held back the first line frames.
test('on a launch the opening layers reach the compositor before the lines start', async () => {
  const animation = await read('animation.js');
  assert.match(animation, /function stageCompositorLayers\(\)/);
  assert.match(animation, /animation\.play\(\);\s*animation\.startTime = parked;/, 'parked at their first keyframe');
  assert.match(animation.replace(/\s+/g,' '), /if \( ?layersStaged \|\| services\.setup\.playing \|\| services\.setup\.completed \|\| !services\.setup\.introActive \|\| !externalIntroStarted ?\) return;/);
  assert.match(animation, /milestone\('first-draw'\);[\s\S]{0,200}decoded\.then\(stageCompositorLayers/);
  // Every animation keeps fill 'both', so a start ahead shows exactly the paused first frame.
  for (const options of animation.match(/options = \{ duration, fill: '[a-z]+' \}/g) || []) assert.match(options, /fill: 'both'/);
});
