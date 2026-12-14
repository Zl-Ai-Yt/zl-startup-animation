import { test } from 'node:test';
import assert from 'node:assert/strict';
import tracer from '../image-settings.js';

const { vectorize } = tracer;
// The first tracer: one global threshold, ranking by raw contrast, 4000 lines.
const first = { adapt: 0, crowd: 0, busyLength: 0, weakLength: 0, weakRough: 0, halo: 2, maxPaths: 4000, maxPoints: 60000 };

// A picture with a subject and a texture: a soft disc on the left (one long, smooth
// contour) and a field of small hard specks on the right.
function picture(width = 1280, height = 720) {
  const rgba = new Uint8Array(width * height * 4).fill(255);
  const put = (x, y, v) => {
    const i = (y * width + x) * 4;
    rgba[i] = rgba[i + 1] = rgba[i + 2] = v;
  };
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) put(x, y, 110);
  for (let y = 180; y < 540; y++)
    for (let x = 150; x < 510; x++) {
      const d = Math.hypot(x - 330, y - 360);
      if (d < 180) put(x, y, d > 176 ? 110 + (180 - d) * 12 : 158);
    }
  let seed = 12345;
  const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (let n = 0; n < 2500; n++) {
    const x = 660 + Math.floor(random() * 600),
      y = 10 + Math.floor(random() * 696);
    for (let dy = 0; dy < 4; dy++) for (let dx = 0; dx < 4; dx++) put(x + dx, y + dy, 235);
  }
  return { rgba, width, height };
}

const length = points => points.slice(1).reduce((sum, p, i) => sum + Math.hypot(p[0] - points[i][0], p[1] - points[i][1]), 0);
// Contour space is 1536 x 1024 whatever the picture's size; the specks lie right of x = 780.
const inTexture = points => points.reduce((sum, p) => sum + p[0], 0) / points.length > 780;

test('the tracer spends its lines on the subject, not on texture', () => {
  const { rgba, width, height } = picture();
  const before = vectorize(rgba, width, height, first),
    report = {},
    after = vectorize(rgba, width, height, undefined, report);
  const specksBefore = before.contours.filter(inTexture).length,
    specksAfter = after.contours.filter(inTexture).length;
  assert.ok(specksBefore > 1000, `the first tracer drew the specks (${specksBefore})`);
  assert.ok(specksAfter < specksBefore / 4, `texture is mostly left out now (${specksAfter} of ${specksBefore})`);
  // The disc's outline is still there, as a long line with one of the bolder pens.
  const subject = after.contours.map((points, index) => ({ points, weight: after.weights[index] })).filter(c => !inTexture(c.points));
  const outline = subject.reduce((best, c) => (length(c.points) > length(best.points) ? c : best), subject[0]);
  assert.ok(length(outline.points) > 800, 'the disc outline is one long contour');
  assert.ok(outline.weight >= 0.5, `it is drawn with a bold pen (weight ${outline.weight})`);
  assert.ok(report.pool >= report.selected && report.selected === after.contours.length);
});

test('line art stays inside the limits the settings file accepts', () => {
  const { rgba, width, height } = picture();
  const { contours, weights } = vectorize(rgba, width, height);
  assert.equal(contours.length, weights.length);
  assert.ok(contours.length > 0 && contours.length <= 8000);
  assert.ok(weights.every(weight => weight >= 0 && weight <= 1));
  assert.ok(contours.every(points => points.length >= 2 && points.every(([x, y]) => x >= 0 && x <= 1536 && y >= 0 && y <= 1024)));
});

// Two small outlined figures with dark eyes on a plain background.
// The nearly zero median edge energy makes each short feature appear
// disproportionately busy. The energy floor must keep the small details
// even when very few pixels contain edges.
function flatPicture(width = 2560, height = 1440) {
  const rgba = new Uint8Array(width * height * 4).fill(255);
  const put = (x, y, v) => {
    const i = (y * width + x) * 4;
    rgba[i] = rgba[i + 1] = rgba[i + 2] = v;
  };
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) put(x, y, 214);
  const eyes = [];
  for (const [cx, cy] of [[700, 820], [800, 860]]) {
    for (let y = cy - 60; y <= cy + 60; y++)
      for (let x = cx - 60; x <= cx + 60; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d <= 50) put(x, y, d > 45 ? 40 : 150);
      }
    for (const ex of [cx - 18, cx + 18]) {
      eyes.push([(ex * 1536) / width, ((cy - 8) * 1024) / height]);
      for (let y = cy - 14; y <= cy - 2; y++)
        for (let x = ex - 6; x <= ex + 6; x++) if (Math.hypot(x - ex, y - cy + 8) <= 5) put(x, y, 30);
    }
  }
  return { rgba, width, height, eyes };
}

test('small features on a mostly flat picture are not taken for texture', () => {
  const { rgba, width, height, eyes } = flatPicture();
  const centre = points => [0, 1].map(k => points.reduce((sum, p) => sum + p[k], 0) / points.length);
  const drawn = result =>
    eyes.filter(([ex, ey]) => result.contours.some(points => Math.hypot(...centre(points).map((v, k) => v - [ex, ey][k])) < 6))
      .length;
  assert.equal(drawn(vectorize(rgba, width, height, { energyFloor: 0 })), 0, 'without the floor the eyes were lost');
  assert.equal(drawn(vectorize(rgba, width, height)), eyes.length, 'every eye is drawn');
});

test('the energy floor leaves pictures with ordinary detail unchanged', () => {
  // Busy enough that its median cell energy is above the floor: the floor must not apply.
  const width = 640,
    height = 360,
    rgba = new Uint8Array(width * height * 4).fill(255);
  let seed = 99;
  const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const v = 120 + 60 * Math.sin(x / 7) * Math.cos(y / 9) + 30 * random();
      const i = (y * width + x) * 4;
      rgba[i] = rgba[i + 1] = rgba[i + 2] = v;
    }
  assert.deepEqual(vectorize(rgba, width, height), vectorize(rgba, width, height, { energyFloor: 0 }));
});

test('the first tracer is still reachable through its options', () => {
  const { rgba, width, height } = picture(640, 360);
  const one = vectorize(rgba, width, height, first),
    two = vectorize(rgba, width, height, first);
  assert.deepEqual(one, two, 'tracing is deterministic');
  assert.ok(one.contours.length > 0);
});
