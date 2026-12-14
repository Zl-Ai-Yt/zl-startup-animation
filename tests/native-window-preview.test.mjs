import assert from 'node:assert/strict';
import { testOutput } from './test-output.mjs';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSettingsServer } from '../tools/settings-server.mjs';
import { createNativeWindowPreview } from '../extension/native-window-preview.mjs';
import { inspectNativePackage, nativeManifest, writeNativePackage } from '../extension/native-wallpaper.mjs';
import { encodePng } from '../extension/scene-assets.mjs';
import { SCENE_PORTABLE_MIME, writeSceneZip } from '../extension/scene-package.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
async function fixture(t, { platform = 'win32', failOpen = false } = {}) {
  const out = testOutput;
  await mkdir(out, { recursive: true });
  const settingsRoot = await mkdtemp(join(out, 'native-window-'));
  const engine = join(settingsRoot, 'installed-engine');
  await mkdir(engine);
  await writeFile(join(engine, 'wallpaper64.exe'), 'fake engine');
  const calls = [], results = [];
  const server = await createSettingsServer({
    root, settingsRoot, onLibraryChange: async () => false,
    makeNativeWindow: ({ library }) => createNativeWindowPreview({
      library, platform, lookup: async () => ({ root: engine }),
      run: async (exe, args) => {
        calls.push([exe, args]);
        if (args[1] !== 'openWallpaper') return;
        if (failOpen) throw Error('CLI timed out');
        const file = args[3];
        if (!file.endsWith('project.json')) {
          results.push(await readFile(file));
          return;
        }
        const project = JSON.parse(await readFile(file, 'utf8'));
        results.push({ project, bytes: await readFile(join(file, '..', 'scene.pkg')) });
      }
    })
  });
  t.after(async () => { await server.close().catch(() => {}); await rm(settingsRoot, { recursive: true, force: true }); });
  const { library } = server, cover = await encodePng(32, 18, Buffer.alloc(32 * 18 * 4, 255));
  const prepared = { artwork: 'data:image/png;base64,' + cover.toString('base64'), contours: [[[0, 0], [1, 1]]] };
  async function add(name, mime, bytes, scene = false) {
    const { id } = await library.upload(Readable.from([bytes]), { name, mime, length: bytes.length });
    if (scene) await library.prepareScene(id);
    await library.finishImport(id, prepared);
    return id;
  }
  async function scene() {
    const source = join(settingsRoot, 'source.pkg');
    const model = {
      general: { orthogonalprojection: { width: 32, height: 18 } },
      objects: [{ name: 'author handler', solid: true, text: { script: 'export function cursorDown(e) {}' } }]
    };
    await writeNativePackage(source, new Map([['scene.json', Buffer.from(JSON.stringify(model))]]));
    const pkg = await readFile(source);
    const manifest = nativeManifest(inspectNativePackage(pkg), createHash('sha256').update(pkg).digest('hex'), 'any name', cover);
    const file = await writeSceneZip(new Map([
      ['manifest.json', Buffer.from(JSON.stringify(manifest))],
      ['original.pkg', pkg],
      ['textures/cover.png', cover],
      ['project.json', Buffer.from(JSON.stringify({ general: { properties: { time: { type: 'bool', text: 'Author clock', value: true } } } }))]
    ]));
    return { id: await add('scene.zl-prelude-windows-scene', SCENE_PORTABLE_MIME, file, true), pkg };
  }
  async function api(route = 'native-window', data, authenticated = true, origin) {
    const r = await fetch(server.origin + '/api/library' + (route.startsWith('?') ? route : '/' + route), {
      method: data === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...(authenticated ? { 'X-Settings-Token': server.token } : {}), ...(origin ? { Origin: origin } : {}) },
      body: data === undefined ? undefined : JSON.stringify(data)
    });
    return { status: r.status, data: await r.json() };
  }
  return { add, scene, api, calls, results, library, cover, engine };
}

test('a native window receives unchanged author scene bytes and saved original properties, without consuming rotation', async t => {
  const f = await fixture(t);
  const { id, pkg } = await f.scene();
  await f.library.updateSceneProperties(id, { sceneRevision: (await f.library.getSceneProperties(id)).sceneRevision, values: { time: false } });
  await f.library.updateState({ mode: 'rotation', rotationType: 'mixed' });
  const before = await f.library.getState();
  assert.equal((await f.library.prepareSelection()).selectionId, id);
  assert.deepEqual(await f.api(undefined, { action: 'open', id, revision: before.revision }), { status: 200, data: { requested: true } });
  assert.deepEqual(f.results[0].bytes, pkg);
  assert.equal(f.results[0].project.general.properties.time.value, false);
  assert.ok(!JSON.stringify(f.results[0].project).includes('zlppointer'));
  const [exe, args] = f.calls[0];
  const title = args[args.indexOf('-playInWindow') + 1];
  assert.equal(exe, join(f.engine, 'wallpaper64.exe'));
  assert.match(title, /^ZL-Prelude-Windows-Preview-[a-f0-9]{32}$/);
  assert.ok(!args.includes('-monitor'));
  assert.deepEqual(await f.library.getState(), before);
  assert.deepEqual(await f.api(undefined, { action: 'close' }), { status: 200, data: { closed: true } });
  assert.deepEqual(f.calls.at(-1)[1], ['-control', 'closeWallpaper', '-location', title]);
  await assert.rejects(stat(join(args[3], '..')), { code: 'ENOENT' });
});

