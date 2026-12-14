import { test } from 'node:test';
import { testOutput } from './test-output.mjs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readPkg, normalizePkg } from '../extension/scene-package.mjs';
import { normalizeCompatPkg } from '../extension/scene-compat-package.mjs';
import { collectEngineAssets, ENGINE_ASSET_PREFIX } from '../extension/scene-engine-assets.mjs';
import { engineAssetReader } from '../extension/wallpaper-engine.mjs';

// A Wallpaper Engine package: length-prefixed version, entry count, then name, offset and
// size per entry, the data after the directory.
function pkg(version, files) {
  const text = value => {
    const bytes = Buffer.from(value, 'utf8'),
      length = Buffer.alloc(4);
    length.writeUInt32LE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  const u32 = value => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(value);
    return bytes;
  };
  const head = [text(version), u32(files.length)],
    data = [];
  let offset = 0;
  for (const [name, content] of files) {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(typeof content === 'string' ? content : JSON.stringify(content));
    head.push(text(name), u32(offset), u32(bytes.length));
    data.push(bytes);
    offset += bytes.length;
  }
  return Buffer.concat([...head, ...data]);
}
const scene = (objects, extra = {}) => ({
  camera: { center: '0 0 -1', eye: '0 0 0', up: '0 1 0' },
  general: { orthogonalprojection: { width: 1920, height: 1080 } },
  objects,
  ...extra
});
const base = [
  ['models/a.json', { material: 'materials/a.json' }],
  ['materials/a.json', { passes: [{ shader: 'genericimage4', textures: ['a'] }] }],
  ['materials/a.tex', Buffer.from('not decoded at import')]
];

test('every package version with a consistent directory is read', () => {
  for (const version of ['PKGV0001', 'PKGV0009', 'PKGV0017', 'PKGV0018', 'PKGV0022', 'PKGV0024', 'PKGV0031']) {
    const files = readPkg(pkg(version, [['scene.json', scene([])], ...base]));
    assert.deepEqual([...files.keys()], ['scene.json', 'models/a.json', 'materials/a.json', 'materials/a.tex'], version);
  }
  assert.throws(() => readPkg(pkg('ZIPV0001', [['scene.json', '{}']])), { code: 'PKG_FORMAT_UNSUPPORTED' });
  assert.throws(() => readPkg(Buffer.from('not a package at all')), error => ['PKG_FORMAT_UNSUPPORTED', 'PKG_CORRUPT'].includes(error.code));
});

test('entries with unusable names are left out, the rest of the package stays readable', () => {
  const files = readPkg(
    pkg('PKGV0021', [
      ['scene.json', '{}'],
      ['materials\\wind.json', '{}'],
      ['./models/b.json', '{}'],
      ['../outside.json', '{}'],
      ['materials/Wind.json', '{"second":true}'],
      ['bad:name.tex', 'x']
    ])
  );
  assert.deepEqual([...files.keys()], ['scene.json', 'materials/wind.json', 'models/b.json']);
  assert.equal(files.get('materials/wind.json').toString(), '{}', 'the first of two names that differ only in case wins');
  assert.throws(() => readPkg(pkg('PKGV0021', [['..', 'x']])), { code: 'PKG_CORRUPT' });
});

test('scenes from multiple editors go to the compatibility renderer', async () => {
  // No version field, an empty image slot on a particle layer, an engine util layer.
  const old = scene([
    { image: 'models/a.json' },
    { image: null, particle: 'particles/snow.json' },
    { image: 'models/util/composelayer.json', effects: [] }
  ]);
  const packed = pkg('PKGV0002', [['scene.json', old], ['particles/snow.json', { material: 'materials/a.json' }], ...base]);
  const result = await normalizePkg(packed, {});
  assert.equal(result.manifest.rendererProfile, 'we-browser-compat-v1');
  assert.equal(result.manifest.format, 'zl-prelude-windows-scene');
  assert.equal(result.manifest.version, 1);
  assert.deepEqual(result.manifest.cache, { parserVersion: 1, manifestVersion: 1, scriptPolicy: 'sandboxed' });
  assert.equal(result.manifest.stats.layerCount, 3);
  assert.equal(result.manifest.stats.particleCount, 1);
  for (const version of [0, 1, 3, 4, 5, 7]) {
    const next = await normalizeCompatPkg(pkg('PKGV0024', [['scene.json', scene([{ image: 'models/a.json' }], { version })], ...base]), {});
    assert.equal(next.manifest.entry, 'scene.json', 'scene.json version ' + version);
  }
  await assert.rejects(normalizeCompatPkg(pkg('PKGV0024', [['scene.json', scene([{ image: 'models/a.json' }], { version: 'x' })], ...base]), {}), {
    code: 'PKG_CORRUPT'
  });
  await assert.rejects(normalizeCompatPkg(pkg('PKGV0024', [['scene.json', scene([{ image: 'models/missing.json' }])], ...base]), {}), {
    code: 'SCENE_ASSET_MISSING'
  });
});

