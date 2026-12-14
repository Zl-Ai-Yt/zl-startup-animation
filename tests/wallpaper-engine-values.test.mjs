import { test } from 'node:test';
import { testOutput } from './test-output.mjs';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wallpaperEngineValues } from '../extension/wallpaper-engine.mjs';
import { validateSceneValues, mergeSceneProperties } from '../extension/scene-properties.mjs';

const out = join(testOutput, 'engine-values');
await mkdir(out, { recursive: true });
async function config(name, value, bom = true) {
  const path = join(out, name);
  await writeFile(path, (bom ? '\uFEFF' : '') + JSON.stringify(value), 'utf8');
  return path;
}

// The shape Wallpaper Engine writes: sections per Windows user, wproperties keyed by the
// scene.pkg path, values per monitor.
// Synthetic paths exercise separator and case normalization without local files.
const fixtureId = '0000000042';
const scene = 'X:/Fixture/steamapps/workshop/content/431960/' + fixtureId + '/scene.pkg';
const mine = { _7: '示例文本甲', showHint: false, volume: 0 };

test("the user's own values for a Workshop wallpaper are read from Wallpaper Engine's config", async () => {
  const configPath = await config('config.json', {
    someone: { wproperties: { [scene]: { Monitor0: { showHint: true } } } },
    me: { general: {}, wproperties: { [scene.replaceAll('/', '\\').toUpperCase()]: { Monitor1: {}, Monitor0: mine } } }
  });
  assert.deepEqual(await wallpaperEngineValues(fixtureId, { configPath, user: 'me' }), mine, 'this user first, any path spelling');
  assert.deepEqual(await wallpaperEngineValues(fixtureId, { configPath, user: 'nobody' }), { showHint: true });
  assert.deepEqual(await wallpaperEngineValues('111', { configPath, user: 'me' }), {}, 'another wallpaper has nothing');
});

test('a missing, broken or unrelated config gives no values and never throws', async () => {
  assert.deepEqual(await wallpaperEngineValues(fixtureId, { configPath: join(out, 'missing.json') }), {});
  const broken = join(out, 'broken.json');
  await writeFile(broken, '{not json');
  assert.deepEqual(await wallpaperEngineValues(fixtureId, { configPath: broken }), {});
  const other = await config('other.json', { me: { wproperties: { ['X:/Fixture/other/' + fixtureId + '/scene.pkg']: { Monitor0: mine } } } }, false);
  assert.deepEqual(await wallpaperEngineValues(fixtureId, { configPath: other, user: 'me' }), {}, 'only Workshop item paths');
  assert.deepEqual(await wallpaperEngineValues('../x', { configPath: other }), {});
  assert.deepEqual(await wallpaperEngineValues(fixtureId, { configPath: 'relative.json' }), {});
});

test('only known, editable options that differ from the author default become start values', () => {
  const definitions = {
    showHint: { type: 'bool', text: '示例提示', value: true },
    _7: { type: 'textinput', text: '示例文本', value: '默认文本' },
    showRate: { type: 'bool', text: '显示帧率', value: true }
  };
  const values = validateSceneValues(definitions, { ...mine, showRate: true, unknown: 1 });
  assert.deepEqual(values, { _7: '示例文本甲', showHint: false });
  const merged = mergeSceneProperties(definitions, values);
  assert.equal(merged.showHint.value, false);
  assert.equal(merged.showHint.userOverridden, true);
  assert.equal(merged.showRate.value, true, 'untouched options keep the author default');
});

test('scene import captures its cover with those values and gives them to the new item', async () => {
  const { readFile } = await import('node:fs/promises');
  // The store's entry (its options) and its import stage (the cover and the new item).
  const library = (
    await Promise.all(
      ['../extension/media-library.mjs', '../extension/media-library/import.mjs'].map(path => readFile(new URL(path, import.meta.url), 'utf8'))
    )
  ).join('\n');
  assert.match(library, /engineValues = wallpaperEngineValues/);
  assert.match(library, /originalCover\(path, meta\.sha256, info, coverProperties\(\), controller\.signal\)/);
  assert.doesNotMatch(library, /originalCover\([^)]*propertyRecord\?\.definitions/, 'no cover from the bare defaults');
  assert.match(library, /\.\.\.\(Object\.keys\(startValues\)\.length \? \{ sceneValues: startValues \} : \{\}\)/);
});