test('HTTP checks token, origin, revision, browse scope, and scripts setting; videos use their original file', async t => {
  const f = await fixture(t), { id } = await f.scene();
  const image = await f.add('still.png', 'image/png', f.cover);
  const bytes = Buffer.from('000000186674797069736F6D0000020069736F6D69736F32', 'hex');
  const video = await f.add('movie.mp4', 'video/mp4', bytes);
  const revision = (await f.library.updateState({ mode: 'fixed', fixedId: id })).revision;
  const req = { action: 'open', id, revision };
  assert.equal((await f.api(undefined, req, false)).status, 403);
  assert.equal((await f.api(undefined, req, true, 'https://other.example')).status, 403);
  assert.equal((await f.api(undefined, { ...req, path: 'C:/other.exe' })).status, 400);
  assert.equal((await f.api(undefined, { ...req, revision: revision + 1 })).status, 409);
  assert.equal((await f.api(undefined, { ...req, id: video })).status, 403);
  assert.equal(f.calls.length, 0);
  const { browseToken } = (await f.api('?items=1')).data;
  assert.equal((await f.api(undefined, { ...req, browseToken, id: image })).data.code, 'NATIVE_WINDOW_KIND');
  assert.equal((await f.api(undefined, { ...req, browseToken, id: video })).status, 200);
  assert.deepEqual(f.results[0], bytes);
  const off = await f.library.updateState({ scenePlayback: { ...(await f.library.getState()).scenePlayback, sceneScripts: false } });
  assert.equal((await f.api(undefined, { ...req, revision: off.revision })).data.code, 'NATIVE_WINDOW_SCRIPTS_DISABLED');
  assert.equal(f.calls.length, 1);
});

test('a failed launch preserves its own title for scoped cleanup and does not claim success', async t => {
  const f = await fixture(t, { failOpen: true }), { id } = await f.scene();
  const revision = (await f.library.updateState({ mode: 'fixed', fixedId: id })).revision;
  const result = await f.api(undefined, { action: 'open', id, revision });
  assert.equal(result.data.code, 'NATIVE_WINDOW_NOT_CONFIRMED');
  assert.equal(result.status, 503);
  const args = f.calls[0][1], title = args[args.indexOf('-playInWindow') + 1];
  assert.ok((await stat(join(args[3], '..'))).isDirectory());
  assert.equal((await f.api(undefined, { action: 'close' })).status, 200);
  assert.deepEqual(f.calls[1][1], ['-control', 'closeWallpaper', '-location', title]);
});

test('an imported raw PKG uses its untouched original bytes, with no portable wrapper requirement', async t => {
  const f = await fixture(t), { id, pkg } = await f.scene();
  // Seed the stored raw representation in an isolated fixture. Production
  // raw import needs a Windows-rendered cover; this test is about the resolver.
  const index = join(f.library.directory, 'library.json');
  const state = JSON.parse(await readFile(index, 'utf8'));
  const item = state.items.find(entry => entry.id === id);
  item.mime = 'application/x-wallpaper-engine-pkg';
  item.bytes = pkg.length;
  item.sha256 = createHash('sha256').update(pkg).digest('hex');
  await writeFile(join(f.library.directory, 'items', id, 'original.pkg'), pkg);
  await writeFile(index, JSON.stringify(state));
  const revision = (await f.library.updateState({ mode: 'fixed', fixedId: id })).revision;
  assert.equal((await f.api(undefined, { action: 'open', id, revision })).status, 200);
  assert.deepEqual(f.results[0].bytes, pkg);
});

test('on a non-Windows computer no engine or command is launched', async t => {
  const f = await fixture(t, { platform: 'linux' }), { id } = await f.scene();
  const revision = (await f.library.updateState({ mode: 'fixed', fixedId: id })).revision;
  const response = await f.api(undefined, { action: 'open', id, revision });
  assert.equal(response.data.code, 'NATIVE_WINDOW_PLATFORM');
  assert.deepEqual(f.calls, []);
});