test("the engine's own assets a scene needs travel with it when an engine is installed", async () => {
  const engine = new Map(
    Object.entries({
      'materials/util/white.tex': 'white',
      'materials/particle/halo.tex': 'halo',
      'materials/util/noise.tex': 'noise',
      'materials/particle/drop.json': JSON.stringify({ passes: [{ shader: 'genericparticle', textures: ['particle/halo'] }] }),
      'shaders/genericparticle.frag': '#include "common.h"\nuniform sampler2D g_Texture1; // {"material":"noise","default":"util/noise"}\n',
      'shaders/genericparticle.vert': '#include "common.h"\n',
      'shaders/genericimage4.frag': 'void main() {}',
      'shaders/common.h': '#define M_PI 3.14',
      'effects/shine/effect.json': JSON.stringify({ passes: [{ material: 'materials/effects/shine.json' }] }),
      'materials/effects/shine.json': JSON.stringify({ passes: [{ shader: 'effects/shine', textures: [] }] }),
      'fonts/Segment7Standard.otf': 'font',
      'scripts/unrelated.js': 'never asked for'
    }).map(([path, content]) => [path, Buffer.from(content)])
  );
  const asked = [];
  const read = async path => (asked.push(path), engine.get(path) ?? null);
  const content = scene([
    { image: 'models/a.json', effects: [{ file: 'effects/shine/effect.json' }] },
    { particle: 'particles/rain.json' },
    { text: { value: '12:00' }, font: 'fonts/Segment7Standard.otf' },
    { text: 'x', font: 'systemfont_arial' }
  ]);
  const files = [['scene.json', content], ['particles/rain.json', { material: 'materials/particle/drop.json' }], ...base];
  const taken = await collectEngineAssets(readPkg(pkg('PKGV0023', files)), content, read);
  assert.deepEqual(
    [...taken.keys()].sort(),
    [
      'effects/shine/effect.json',
      'fonts/Segment7Standard.otf',
      'materials/effects/shine.json',
      'materials/particle/drop.json',
      'materials/particle/halo.tex',
      'materials/util/noise.tex',
      'materials/util/white.tex',
      'shaders/common.h',
      'shaders/genericimage4.frag',
      'shaders/genericparticle.frag',
      'shaders/genericparticle.vert'
    ]
  );
  assert.ok(!asked.includes('materials/a.tex') && !asked.includes('scripts/unrelated.js'), 'only what the scene refers to and the package lacks is asked for');
  // Stored under their own prefix; the effect that is only in the engine no longer refuses the scene.
  const withEngine = await normalizeCompatPkg(pkg('PKGV0023', files), { engineAssets: read });
  const paths = withEngine.manifest.resourceIndex.map(entry => entry.path);
  assert.ok(paths.includes(ENGINE_ASSET_PREFIX + 'materials/particle/halo.tex') && paths.includes(ENGINE_ASSET_PREFIX + 'fonts/Segment7Standard.otf'));
  assert.ok(paths.includes('materials/a.tex') && !paths.includes(ENGINE_ASSET_PREFIX + 'materials/a.tex'));
  assert.equal(withEngine.manifest.compatibility.issues.length, 3);
  await assert.rejects(normalizeCompatPkg(pkg('PKGV0023', files), {}), { code: 'SCENE_FEATURE_UNSUPPORTED' });
  const plain = await normalizeCompatPkg(pkg('PKGV0023', [['scene.json', scene([{ image: 'models/a.json' }])], ...base]), {});
  assert.equal(plain.manifest.compatibility.issues.length, 4, 'without an engine the stand-ins are named');
});

test('the engine asset reader stays inside the assets folder', async () => {
  const read = engineAssetReader(fileURLToPath(new URL('../extension/', import.meta.url)));
  assert.ok((await read('integrity.mjs'))?.length > 100);
  for (const path of ['../README.md', '..\\README.md', 'host/../../README.md', 'C:/Windows/win.ini', '', 'missing.bin', null]) assert.equal(await read(path), null, String(path));
});

