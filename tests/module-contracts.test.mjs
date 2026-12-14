import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, readdir, mkdir, writeFile, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openingFixture } from './opening-fixture.mjs';
import { runInNewContext, Script } from 'node:vm';
import { testOutput } from './test-output.mjs';
import { createLibraryStore, MAX_MEDIA_BYTES } from '../extension/media-library.mjs';
import { DEFAULT_SCENE_PLAYBACK, validateScenePlayback } from '../extension/settings-file.mjs';
import { scriptParts, readPageScript, readPageScriptSync } from '../extension/script-parts.mjs';
import { validRenderSize } from '../shared/limits.mjs';
import defaults from '../shared/defaults.js';
import { createLibraryCore } from '../extension/media-library/core.mjs';
import { createLibrarySelection } from '../extension/media-library/selection.mjs';
import { SCENE_PORTABLE_MIME } from '../extension/scene-package.mjs';
import { buildInjection, readOpening, openingSource } from '../extension/payload.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
test('空库、服务校验和设置页共用默认值', async () => {
  const base = await mkdtemp(join(testOutput, 'fresh-'));
  const state = await createLibraryStore(base).getState();
  for (const [key, value] of Object.entries(defaults.background)) assert.equal(state[key], value, key);
  assert.deepEqual(state.scenePlayback, DEFAULT_SCENE_PLAYBACK);
  assert.deepEqual(state.scenePlayback, validateScenePlayback());
  assert.equal(MAX_MEDIA_BYTES, defaults.mediaBytes);
  const scope = {};
  runInNewContext(await readFile(join(root, 'shared/defaults.js'), 'utf8'), scope);
  assert.deepEqual(JSON.parse(JSON.stringify(scope.ZLPreludeWindowsDefaults)), defaults);
  const html = await readFile(join(root, 'tools/library-settings.html'), 'utf8');
  for (const key of ['fps', 'quality']) {
    const tag = html.split('id="scene-' + key + '"')[1].split('</select>')[0];
    assert.deepEqual(
      [...tag.matchAll(/<option value="([^"]+)"/g)].map(m => m[1]),
      defaults[key].map(String)
    );
  }
});
test('启动与设置页的模块清单完整，两个装配路径一致', async () => {
  for (const [name, parts] of Object.entries(scriptParts)) {
    const source = await readPageScript(root, name);
    assert.equal(source, readPageScriptSync(root, name));
    new Script(source);
    const factories = [...source.matchAll(/^function (create\w+)\(/gm)].map(m => m[1]);
    assert.equal(factories.length, parts.length);
    assert.deepEqual(
      [...source.matchAll(/modules\.\w+ = (create\w+)\(modules\)/g)].map(m => m[1]),
      factories
    );
  }
});
test('包读取、兼容转换和原引擎模块不存在循环依赖', async () => {
  const visited = new Set(),
    active = new Set();
  async function visit(path) {
    assert.ok(!active.has(path), relative(root, path) + ' 循环依赖');
    if (visited.has(path)) return;
    active.add(path);
    const text = await readFile(path, 'utf8');
    for (const [, file] of text.matchAll(/(?:\bfrom\s+|\bimport\s*(?:\(\s*)?)['"](\.[^'"]+\.mjs)['"]/g))
      await visit(resolve(dirname(path), file));
    active.delete(path);
    visited.add(path);
  }
  for (const n of await readdir(join(root, 'extension')))
    if (n.endsWith('.mjs')) await visit(join(root, 'extension', n));
});
test('媒体缓冲尺寸不改变 4K 播放及上下界', () => {
  for (const [w, h, ok] of [
    [3840, 2160, true],
    [8192, 2048, true],
    [8192, 2049, false],
    [16, 16, true],
    [15, 100, false],
    [1920.1, 1080, false],
    [8193, 80, false]
  ])
    assert.equal(validRenderSize(w, h), ok);
});

test('只保存贴图的便携场景保留原封面和说明', async () => {
  const directory = await mkdtemp(join(testOutput, 'texture-poster-'));
  const path = join(directory, 'items', 'fixture');
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'poster'), 'PNG');
  await writeFile(join(path, 'original.zl-prelude-windows-scene'), 'texture');
  const store = createLibrarySelection({
    directory,
    safe: async () => {},
    readJson: async () => ({ posterMime: 'image/png', contours: [] }),
    sceneRecord: async () => ({ manifest: { version: 1, rendererProfile: 'we-image-effects-v1' }, properties: {} })
  });
  const selected = await store.material(
    { items: [{ id: 'fixture', kind: 'scene', mime: SCENE_PORTABLE_MIME }] },
    'fixture'
  );
  assert.equal(selected.images.artwork, 'data:image/png;base64,UE5H');
  assert.match(selected.error, /原封面/);
  assert.equal(selected.scene, undefined);
  assert.ok(!selected.blank);
});
test('开场精简保留行号、代码内的 URL 和多行文本', async () => {
  const line = "const url = 'https://example.org/'; // keep";
  assert.equal(openingSource('  // note\r\n' + line), '\r\n' + line);
  for (const code of ['const x = `line\n// text\n`;', "const y = 'x\\\n// y';", '/*\n// x */'])
    assert.equal(openingSource(code), code);
  for (const name of ['animation.js', 'contour-geometry.js']) {
    const text = await readPageScript(root, name);
    const sent = openingSource(text);
    assert.equal(sent.split('\n').length, text.split('\n').length);
    new Script(sent);
  }
});

test('预读与直接组装的脚本逐字一致，替换页无需等待开场', async () => {
  const sharedSettings = { images: { _libraryManaged: true } };
  const options = { startupSignal: true, coverMark: true, sharedSettings };
  const root = await openingFixture();
  const direct = await buildInjection(root, options);
  assert.equal(await buildInjection(root, { ...options, opening: readOpening(root) }), direct);
  const apply = { ...options, applyOnly: true };
  assert.equal(
    await buildInjection(root, { ...apply, opening: Promise.resolve(['bad']) }),
    await buildInjection(root, apply)
  );
});
test('上次命中的封面副本发生变化时重新生成', async () => {
  const base = await mkdtemp(join(testOutput, 'poster-'));
  const source = join(base, 'poster');
  const { nativePoster } = createLibrarySelection(createLibraryCore(base));
  await writeFile(source, 'original');
  const load = async () => nativePoster(base, source, 'image/png', await stat(source));
  const first = await load();
  assert.deepEqual(await load(), first);
  await writeFile(first.path, 'modified copy');
  const second = await load();
  assert.notEqual(first.path, second.path);
  assert.equal(await readFile(second.path, 'utf8'), 'original');
});
