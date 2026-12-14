import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readPageScript } from '../extension/script-parts.mjs';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const source = await readPageScript(packageRoot, 'animation.js');

// Pulls a top-level declaration out of the opening's closure by brace matching.
function extract(start) {
  const at = source.indexOf(start);
  assert.ok(at >= 0, `missing ${start}`);
  let depth = 0,
    i = at;
  for (; i < source.length; i++) {
    const c = source[i];
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) break;
    }
  }
  return source.slice(at, i + 1) + ';';
}
const code = [
  'const duration = 6920;',
  'const clamp = n => Math.max(0, Math.min(1, n));',
  'const smooth = n => { const t = clamp(n); return t * t * (3 - 2 * t); };',
  extract('const milestones = ['),
  extract('function progress(t) {'),
  extract('function hudText(t) {'),
  'const hudStepMs = 1000 / 30;',
  extract('function hudKeyframes(values, value) {'),
  extract('function stackText(node, texts, whole) {'),
  'return { hudText, hudKeyframes, stackText, hudStepMs, duration };'
].join('\n');
const hud = new Function(code)();

// A tiny DOM: enough for stackText to build its cells.
function element(tag) {
  return {
    tag,
    className: '',
    textContent: '',
    children: [],
    append(...nodes) {
      this.children.push(...nodes);
    }
  };
}
const doc = { createElement: element, createTextNode: text => ({ text }) };
function host() {
  return {
    ownerDocument: doc,
    parts: [],
    replaceChildren(...parts) {
      this.parts = parts;
    }
  };
}
// Value of a stepped keyframe list at progress x (steps(1, end): each value holds).
function opacityAt(frames, x) {
  let value = frames[0].opacity;
  for (const frame of frames) if (frame.offset <= x) value = frame.opacity;
  return value;
}
// The text a viewer sees: static text plus the visible glyph of every cell.
function visibleText(node, animations, x) {
  const byGlyph = new Map(animations);
  return node.parts
    .map(part => {
      if ('text' in part) return part.text;
      const shown = part.children.filter(child => child.className === 'hud-glyph' && opacityAt(byGlyph.get(child), x) === 1);
      assert.ok(shown.length <= 1, 'at most one glyph per cell');
      return shown[0]?.textContent ?? '';
    })
    .join('');
}

test('compositor HUD glyphs spell the same text as the timeline values', () => {
  const steps = Math.ceil(hud.duration / hud.hudStepMs) + 1;
  const samples = Array.from({ length: steps }, (_, i) => hud.hudText(Math.min(hud.duration, i * hud.hudStepMs + 0.5)));
  for (const [key, whole] of [['ratio', false], ['phase', true], ['timecode', false]]) {
    const node = host();
    const animations = hud.stackText(node, samples.map(sample => sample[key]), whole);
    assert.ok(animations.length > 0, key);
    for (const [, frames] of animations) {
      assert.equal(frames[0].offset, 0);
      assert.equal(frames.at(-1).offset, 1);
      for (let i = 1; i < frames.length; i++) assert.ok(frames[i].offset >= frames[i - 1].offset);
    }
    for (let i = 0; i < steps; i++) {
      // Anywhere inside step i the viewer sees sample i.
      const x = Math.min(1, (i * hud.hudStepMs + hud.hudStepMs / 2) / hud.duration);
      if (i * hud.hudStepMs + hud.hudStepMs / 2 > hud.duration) continue;
      assert.equal(visibleText(node, animations, x), samples[i][key], `${key} at step ${i}`);
    }
  }
});

test('the HUD text keeps its known values', () => {
  assert.deepEqual(hud.hudText(0), { ratio: '00.00%', phase: '勾勒轮廓', timecode: '00:00:00' });
  assert.equal(hud.hudText(3200).phase, '填充色彩');
  assert.equal(hud.hudText(4000).phase, '合成画面');
  assert.deepEqual(hud.hudText(6920), { ratio: '100.00%', phase: '画面就绪', timecode: '00:06:27' });
});