test('the workshop list tells scenes, videos and unsupported items apart and stays inside the folder', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { listWorkshop, workshopFile } = await import('../extension/workshop.mjs');
  // A fixed folder in this run's scratch folder (tests/test-output.mjs).
  const folder = join(testOutput, 'workshop-list');
  const item = async (id, project, files) => {
    await mkdir(join(folder, id), { recursive: true });
    await writeFile(join(folder, id, 'project.json'), JSON.stringify(project));
    for (const [name, bytes] of Object.entries(files)) await writeFile(join(folder, id, name), bytes);
  };
  {
    await item('101', { type: 'scene', title: 'A scene', preview: 'preview.jpg' }, { 'scene.pkg': 'PKGV', 'preview.jpg': 'x' });
    await item('102', { type: 'Video', title: 'A video', file: 'clip.mp4' }, { 'clip.mp4': 'x' });
    await item('103', { type: 'web', title: 'A page', file: 'index.html' }, { 'index.html': 'x' });
    await item('104', { type: 'video', title: 'Escapes', file: '../101/scene.pkg' }, {});
    await item('not-an-id', { type: 'scene' }, { 'scene.pkg': 'x' });
    const items = Object.fromEntries((await listWorkshop(folder)).map(entry => [entry.id, entry]));
    assert.deepEqual(Object.keys(items).sort(), ['101', '102', '103', '104']);
    assert.deepEqual([items['101'].kind, items['101'].file, items['101'].preview], ['scene', 'scene.pkg', 'preview.jpg']);
    assert.deepEqual([items['102'].kind, items['102'].file], ['video', 'clip.mp4']);
    assert.equal(items['103'].kind, 'unsupported');
    assert.ok(items['103'].reason);
    assert.equal(items['104'].kind, 'unsupported');
    assert.equal((await workshopFile(folder, '101', 'file')).name, 'scene.pkg');
    assert.equal((await workshopFile(folder, '102', 'project')).mime, 'application/json');
    assert.equal(await workshopFile(folder, '104', 'file'), null);
    assert.equal(await workshopFile(folder, '../101', 'file'), null);
    assert.equal(await workshopFile(folder, '103', 'file'), null);
  }
});

test('scene sound is off unless turned on, and its volume stays between 0 and 1', async () => {
  const { validateScenePlayback, DEFAULT_SCENE_PLAYBACK } = await import('../extension/settings-file.mjs');
  assert.equal(DEFAULT_SCENE_PLAYBACK.sceneSound, false);
  assert.equal(validateScenePlayback({}).sceneSound, false);
  assert.deepEqual(
    (({ sceneSound, sceneVolume }) => [sceneSound, sceneVolume])(validateScenePlayback({ sceneSound: true, sceneVolume: 0.25 })),
    [true, 0.25]
  );
  for (const bad of [{ sceneSound: 'yes' }, { sceneVolume: 1.5 }, { sceneVolume: -0.1 }, { sceneVolume: '0.4' }])
    assert.throws(() => validateScenePlayback(bad), { code: 'INVALID_SETTINGS' });
});

test('native portable scenes preserve the original render assets byte for byte and reject a substituted source', async () => {
  const { createHash } = await import('node:crypto');
  const { encodePng } = await import('../extension/scene-assets.mjs');
  const { inspectNativePackage, nativeManifest } = await import('../extension/native-wallpaper.mjs');
  const { normalizePortable, writeSceneZip } = await import('../extension/scene-package.mjs');
  const original = pkg('PKGV0022', [
    ['scene.json', scene([{ model: 'models/a.mdl' }])],
    ['models/a.mdl', Buffer.from([0, 255, 64])]
  ]);
  const info = inspectNativePackage(original);
  const cover = await encodePng(2, 2, Buffer.alloc(16, 255));
  const hash = createHash('sha256').update(original).digest('hex');
  const manifest = nativeManifest(info, hash, 'Native test', cover);
  const entries = new Map([
    ['original.pkg', original],
    ['textures/cover.png', cover],
    ['manifest.json', Buffer.from(JSON.stringify(manifest))]
  ]);
  const normalized = await normalizePortable(await writeSceneZip(entries));
  assert.deepEqual(normalized.blobs.get('native.pkg'), original);
  assert.deepEqual(normalized.poster, cover);
  entries.set('original.pkg', Buffer.from('different'));
  await assert.rejects(normalizePortable(await writeSceneZip(entries)), { code: 'SCENE_ASSET_MISSING' });
});
