import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testOutput as d } from './test-output.mjs';
import { spawn } from 'node:child_process';
import { createLibraryImport } from '../extension/media-library/import.mjs';
import { createLibraryItems } from '../extension/media-library/items.mjs';
import { createLibraryState } from '../extension/media-library/state.mjs';
import { mkdtemp, readFile, rename, readdir, utimes, lstat, mkdir, writeFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';

import { pathToFileURL, fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
const root = fileURLToPath(new URL('../', import.meta.url));
const load = n => import(pathToFileURL(join(root, n)));
const { createLibraryStore } = await load('extension/media-library.mjs');
const { createLibraryCore } = await load('extension/media-library/core.mjs');
const { createSettingsServer } = await load('tools/settings-server.mjs');
const { createNativeWindowPreview } = await load('extension/native-window-preview.mjs');
const { encodePng } = await load('extension/scene-assets.mjs');
const { default: defaults } = await load('shared/defaults.js');
const { writeSceneZip, SCENE_PORTABLE_MIME, SCENE_PKG_MIME } = await load('extension/scene-package.mjs');
const { nativeManifest, inspectNativePackage, writeNativePackage } = await load('extension/native-wallpaper.mjs');
const cover = await encodePng(32, 18, Buffer.alloc(32 * 18 * 4, 255));
const prepared = {
  artwork: 'data:image/png;base64,' + cover.toString('base64'),
  contours: [
    [
      [0, 0],
      [1, 1]
    ]
  ]
};
const scratch = k => mkdtemp(join(d, k + '-'));
const makeServer = (settingsRoot, onLibraryChange = async () => false) =>
  createSettingsServer({ root, settingsRoot, onLibraryChange });
const bool = name => ({ type: 'bool', text: name, value: false });
const project = keys => ({ general: { properties: Object.fromEntries(keys.map(n => [n, bool(n)])) } });
async function add(db, name, data = cover, mime = 'image/png') {
  const { id } = await db.upload(Readable.from([data]), { name, mime, length: data.length });
  if (mime === SCENE_PORTABLE_MIME) await db.prepareScene(id);
  await db.finishImport(id, prepared);
  return id;
}
async function model(server, intercept, browser = {}) {
  const code = await readFile(join(root, 'tools/library-settings/01-state.js'), 'utf8');
  const env = {
    URLSearchParams,
    URL,
    AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    ...browser,
    location: { search: new URL(server.url).search },
    fetch: async (path, opts) => {
      const response = await fetch(new URL(path, server.origin), opts);
      return intercept ? intercept(response, opts) : response;
    }
  };
  return vm.runInNewContext(code + '\ncreateModel', env)({ defaults });
}
async function makeScene(test, server) {
  const file = join(test, 'scene.pkg');
  await writeNativePackage(
    file,
    new Map([
      [
        'scene.json',
        Buffer.from(JSON.stringify({ general: { orthogonalprojection: { width: 32, height: 18 } }, objects: [] }))
      ]
    ])
  );
  const pkg = await readFile(file),
    manifest = nativeManifest(inspectNativePackage(pkg), createHash('sha256').update(pkg).digest('hex'), 'demo', cover);
  const pack = await writeSceneZip(
    new Map([
      ['manifest.json', Buffer.from(JSON.stringify(manifest))],
      ['original.pkg', pkg],
      ['textures/cover.png', cover],
      ['project.json', Buffer.from(JSON.stringify(project(['sun', 'moon'])))]
    ])
  );
  const db = server.library,
    id = await add(db, 'demo.zl-prelude-windows-scene', pack, SCENE_PORTABLE_MIME);
  return { db, id, pack, pkg };
}
test('a long Unicode scene name keeps its suffix on download and reimports without modifying the original', async () => {
  const dir = await scratch('export-name');
  const server = await makeServer(dir);
  try {
    const { db, pack } = await makeScene(dir, server);
    const name = '星光🌌'.repeat(51) + '.zl-prelude-windows-scene';
    const id = await add(db, name, pack, SCENE_PORTABLE_MIME);
    await db.updateState({ mode: 'fixed', fixedId: id });
    const state = await db.getState({ includeItems: true });
    const token = new URL(server.url).searchParams.get('token');
    const res = await fetch(new URL('/api/library/scene/export', server.origin), {
      method: 'POST',
      headers: { 'X-Settings-Token': token, 'Content-Type': 'application/json', Origin: server.origin },
      body: JSON.stringify({ id, revision: state.revision })
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/x-zl-prelude-windows-scene');
    const filename = decodeURIComponent(res.headers.get('content-disposition').split("filename*=UTF-8''")[1]);
    assert.match(filename, /^星光🌌[星光🌌]+\.zl-prelude-windows-scene$/u);
    assert.ok(filename.length <= 120 && Buffer.byteLength(filename) <= 240);
    assert.equal((await db.getState({ includeItems: true })).items.find(item => item.id === id).name, name);
    const bytes = Buffer.from(await res.arrayBuffer());
    const imported = await add(db, filename, bytes, SCENE_PORTABLE_MIME);
    assert.ok((await db.getSceneProperties(imported)).definitions.sun);
  } finally {
    await server.close();
  }
});

test('stale scene drafts fail without overwriting the first window', async () => {
  const dir = await scratch('scene'),
    server = await makeServer(dir);
  try {
    const { db, id } = await makeScene(dir, server);
    const a = await model(server),
      b = await model(server),
      route = 'library/scene/properties';
    const left = await a.call(route + '?id=' + id),
      right = await b.call(route + '?id=' + id);

    const saved = await a.call(route, { id, sceneRevision: left.sceneRevision, values: { sun: true } });
    assert.equal(saved.properties.sceneRevision, 1);
    await assert.rejects(b.call(route, { id, sceneRevision: right.sceneRevision, values: { moon: true } }), {
      status: 409,
      code: 'SCENE_REVISION_CONFLICT'
    });
    await assert.rejects(b.call(route, { id, values: { moon: true } }), {
      status: 409,
      code: 'SCENE_REVISION_CONFLICT'
    });
    assert.deepEqual((await db.getSceneProperties(id)).values, { sun: true });
    await db.updateState({ artworkSubtitle: 'test' });
    await b.call(route, { id, sceneRevision: 1, values: { sun: true, moon: true } });
    assert.deepEqual((await createLibraryStore(dir).getSceneProperties(id)).values, { sun: true, moon: true });
  } finally {
    await server.close();
  }
});
test('a rejected definition or failed manifest replacement retains a consistent snapshot through restart', async () => {
  const dir = await scratch('atomic'),
    server = await makeServer(dir);
  try {
    const { db, id } = await makeScene(dir, server);
    await assert.rejects(db.updateSceneProperties(id, { values: { sun: true } }), { code: 'SCENE_REVISION_CONFLICT' });
    await db.updateSceneProperties(id, { sceneRevision: 0, values: { sun: true } });
    const before = await db.getSceneProperties(id),
      rev = (await db.getState()).revision;
    const fresh = () => createLibraryStore(dir).getSceneProperties(id);
    await assert.rejects(db.updateSceneProperties(id, { sceneRevision: 1, project: project(['stars']), values: [] }), {
      code: 'INVALID_SCENE_PROPERTIES'
    });
    assert.deepEqual(await fresh(), before);
    const core = createLibraryCore(dir),
      atomic = core.atomic;
    core.atomic = async (path, data) => {
      if (path === core.manifest) throw Error('simulated write failure');
      await atomic(path, data);
    };
    for (const stage of [createLibraryState, createLibraryImport, createLibraryItems]) Object.assign(core, stage(core));
    const change = { project: project(['stars']), values: { stars: true }, sceneRevision: 1 };
    await assert.rejects(core.updateSceneProperties(id, change), /simulated write failure/);
    assert.deepEqual(await fresh(), before);
    assert.equal((await db.getState()).revision, rev);
    await db.updateSceneProperties(id, change);
    const updated = await fresh();
    assert.deepEqual(Object.keys(updated.definitions), ['stars']);
    assert.deepEqual(updated.values, { stars: true });
    assert.equal(updated.sceneRevision, 2);
    await db.updateState({ fixedId: id });
    const picked = await db.prepareSelection({ assetReferences: true });
    assert.equal(picked.scene.properties.stars.value, true);
    const exported = await db.exportScene(id);
    const copy = await add(db, 'copy.zl-prelude-windows-scene', exported, SCENE_PORTABLE_MIME);
    assert.equal((await db.getSceneProperties(copy)).definitions.stars.value, true);
  } finally {
    await server.close();
  }
});
function writer(dir, script) {
  const target = new URL('../extension/media-library/core.mjs', import.meta.url).href;
  const source =
    'import {createLibraryCore} from ' +
    JSON.stringify(target) +
    ';const core=createLibraryCore(process.argv[1]);' +
    script;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, dir], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let error = '',
    out = '';
  child.stderr.on('data', chunk => (error += chunk));
  const started = new Promise(resolve =>
    child.stdout.on('data', chunk => {
      out += chunk;
      resolve();
    })
  );
  const result = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => (code === 0 ? resolve(out) : reject(Error(error || 'child failed'))));
  });
  return { started: Promise.race([started, result]), result };
}
test('a live writer retains a 301-second-old lock across processes and the next writer sees the commit', async () => {
  const dir = await scratch('writer'),
    db = createLibraryStore(dir),
    core = createLibraryCore(dir);
  await db.updateState({ artworkSubtitle: 'FIRST' });
  let other;
  await core.locked(async () => {
    const s = await core.read(),
      then = new Date(Date.now() - 301000);
    await utimes(core.lock, then, then);
    other = writer(
      dir,
      "console.log('ready');await core.locked(async()=>{const s=await core.read();console.log(s.revision);s.revision++;s.artworkSubtitle='SECOND';await core.atomic(core.manifest,s)});"
    );
    await other.started;
    await wait(230);
    assert.equal((await db.getState()).revision, 1);
    s.wallpaperStrength = 48;
    s.revision++;
    await core.atomic(core.manifest, s);
  });
  assert.match(await other.result, /ready\s+2/);
  const state = await db.getState();
  assert.deepEqual([state.revision, state.wallpaperStrength, state.artworkSubtitle], [3, 48, 'SECOND']);
});
test('a crashed writer can be reclaimed, but a delayed release never moves a new owner', async () => {
  const dir = await scratch('crash'),
    core = createLibraryCore(dir);
  await writer(dir, 'await core.locked(()=>process.exit(0))').result;
  const owner = join(core.lock, 'owner.json');
  assert.ok((await core.readJson(owner)).pid);
  await core.locked(async () => {
    const current = await core.readJson(owner);
    await core.atomic(owner, { ...current, token: 'new-owner' });
  });
  assert.equal((await core.readJson(owner)).token, 'new-owner');
});
test('durability does not wait on live windows and later status reports partial failures', async () => {
  const dir = await scratch('notify');
  let release;
  const delayed = new Promise(resolve => (release = resolve));
  const server = await makeServer(dir, () => delayed);
  try {
    const page = await model(server);
    const result = await page.call('library', { revision: 0, wallpaperStrength: 60 }, { timeout: 3000 });
    const route = 'library/sync?id=' + result.syncId;
    assert.equal(result.state.revision, 1);
    assert.equal((await page.call(route)).livePending, true);
    assert.equal((await createLibraryStore(dir).getState()).wallpaperStrength, 60);
    release({ applied: true, count: 2, errors: ['offline'] });
    const done = await page.call(route);
    assert.equal(done.livePending, false);
    assert.equal(done.liveCount, 2);
    assert.match(done.liveError, /已保存/);
    await assert.rejects(page.call('library', { revision: 0, wallpaperStrength: 60 }), { code: 'REVISION_CONFLICT' });
  } finally {
    release(true);
    await server.close();
  }
});
test('after losing a response the page verifies version AND saved fields without replaying the write', async () => {
  const dir = await scratch('readback'),
    server = await makeServer(dir);
  try {
    let posts = 0;
    const page = await model(server, (response, opts) => {
      if (opts.method === 'GET') return response;
      posts++;
      throw new TypeError('response interrupted');
    });
    const saved = await page.call('library', { revision: 0, wallpaperStrength: 60 });
    assert.equal(saved.state.revision, 1);
    assert.match(saved.liveNotice, /回读/);
    assert.equal(posts, 1);
    await assert.rejects(page.call('library', { revision: 0, wallpaperStrength: 50 }), /未能确认/);
    assert.equal((await server.library.getState()).revision, 1);
  } finally {
    await server.close();
  }
});
test('temporary loss at the end of a rotation falls through and recovers automatically', async () => {
  const test = await scratch('rotation'),
    db = createLibraryStore(test);
  const a = await add(db, 'A.png'),
    b = await add(db, 'B.png');
  await db.updateState({ mode: 'rotation', rotationType: 'mixed', order: 'ordered' });
  const take = async () => {
    const sel = await db.prepareSelection({ consume: true });
    if (!sel.blank) await sel.commit();
    return sel.blank ? 'blank' : sel.selectionId === a ? 'A' : sel.selectionId === b ? 'B' : 'unknown';
  };
  const first = await take(),
    p = join(db.directory, 'items', b, 'original.png'),
    hold = join(test, 'held.png');
  const st = await lstat(p);
  if (!p.startsWith(test + sep) || !st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw Error('fixture');
  await rename(p, hold);
  let second;
  try {
    second = await take();
  } finally {
    await rename(hold, p);
  }
  assert.deepEqual([first, second, await take(), await take(), await take()], ['A', 'A', 'B', 'A', 'B']);
  const state = await db.getState({ includeItems: true });
  assert.equal(state.items.filter(i => i.unavailable).length, 0);
  assert.equal(state.revision, 5);
});
test('recheck restores a recovered item and keeps it enabled', async () => {
  const dir = await scratch('check'),
    db = createLibraryStore(dir),
    core = createLibraryCore(dir);
  const id = await add(db, 'A.png');
  await core.locked(async () => {
    const state = await core.read();
    Object.assign(state.items[0], { unavailable: true, retryAfter: Date.now() + 60000, readFailures: 1 });
    await core.atomic(core.manifest, state);
  });
  assert.deepEqual(await db.recheckItem(id), { available: true });
  const item = (await db.getState({ includeItems: true })).items[0];
  assert.equal(item.enabled, true);
  assert.equal(item.unavailable, undefined);
  assert.equal(item.retryAfter, undefined);
});
test('closing one service quarantines only its uncommitted ordinary uploads', async () => {
  const test = await scratch('upload'),
    srv = await makeServer(test);
  const second = await makeServer(test);
  const other = await second.library.upload(Readable.from([cover]), { mime: 'image/png' });
  let id;
  try {
    const r = await fetch(srv.origin + '/api/library/upload', {
      method: 'POST',
      headers: { 'X-Settings-Token': srv.token, 'Content-Type': 'image/png', 'X-Media-Name': 'img.png' },
      body: cover
    });
    if (!r.ok) throw Error('upload ' + r.status);
    id = (await r.json()).id;
  } finally {
    await srv.close();
  }
  const again = await makeServer(test);
  try {
    const core = createLibraryCore(test),
      pending = join(again.library.directory, 'pending');
    assert.deepEqual(await readdir(pending), [other.id]);
    const moved = (await readdir(core.trash)).find(s => s.includes('unfinished-upload'));
    assert.equal(JSON.parse(await readFile(join(core.trash, moved, 'upload.json'), 'utf8')).id, id);
    assert.deepEqual(await readFile(join(core.trash, moved, 'original.png')), cover);
    await second.library.finishImport(other.id, prepared);
    assert.equal((await again.library.getState()).itemCount, 1);
  } finally {
    await second.close();
    await again.close();
  }
});
test('sweep keeps live and unidentified uploads, recovering only expired abandoned records', async () => {
  const dir = await scratch('orphans'),
    core = createLibraryCore(dir),
    owner = createLibraryStore(dir),
    other = createLibraryStore(dir);
  const { id } = await owner.upload(Readable.from([cover]), { mime: 'image/png' });
  const record = join(core.directory, 'pending', id, 'upload.json'),
    meta = await core.readJson(record);
  const old = { ...meta, lastActive: Date.now() - 3600000 };
  await core.atomic(record, old);
  assert.equal(await other.sweepPending(), 0);
  const pid = Number(await writer(dir, 'console.log(process.pid)').result);
  await core.atomic(record, { ...meta, ownerPid: pid });
  assert.equal(await other.sweepPending(), 0);
  await core.atomic(record, { ...old, ownerId: null, ownerPid: pid });
  assert.equal(await other.sweepPending(), 0);
  await core.atomic(record, { ...old, ownerPid: pid });
  const app = await makeServer(dir);
  try {
    await assert.rejects(lstat(record), { code: 'ENOENT' });
  } finally {
    await app.close();
  }
});
test('signalled launches never play under cover at 15 s and skip a missing reveal at 25 s', async () => {
  for (const reveal of [false, true]) {
    let now = 0,
      fn,
      reason,
      shown = false;
    const code = await readFile(join(root, 'extension/startup-gate.mjs'), 'utf8');
    const env = {
      performance: { now: () => now },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      setTimeout: f => {
        fn = f;
        return 1;
      },
      clearTimeout() {},
      document: { readyState: 'complete', querySelector: () => true },
      queueMicrotask
    };
    const create = vm.runInNewContext(code.replace('export function', 'function') + '\ncreateStartupGate', env);
    const gate = create({
      startupSignal: true,
      revealed: () => shown,
      workerReady: () => true,
      observe() {},
      finishedGate: (ms, res) => (reason = [ms, res]),
      bind() {}
    });
    gate.prepared();
    await Promise.resolve();
    for (now = 50; now <= 15100 && !reason; now += 50) fn();

    assert.equal(reason, undefined);
    shown = reveal;
    for (now = 15150; now <= 25100 && !reason; now += 50) fn();
    assert.deepEqual(reason, reveal ? [15150, 'maximum-wait'] : [25000, 'reveal-timeout']);
    await gate.promise;
  }
});

test('polling a pending save stays attached to the original dialog until completion', async () => {
  const dir = await scratch('poll');
  let release;
  const gate = new Promise(resolve => (release = resolve));
  const server = await makeServer(dir, () => gate);
  try {
    const { id } = await makeScene(dir, server);
    const nodes = new Map(),
      timers = [];
    const document = {
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, {});
        return nodes.get(id);
      }
    };
    const page = await model(server, null, {
      document,
      setTimeout(fn, ms) {
        if (ms < 2000) {
          timers.push(fn);
          return null;
        }
        return setTimeout(fn, ms);
      }
    });
    page.options = { item: { id } };
    await page.call('library/scene/properties', { id, sceneRevision: 0, values: { sun: true } });
    const status = () => document.getElementById('options-sync-status').textContent;
    assert.match(status(), /正在同步/);
    for (let turn = 0; turn < 3; turn++) {
      assert.equal(timers.length, 1);
      if (turn === 2) release(true);
      timers.shift()();
      for (let i = 0; i < 100 && !timers.length && !status().includes('已同步'); i++) await wait(10);
    }
    assert.match(status(), /已同步/);
    assert.equal(timers.length, 0);
  } finally {
    release(false);
    await server.close();
  }
});
test('a burst of saves serializes live updates and eventually applies the most recent revision', async () => {
  const dir = await scratch('burst'),
    revisions = [];
  let release, started;
  const first = new Promise(resolve => (started = resolve));
  const slow = new Promise(resolve => (release = resolve));
  const server = await makeServer(dir, async state => {
    revisions.push(state.revision);
    if (state.revision === 1) {
      started();
      await slow;
    }
    return true;
  });
  try {
    const page = await model(server);
    const update = revision => page.call('library', { revision, wallpaperStrength: 50 + revision });
    await update(0);
    await first;
    const mid = await update(1),
      last = await update(2);
    assert.deepEqual(revisions, [1]);
    release();
    const status = job => page.call('library/sync?id=' + job.syncId);
    assert.equal((await status(mid)).superseded, true);
    assert.equal((await status(last)).liveApplied, true);
    assert.deepEqual(revisions, [1, 3]);
  } finally {
    release();
    await server.close();
  }
});
test('rotation caps work, keeps the untried tail, and does not mutate during preview', async () => {
  const dir = await scratch('limit'),
    db = createLibraryStore(dir),
    core = createLibraryCore(dir);
  const ok = await add(db, 'ok.png');
  await core.locked(async () => {
    const state = await core.read();
    const lost = Array.from({ length: 8 }, (_, i) => ({
      ...state.items[0],
      id: '00000000-0000-0000-0000-00000000000' + i
    }));
    state.items.unshift(...lost);
    state.mode = 'rotation';
    state.order = 'ordered';
    await core.atomic(core.manifest, state);
  });
  const before = await core.read();
  assert.equal((await db.prepareSelection()).blank, true);
  assert.deepEqual(await core.read(), before);
  assert.equal((await db.prepareSelection({ consume: true })).blank, true);
  const after = await core.read();
  assert.deepEqual(after.remaining, [ok]);
  assert.equal(after.items.filter(item => item.unavailable).length, 8);
  const next = await db.prepareSelection({ consume: true });
  assert.equal(next.selectionId, ok);
  assert.equal(await next.commit(), true);
});

test('missing or delayed response bodies require a matching persisted revision and values', async () => {
  const dir = await scratch('late'),
    server = await makeServer(dir);
  try {
    let expire,
      posts = 0;
    const page = await model(
      server,
      async (response, opts) => {
        if (opts.method !== 'POST') return response;
        await response.json();
        if (++posts === 1) return { ok: true, json: async () => ({}) };
        expire();
        if (opts.signal.aborted) throw new DOMException('aborted', 'AbortError');
        throw Error('timer did not run');
      },
      {
        setTimeout(fn, ms) {
          if (ms === 2000) {
            expire = fn;
            return null;
          }
          return setTimeout(fn, ms);
        }
      }
    );
    const first = await page.call('library', { revision: 0, wallpaperStrength: 58 });
    assert.match(first.liveNotice, /回读/);
    const next = await page.call('library', { revision: 1, wallpaperStrength: 55 }, { timeout: 2000 });
    assert.equal(posts, 2);
    assert.match(next.liveNotice, /回读/);
    assert.equal(next.state.revision, 2);
    assert.equal(next.state.wallpaperStrength, 55);
  } finally {
    await server.close();
  }
});

// 只移动本次用例生成的独立文件或空目录，不覆盖目标。
async function holdFixture(from, to) {
  assert.ok(from.startsWith(d + sep) && to.startsWith(d + sep));
  assert.equal(await realpath(from), from);
  const info = await lstat(from);
  assert.ok(!info.isSymbolicLink());
  if (info.isDirectory()) assert.deepEqual(await readdir(from), []);
  else assert.ok(info.isFile() && info.nlink === 1);
  await assert.rejects(lstat(to), { code: 'ENOENT' });
  await rename(from, to);
}
test('blocked quarantine rejects before the commit and the same server can retry', async () => {
  const dir = await scratch('blocked'),
    trash = join(dir, '待删除'),
    work = join(dir, 'app');
  await mkdir(work);
  const server = await makeServer(work);
  try {
    const page = await model(server);
    await writeFile(trash, 'obstacle', { flag: 'wx' });
    await assert.rejects(page.call('library', { revision: 0, wallpaperStrength: 55 }), {
      code: 'LIBRARY_TRASH_UNAVAILABLE',
      status: 503
    });
    assert.equal((await createLibraryStore(work).getState()).revision, 0);
    await holdFixture(trash, join(dir, 'blocked.txt'));
    await page.call('library', { revision: 0, wallpaperStrength: 56 });
    assert.equal((await server.library.getState()).wallpaperStrength, 56);
  } finally {
    await server.close();
  }
});
test('a failed cleanup after commit retires the lock and a reopened store retries collection', async () => {
  const dir = await scratch('retire'),
    base = join(dir, 'app');
  await mkdir(base);
  const core = createLibraryCore(base);
  const saved = await core.locked(async () => {
    const state = core.defaults();
    state.revision = 1;
    await core.atomic(core.manifest, state);
    await holdFixture(core.trash, join(dir, 'empty'));
    await writeFile(core.trash, 'blocked', { flag: 'wx' });
    return state.revision;
  });
  assert.equal(saved, 1);
  assert.equal((await core.read()).revision, 1);
  await assert.rejects(lstat(core.lock), { code: 'ENOENT' });
  const retired = (await readdir(core.directory)).filter(name => name.startsWith('retired-'));
  assert.equal(retired.length, 1);
  await holdFixture(core.trash, join(dir, 'blocked'));
  const again = createLibraryStore(base);
  await again.updateState({ revision: 1, wallpaperStrength: 51 });
  assert.equal((await again.getState()).revision, 2);
  await assert.rejects(lstat(join(core.directory, retired[0])), { code: 'ENOENT' });
  assert.equal((await readdir(core.trash)).filter(name => name.includes('state-lock')).length, 2);
});
test('manual project imports stay bound to the dialog, id and version and preserve declined drafts', async () => {
  const dir = await scratch('dialog'),
    server = await makeServer(dir),
    db = server.library;
  try {
    const { id: a, pack } = await makeScene(dir, server),
      b = await add(db, 'B.zl-prelude-windows-scene', pack, SCENE_PORTABLE_MIME);
    const noop = () => {},
      element = () => ({
        addEventListener: noop,
        replaceChildren: noop,
        append: noop,
        appendChild: noop,
        setAttribute: noop,
        style: { setProperty: noop },
        parentElement: { scrollTop: 0 },
        classList: { add: noop, toggle: noop },
        dataset: {}
      });
    let confirms = 0;
    const calls = [];
    const services = {
      model: {
        $: element,
        options: null,
        lockControls: noop,
        status: noop,
        draft: { mode: 'fixed' },
        call: (path, body) => {
          calls.push(body.id === a ? 'A' : 'B');
          throw Error('unexpected write');
        }
      },
      effects: { renderInteractions: noop },
      properties: { updateOptionStates: noop, optionText: n => n, optionValue: noop },
      library: { mutate: fn => fn(), refresh: noop }
    };
    const factory = vm.runInNewContext(
      (await readFile(join(root, 'tools/library-settings/09-options-window.js'), 'utf8')) + '\ncreateDialog',
      {
        document: { createElement: element },
        ResizeObserver: class {
          observe() {}
        },
        confirm() {
          confirms++;
          return false;
        }
      }
    );
    const dlg = factory(services);
    const open = async id => {
      services.model.options = {
        item: { id },
        sceneRevision: (await db.getSceneProperties(id)).sceneRevision,
        dirty: false,
        nativeWindowPaused: true
      };
    };
    const defs = async id => Object.keys((await db.getSceneProperties(id)).definitions);
    const file = { size: 100, text: async () => JSON.stringify(project(['onlyA'])) };
    await open(a);
    const picked = dlg.projectTarget();
    let release;
    const pending = dlg.attachProject({ size: 100, text: () => new Promise(done => (release = done)) });
    await open(b);
    release(await file.text());
    await assert.rejects(pending, /导入已取消/);
    await open(a);
    await assert.rejects(dlg.attachProject(file, picked), /导入已取消/);
    const dropped = dlg.projectTarget();
    services.model.options.sceneRevision++;
    await assert.rejects(dlg.attachProject(file, dropped), /导入已取消/);
    await open(a);
    services.model.options.dirty = true;
    services.model.options.values = { moon: true };
    await dlg.attachProject(file);
    assert.equal(confirms, 1);
    assert.equal(services.model.options.dirty, true);
    assert.deepEqual(services.model.options.values, { moon: true });
    assert.deepEqual(calls, []);
    for (const id of [a, b]) assert.deepEqual((await defs(id)).sort(), ['moon', 'sun']);
  } finally {
    await server.close();
  }
});
test('zero, truncated and equal-length damaged originals or posters cannot re-enter rotation', async () => {
  for (const [file, size] of [
    ['original.png', 0],
    ['original.png', cover.length],
    ['poster', 16],
    ['poster', cover.length]
  ]) {
    const dir = await scratch('corrupt'),
      db = createLibraryStore(dir),
      id = await add(db, 'A.png');
    await db.updateState({ mode: 'rotation', rotationType: 'image', order: 'ordered' });
    const path = join(db.directory, 'items', id, file),
      good = join(dir, 'good');
    await holdFixture(path, good);
    assert.equal((await db.prepareSelection({ consume: true })).blank, true);
    assert.deepEqual(await db.recheckItem(id), { available: false });
    await writeFile(path, Buffer.alloc(size), { flag: 'wx' });
    if (size !== cover.length) assert.equal((await db.prepareSelection({ consume: false })).blank, true);
    assert.deepEqual(await db.recheckItem(id), { available: false });
    await db.setEnabled(id, false);
    await db.setEnabled(id, true);
    assert.equal((await db.prepareSelection({ consume: true })).blank, true);
    await holdFixture(path, join(dir, 'invalid'));
    await holdFixture(good, path);
    assert.deepEqual(await db.recheckItem(id), { available: true });
    assert.equal((await db.prepareSelection()).selectionId, id);
  }
});
test('uncached posters require decode and browser evidence must match the bytes on disk', async () => {
  const dir = await scratch('texture'),
    db = createLibraryStore(dir),
    core = createLibraryCore(dir),
    id = await add(db, 'A.png');
  const base = join(db.directory, 'items', id),
    file = join(base, 'prepared.json'),
    data = await core.readJson(file);
  delete data.posterSha256;
  delete data.posterBytes;
  await core.atomic(file, data);
  const poster = join(base, 'poster'),
    held = join(dir, 'held');
  await holdFixture(poster, held);
  await writeFile(poster, Buffer.alloc(cover.length), { flag: 'wx' });
  assert.deepEqual(await db.recheckItem(id), { available: false });
  await holdFixture(poster, join(dir, 'bad'));
  await holdFixture(held, poster);
  assert.deepEqual(await db.recheckItem(id, '0'.repeat(64)), { available: false });
  assert.deepEqual(await db.recheckItem(id, null), { available: false });
  assert.deepEqual(await db.recheckItem(id, createHash('sha256').update(cover).digest('hex')), { available: true });
});
test('recheck verifies portable native package and dependent asset hashes', async () => {
  const dir = await scratch('scene-check'),
    server = await makeServer(dir);
  try {
    const { db, id } = await makeScene(dir, server);
    for (const file of ['native.pkg', 'textures/cover.png']) {
      const path = join(db.directory, 'items', id, 'scene', file),
        good = join(dir, file.split('/').pop());
      const bytes = await readFile(path);
      await holdFixture(path, good);
      const state = await db.getState();
      await assert.rejects(db.updateState({ mode: 'fixed', fixedId: id }), { code: 'MEDIA_RECHECK_REQUIRED' });
      assert.deepEqual(await db.getState(), state);
      const bad = Buffer.from(bytes);
      bad[bad.length - 1] ^= 1;
      await writeFile(path, bad, { flag: 'wx' });
      assert.deepEqual(await db.recheckItem(id), { available: false });
      await holdFixture(path, good + '.bad');
      await holdFixture(good, path);
      assert.deepEqual(await db.recheckItem(id), { available: true });
    }
  } finally {
    await server.close();
  }
});
test('scene uploads are owned before a job starts and cleaned on shutdown without affecting a second window', async () => {
  const dir = await scratch('scene-gap'),
    a = await makeServer(dir),
    b = await makeServer(dir);
  let closed = false;
  try {
    const { db, pkg, pack } = await makeScene(dir, a);
    const other = await b.library.upload(Readable.from([pkg]), { mime: SCENE_PKG_MIME });
    const ids = [];
    for (const [mime, bytes] of [
      [SCENE_PKG_MIME, pkg],
      [SCENE_PORTABLE_MIME, pack]
    ]) {
      const response = await fetch(a.origin + '/api/library/upload', {
        method: 'POST',
        headers: { 'X-Settings-Token': a.token, 'Content-Type': mime },
        body: bytes
      });
      assert.equal(response.ok, true);
      const { id } = await response.json();
      ids.push(id);
      await assert.rejects(b.library.discardUpload(id), { code: 'UPLOAD_IN_PROGRESS' });
      await assert.rejects(b.library.prepareScene(id), { code: 'UPLOAD_IN_PROGRESS' });
    }
    await a.close();
    closed = true;
    assert.deepEqual(await readdir(join(db.directory, 'pending')), [other.id]);
    const { trash } = createLibraryCore(dir);
    const quarantined = await Promise.all(
      (await readdir(trash))
        .filter(n => n.includes('unfinished-upload'))
        .map(async n => JSON.parse(await readFile(join(trash, n, 'upload.json'), 'utf8')).id)
    );
    assert.deepEqual(quarantined.sort(), ids.sort());
    assert.equal((await b.library.getState()).itemCount, 1);
  } finally {
    if (!closed) await a.close();
    await b.close();
  }
});
test('an expired scene preparation is collected only after both owners have exited', async () => {
  const dir = await scratch('scene-expire'),
    db = createLibraryStore(dir),
    other = createLibraryStore(dir),
    core = createLibraryCore(dir);
  const { pkg } = await makeScene(dir, { library: db });
  const { id } = await db.upload(Readable.from([pkg]), { mime: SCENE_PKG_MIME });
  const stage = join(db.directory, 'pending', id),
    record = join(stage, 'upload.json'),
    lock = join(stage, 'scene-preparation.lock'),
    owner = join(lock, 'owner.json');
  const pid = Number(await writer(dir, 'console.log(process.pid)').result);
  await core.atomic(record, { ...(await core.readJson(record)), ownerPid: pid, lastActive: Date.now() - 3600000 });
  await mkdir(lock);
  assert.equal(await other.sweepPending(), 0);
  await core.atomic(owner, { pid: process.pid });
  assert.equal(await other.sweepPending(), 0);
  await core.atomic(owner, { pid });
  assert.equal(await other.sweepPending(), 1);
  await assert.rejects(lstat(record), { code: 'ENOENT' });
  assert.equal((await other.getState()).itemCount, 1);
});
test('a scene job protects the upload during preparation and the cover prompt until commit', async () => {
  const dir = await scratch('scene-owner'),
    library = createLibraryStore(dir);
  const { createSceneJobs } = await load('tools/server/scene-jobs.mjs');
  const jobs = createSceneJobs({ library, token: 'test', getOrigin: () => '', browseToken: () => '' });
  try {
    const { pack } = await makeScene(dir, { library });
    const { id } = await library.upload(Readable.from([pack]), { mime: SCENE_PORTABLE_MIME });
    const { jobId } = jobs.startJob({ id });
    assert.equal(jobs.ownsUpload(id), true);
    await jobs.sceneJob(jobId).operation;
    assert.equal(jobs.sceneJob(jobId).status, 'awaiting-cover');
    assert.equal(await library.sweepPending({ closing: true, inUse: jobs.ownsUpload }), 0);
    assert.equal((await jobs.commitJob({ jobId, prepared })).status, 'completed');
    assert.equal(jobs.ownsUpload(id), false);
    assert.equal((await library.getState()).itemCount, 2);
  } finally {
    await jobs.stopJobs();
  }
});
test('renderer and attach settle missing reveals using only a decoded poster, or fail in bounded time', async () => {
  const renderer = await readFile(join(root, 'extension/renderer.mjs'), 'utf8'),
    gate = await readFile(join(root, 'extension/startup-gate.mjs'), 'utf8'),
    media = await readFile(join(root, 'media-playback.js'), 'utf8');
  const { attachAnimation } = await load('extension/attach.mjs');
  for (const mode of ['static', 'missing', 'success', 'error', 'stalled']) {
    const dynamic = mode !== 'static',
      success = ['static', 'success'].includes(mode);
    let now = 0,
      i = 0;
    const timers = new Map();
    const noop = () => {},
      properties = new Map(),
      attrs = new Set();
    const elem = () => ({
      style: {
        setProperty: (k, v) => properties.set(k, v),
        getPropertyValue: k => properties.get(k) || '',
        getPropertyPriority: () => ''
      },
      getAttribute: () => null,
      hasAttribute: k => attrs.has(k),
      toggleAttribute: (k, v) => (v ? attrs.add(k) : attrs.delete(k)),
      addEventListener: noop,
      removeEventListener: noop,
      appendChild: noop,
      remove: noop
    });
    const document = {
      body: elem(),
      head: elem(),
      documentElement: elem(),
      createElement: elem,
      addEventListener: noop,
      readyState: 'complete',
      querySelector: () => null
    };
    const window = { document, addEventListener: noop, matchMedia: () => ({ matches: false }) };
    window.top = window;
    let decodes = 0;
    class Image {
      decode() {
        decodes++;
        if (mode === 'stalled') return new Promise(() => {});
        if (mode === 'error') return Promise.reject(Error('decode failed'));
        return Promise.resolve();
      }
    }
    const ctx = {
      Image,
      URL,
      Blob,
      atob,
      window,
      document,
      console,
      performance: { now: () => now },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: noop,
      queueMicrotask,
      setTimeout(fn, ms) {
        timers.set(++i, { fn, at: now + ms });
        return i;
      },
      clearTimeout(id) {
        timers.delete(id);
      }
    };
    vm.createContext(ctx);
    vm.runInContext(
      media +
        '\n' +
        gate.replace('export function', 'function') +
        '\n' +
        renderer.replace('export function', 'function'),
      ctx
    );
    const images = { _libraryManaged: true, scenePlayback: { mode: 'interactive' } };
    if (mode !== 'missing') images.artwork = prepared.artwork;
    if (dynamic) images.scene = { identity: 'slow' };
    ctx.installRenderer(
      { startupSignal: true, sharedSettings: { images } },
      noop,
      window.createMediaHost,
      {},
      ctx.createStartupGate
    );

    const tick = async target => {
      while (timers.size) {
        const [k, t] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (t.at > target) break;
        timers.delete(k);
        now = t.at;
        t.fn();
        await Promise.resolve();
      }
      now = target;
      await wait(0);
    };
    const api = window.__zlPreludeWindowsExtension;
    await tick(15100);
    assert.equal(api.status().overlay, true);
    await tick(25000);
    assert.equal(api.status().overlay, false);
    let commits = 0;
    const pending = attachAnimation({
      root,
      port: 9333,
      timeoutMs: 3000,
      verifyListener() {},
      fetchPages: async () => ({
        ok: true,
        json: async () => [
          { type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/test' }
        ]
      }),
      install: async () => ({ result: { value: { installed: true } } }),
      connectPage: async () => ({
        close: noop,
        async call(method, params) {
          return {
            result: { value: params?.expression === 'globalThis.__zlPreludeWindowsExtension?.status()' ? api.status() : null }
          };
        }
      }),
      onReady() {
        commits++;
      },
      wait: async () => {
        assert.ok(now < 27100);
        await tick(now + 100);
      }
    });
    if (success) assert.equal((await pending).ready, true);
    else await assert.rejects(pending, { animationFatal: true });
    assert.equal(commits, Number(success));
    assert.ok(now <= 27100);
    assert.equal(api.status().phase, success ? 'complete' : 'failed');
    assert.equal(api.status().startupWaitReason, 'reveal-timeout');
    assert.equal(decodes, Number(dynamic && mode !== 'missing'));
    if (mode === 'success') {
      assert.equal(api.status().scene.state, 'poster');
      assert.ok(api.status().imageBytes > 0 && api.status().wallpaper);
    }
    assert.equal(api.windowShown(Date.now()), false);
    await tick(45000);
    assert.equal(api.status().ready, success);
    assert.equal(api.status().overlay, false);
    if (properties.get('--zl-prelude-windows-wallpaper'))
      URL.revokeObjectURL(JSON.parse(properties.get('--zl-prelude-windows-wallpaper').slice(4, -1)));
  }
});

test('a rejected fixed choice preserves the original selection and revision until the repaired file passes recheck', async () => {
  const dir = await scratch('fixed-check'),
    server = await makeServer(dir);
  try {
    const db = server.library,
      page = await model(server),
      core = createLibraryCore(dir);
    const original = await add(db, 'original.png'),
      damaged = await add(db, 'damaged.png');
    await db.updateState({ mode: 'rotation', rotationType: 'image', fixedId: original });
    const file = join(db.directory, 'items', damaged, 'original.png'),
      held = join(dir, 'good');
    await holdFixture(file, held);
    await writeFile(file, cover.subarray(0, 8), { flag: 'wx' });
    assert.equal((await page.call('library/recheck', { id: damaged })).available, false);
    await holdFixture(file, join(dir, 'truncated'));
    await holdFixture(held, file);
    const before = await readFile(core.manifest),
      state = await db.getState({ includeItems: true });
    assert.equal(state.items.find(i => i.id === damaged).needsRecheck, true);
    for (const mode of ['fixed', 'rotation']) {
      await assert.rejects(
        page.call('library', { mode, fixedId: damaged, revision: state.revision, wallpaperStrength: 57 }),
        { status: 409, code: 'MEDIA_RECHECK_REQUIRED' }
      );
      assert.deepEqual(await readFile(core.manifest), before);
    }
    assert.equal((await page.call('library/recheck', { id: damaged })).available, true);
    const saved = await page.call('library', {
      mode: 'fixed',
      fixedId: damaged,
      revision: (await db.getState()).revision
    });
    assert.equal(saved.state.current.id, damaged);
    const picked = await createLibraryStore(dir).prepareSelection({ consume: true });
    assert.equal(picked.selectionId, damaged);
    assert.ok(!picked.blank);
  } finally {
    await server.close();
  }
});

test('a saved fixed item allows ordinary edits but switching back from rotation requires a valid item', async () => {
  const dir = await scratch('fixed-existing'),
    db = createLibraryStore(dir);
  const id = await add(db, 'current.png');
  await db.updateState({ mode: 'fixed', fixedId: id });
  const file = join(db.directory, 'items', id, 'poster'),
    held = join(dir, 'poster');
  await holdFixture(file, held);
  await writeFile(file, Buffer.alloc(cover.length), { flag: 'wx' });
  assert.equal((await db.recheckItem(id)).available, false);
  const edited = await db.updateState({
    mode: 'fixed',
    fixedId: id,
    artworkSubtitle: 'retained',
    wallpaperStrength: 55
  });
  assert.equal(edited.current.needsRecheck, true);
  assert.equal(edited.artworkSubtitle, 'retained');
  assert.equal(edited.wallpaperStrength, 55);
  const rotated = await db.updateState({ mode: 'rotation', fixedId: id });
  for (const input of [{ mode: 'fixed' }, { mode: 'fixed', fixedId: id }])
    await assert.rejects(db.updateState(input), { code: 'MEDIA_RECHECK_REQUIRED' });
  assert.deepEqual(await db.getState(), rotated);
  assert.equal((await db.updateState({ mode: 'fixed', fixedId: null })).current, null);
  await holdFixture(file, join(dir, 'bad'));
  await holdFixture(held, file);
  assert.equal((await db.recheckItem(id)).available, true);
  assert.equal((await db.updateState({ fixedId: id })).fixedId, id);
});

test('fixed card and picker always offer recheck and block either failure flag', async () => {
  const source = await readFile(join(root, 'tools/library-settings/02-library-view.js'), 'utf8');
  const nodes = new Map();
  function element() {
    return {
      dataset: {},
      children: [],
      addEventListener() {},
      append(...children) {
        this.children.push(...children);
      },
      replaceChildren(...children) {
        this.children = children;
      }
    };
  }
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const document = {
    body: { classList: { toggle() {} } },
    createElement: element,
    createDocumentFragment: element,
    querySelectorAll: () => []
  };
  const create = vm.runInNewContext(source + '\ncreateLibrary', {
    document,
    AbortSignal,
    URL,
    crypto,
    fetch: async () => new Response(cover),
    Image: class {
      async decode() {}
    },
    window: { ZLPreludeWindowsCompatLoader: { summary: () => '' } }
  });
  const item = {
    id: 'fixed',
    kind: 'image',
    name: 'test.png',
    bytes: cover.length,
    needsRecheck: true,
    unavailable: true
  };
  const model = {
    $,
    draft: { mode: 'fixed', rotationType: 'mixed', fixedId: item.id },
    state: { current: item, fixedId: item.id },
    media: () => '/preview',
    requestGeneration: 0,
    items: [],
    belongsTo: () => true,
    lockControls() {},
    syncDraft() {},
    dirty: () => true,
    same: () => true,
    fields: () => model.draft,
    status(message, error) {
      if (error) assert.fail(message);
    },
    button: (label, click) => ({ label, click }),
    call: async route => {
      if (route === 'library/recheck') return { available: true };
      if (route === 'library') return model.state;
      return { items: [item], browseToken: 'grant' };
    }
  };
  const library = create({ model, defaults, effects: { showWallpaperEffects() {} } });
  $('picker').open = true;
  function buttons(node) {
    return node.label ? [node.label] : (node.children || []).flatMap(buttons);
  }
  for (const [unavailable, needsRecheck] of [
    [true, false],
    [true, true],
    [false, true],
    [false, false]
  ]) {
    Object.assign(item, { unavailable, needsRecheck });
    library.fixedCard();
    await library.loadGrid('picker-grid', true);
    assert.deepEqual(buttons($('fixed-card')), ['重新检查']);
    assert.deepEqual(
      buttons($('picker-grid')),
      unavailable || needsRecheck ? ['重新检查'] : ['选为固定素材', '重新检查']
    );
  }
  // 封面在首次加载失败后恢复，复检成功但没有清单变更，也应重建缩略图。
  $('picker').open = false;
  const card = $('fixed-card'),
    previous = card.children[0];
  card.querySelector = selector => (selector === '.image-error' ? {} : null);
  const check = card.children[1].children.at(-1).children[0];
  assert.equal(check.label, '重新检查');
  await check.click();
  assert.notEqual(card.children[0], previous);
});

test('delayed drops cancel on mode, category, selection or dialog changes and still accept unchanged targets', async () => {
  const code = await readFile(join(root, 'tools/library-settings/10-page.js'), 'utf8');
  const noop = () => {},
    events = {},
    imports = [],
    notices = [];
  const document = {
    querySelectorAll: () => [],
    addEventListener: (type, fn) => {
      events[type] = fn;
    }
  };
  const create = vm.runInNewContext(code + '\ncreatePage', { document });
  const model = {
    $: () => ({ addEventListener: noop }),
    lockControls: noop,
    call: async () => ({}),
    state: {},
    rotationLabels: { image: '图片轮换' },
    draft: { mode: 'fixed', rotationType: 'image', fixedId: 'old' },
    status: message => notices.push(message)
  };
  const ready = Promise.withResolvers();
  create({
    model,
    library: { segmented: noop, refresh: async () => {}, loadGrid: noop },
    sync: { schedulePoll: ready.resolve },
    imports: { importFiles: (files, fixed) => imports.push([files[0].name, fixed]) },
    dialog: { projectTarget: () => null }
  });
  await ready.promise;
  async function drop(mode, change) {
    model.options = null;
    model.draft = { mode, rotationType: 'image', fixedId: 'old' };
    let release;
    const entry = {
      name: 'test.png',
      isFile: true,
      file(done) {
        release = done;
      }
    };
    events.drop({
      preventDefault: noop,
      dataTransfer: { types: ['Files'], items: [{ kind: 'file', webkitGetAsEntry: () => entry }], files: [] }
    });
    change(model.draft);
    const expected = { ...model.draft };
    notices.length = 0;
    release({ name: 'test.png' });
    await wait(0);
    assert.deepEqual(model.draft, expected);
  }
  for (const [mode, change] of [
    [
      'rotation',
      draft => {
        draft.mode = 'fixed';
      }
    ],
    [
      'fixed',
      draft => {
        draft.mode = 'rotation';
      }
    ],
    [
      'rotation',
      draft => {
        draft.rotationType = 'video';
      }
    ],
    [
      'fixed',
      draft => {
        draft.fixedId = 'new';
      }
    ],
    [
      'rotation',
      () => {
        model.options = {};
      }
    ]
  ]) {
    await drop(mode, change);
    assert.match(notices.at(-1), /重新拖入/);
    assert.equal(imports.length, 0);
  }
  await drop('fixed', noop);
  await drop('rotation', draft => {
    draft.artworkSubtitle = 'unrelated edit';
  });
  assert.deepEqual(imports, [
    ['test.png', true],
    ['test.png', false]
  ]);
});

test('a missing random queue tail advances the preview snapshot only and matches the subsequent launch', async () => {
  const dir = await scratch('random-tail'),
    db = createLibraryStore(dir),
    core = createLibraryCore(dir);
  // 固定编号与种子使第 0 轮和第 1 轮的首选必定不同。
  const ids = Array.from({ length: 6 }, (_, n) => '00000000-0000-4000-8000-00000000000' + n);
  for (const id of ids) {
    await db.upload(Readable.from([cover]), { id, name: id + '.png', mime: 'image/png', length: cover.length });
    await db.finishImport(id, prepared);
  }
  await db.updateState({ mode: 'rotation', rotationType: 'image', order: 'random' });
  await core.locked(async () => {
    const state = await core.read();
    state.shuffleSeed = 'queue-test';
    await core.atomic(core.manifest, state);
  });
  for (let i = 0; i < 5; i++) {
    const selected = await db.prepareSelection({ consume: true });
    assert.ok(await selected.commit());
  }
  const state = await core.read(),
    tail = state.remaining[0];
  assert.deepEqual(state.remaining, [ids[0]]);
  const file = join(db.directory, 'items', tail, 'original.png'),
    held = join(dir, 'tail');
  await holdFixture(file, held);
  try {
    const before = await readFile(core.manifest);
    const preview = await db.prepareSelection();
    assert.equal(preview.selectionId, ids[4]);
    assert.equal(await preview.commit(), false);
    const repeat = await db.prepareSelection({ assetReferences: true });
    assert.equal(repeat.selectionId, preview.selectionId);
    assert.deepEqual(await readFile(core.manifest), before);
    const launch = await db.prepareSelection({ consume: true, assetReferences: true });
    assert.equal(launch.selectionId, preview.selectionId);
    assert.equal((await core.read()).cycle, state.cycle + 1);
    assert.ok(await launch.commit());
    assert.equal((await core.read()).cycle, state.cycle + 1);
  } finally {
    await holdFixture(held, file);
  }
  assert.equal((await db.recheckItem(tail)).available, true);
});

test('missing original with intact poster cannot replace a healthy choice via HTTP until rechecked', async () => {
  const dir = await scratch('missing-fixed'),
    server = await makeServer(dir);
  try {
    const db = server.library,
      core = createLibraryCore(dir),
      page = await model(server);
    const healthy = await add(db, 'original.png'),
      missing = await add(db, 'missing.png');
    await db.updateState({ mode: 'rotation', rotationType: 'image', order: 'ordered', fixedId: healthy });
    const item = join(db.directory, 'items', missing),
      path = join(item, 'original.png'),
      held = join(dir, 'held');
    await holdFixture(path, held);
    try {
      for (let n = 0; n < 2; n++) {
        const pick = await db.prepareSelection({ consume: true });
        assert.equal(pick.selectionId, healthy);
        assert.ok(await pick.commit());
      }
      assert.deepEqual(await readFile(join(item, 'poster')), cover);
      assert.equal((await page.call('library/recheck', { id: missing })).available, false);
      const state = await db.getState({ includeItems: true }),
        candidate = state.items.find(i => i.id === missing);
      assert.equal(candidate.unavailable, true);
      assert.ok(!candidate.needsRecheck);
      const before = await readFile(core.manifest);
      for (const mode of ['fixed', 'rotation']) {
        await assert.rejects(
          page.call('library', { mode, fixedId: missing, revision: state.revision, artworkSubtitle: 'discard' }),
          { status: 409, code: 'MEDIA_RECHECK_REQUIRED' }
        );
        assert.deepEqual(await readFile(core.manifest), before);
      }
      assert.equal((await db.getState()).fixedId, healthy);
    } finally {
      await holdFixture(held, path);
    }
    assert.equal((await page.call('library/recheck', { id: missing })).available, true);
    const saved = await page.call('library', {
      mode: 'fixed',
      fixedId: missing,
      revision: (await db.getState()).revision
    });
    assert.equal(saved.state.current.id, missing);
    const pick = await createLibraryStore(dir).prepareSelection({ consume: true });
    assert.equal(pick.selectionId, missing);
    assert.ok(!pick.blank);
  } finally {
    await server.close();
  }
});

test('post-save damage is detected by manual recheck while fixed startup and preview stay read only', async () => {
  const dir = await scratch('post-damage'),
    db = createLibraryStore(dir),
    core = createLibraryCore(dir);
  const id = await add(db, 'chosen.png'),
    held = join(dir, 'held'),
    path = join(db.directory, 'items', id, 'original.png');
  await db.updateState({ mode: 'fixed', fixedId: id });
  const before = await readFile(core.manifest);
  await holdFixture(path, held);
  await writeFile(path, Buffer.alloc(0), { flag: 'wx' });
  try {
    for (const consume of [true, false]) {
      const pick = await db.prepareSelection({ consume });
      assert.ok(pick.blank);
      assert.equal(pick.unavailable, true);
      assert.deepEqual(await readFile(core.manifest), before);
    }
    assert.equal((await db.recheckItem(id)).available, false);
    const edited = await db.updateState({ mode: 'fixed', fixedId: id, wallpaperStrength: 52, artworkSubtitle: 'keep' });
    assert.equal(edited.current.needsRecheck, true);
    assert.equal(edited.current.id, id);
    assert.equal(edited.artworkSubtitle, 'keep');
  } finally {
    await holdFixture(path, join(dir, 'empty'));
    await holdFixture(held, path);
  }
  assert.equal((await db.recheckItem(id)).available, true);
  const restored = await db.prepareSelection({ consume: true });
  assert.equal(restored.selectionId, id);
  assert.ok(!restored.blank);
  assert.equal(restored.images.wallpaperStrength, 52);
  assert.equal(restored.images.artworkSubtitle, 'keep');
});

test('neither bulk nor individual toggles certify missing files and automatic retries still recover', async () => {
  const dir = await scratch('enable-missing'),
    db = createLibraryStore(dir),
    core = createLibraryCore(dir);
  const id = await add(db, 'temporary.png'),
    held = join(dir, 'good'),
    path = join(db.directory, 'items', id, 'original.png');
  await db.updateState({ mode: 'fixed', fixedId: id });
  await db.updateState({ mode: 'rotation', rotationType: 'image' });
  await holdFixture(path, held);
  try {
    for (let n = 0; n < 2; n++) assert.ok((await db.prepareSelection({ consume: true })).blank);
    const state = await db.getState();
    assert.ok(state.current.retryAfter > Date.now());
    assert.equal((await db.setEnabled([id], true)).revision, state.revision);
    for (const value of [id, [id]]) {
      await db.setEnabled(value, false);
      const enabled = await db.setEnabled(value, true);
      assert.equal(enabled.current.enabled, true);
      assert.equal(enabled.current.unavailable, true);
      assert.equal(enabled.current.retryAfter, undefined);
      assert.equal(enabled.rotationCounts.image.enabled, 0);
      const before = await readFile(core.manifest);
      for (const input of [{ mode: 'fixed' }, { mode: 'fixed', fixedId: id }])
        await assert.rejects(db.updateState(input), { code: 'MEDIA_RECHECK_REQUIRED' });
      assert.deepEqual(await readFile(core.manifest), before);
    }
  } finally {
    await holdFixture(held, path);
  }
  const preview = await db.prepareSelection();
  assert.equal(preview.selectionId, id);
  assert.equal((await db.getState()).current.unavailable, true);
  const retry = await db.prepareSelection({ consume: true });
  assert.equal(retry.selectionId, id);
  assert.ok(await retry.commit());
  const recovered = await db.getState();
  assert.equal(recovered.current.unavailable, undefined);
  assert.equal(recovered.rotationCounts.image.enabled, 1);
  assert.equal((await db.updateState({ mode: 'fixed' })).current.id, id);
});

test('new fixed selections revalidate unflagged files without committing or preparing extra posters', async () => {
  const dir = await scratch('fixed-race'),
    db = createLibraryStore(dir),
    core = createLibraryCore(dir);
  const good = await add(db, 'saved.png'),
    other = await add(db, 'draft.png');
  await db.updateState({ mode: 'fixed', fixedId: good });
  const item = join(db.directory, 'items', other);
  const before = await readFile(core.manifest),
    originalFiles = await readdir(item);
  for (const name of ['original.png', 'poster', 'prepared.json']) {
    const path = join(item, name),
      held = join(dir, 'held-' + name);
    await holdFixture(path, held);
    try {
      await assert.rejects(db.updateState({ mode: 'fixed', fixedId: other }), { code: 'MEDIA_RECHECK_REQUIRED' });
      assert.deepEqual(await readFile(core.manifest), before);
    } finally {
      await holdFixture(held, path);
    }
  }
  assert.equal((await db.updateState({ fixedId: other })).fixedId, other);
  assert.deepEqual(await readdir(item), originalFiles);
  await db.updateState({ mode: 'rotation' });
  const path = join(item, 'original.png'),
    held = join(dir, 'good');
  await holdFixture(path, held);
  await writeFile(path, Buffer.alloc(1), { flag: 'wx' });
  try {
    const prior = await readFile(core.manifest);
    await assert.rejects(db.updateState({ mode: 'fixed' }), { code: 'MEDIA_RECHECK_REQUIRED' });
    assert.deepEqual(await readFile(core.manifest), prior);
  } finally {
    await holdFixture(path, join(dir, 'truncated'));
    await holdFixture(held, path);
  }
  assert.equal((await db.updateState({ mode: 'fixed' })).current.id, other);
});

const recheckRequired = { status: 409, code: 'MEDIA_RECHECK_REQUIRED' };
async function portableFixture(t) {
  const dir = await scratch('portable-check'),
    core = createLibraryCore(dir),
    calls = [];
  const server = await createSettingsServer({
    root,
    settingsRoot: dir,
    onLibraryChange: async () => false,
    makeNativeWindow: ({ library }) =>
      createNativeWindowPreview({
        library,
        platform: 'win32',
        lookup: async () => {
          calls.push('lookup');
          return { root: dir };
        },
        run: async (_exe, args) => {
          calls.push(args[1]);
          if (args[1] === 'openWallpaper') assert.deepEqual(await readFile(join(args[3], '..', 'scene.pkg')), pkg);
        }
      })
  });
  t.after(() => server.close());
  await writeFile(join(dir, 'wallpaper64.exe'), 'test fixture', { flag: 'wx' });
  const db = server.library,
    page = await model(server);
  const healthy = await add(db, 'healthy.png');
  await db.updateState({ mode: 'fixed', fixedId: healthy });
  const { id, pkg, pack } = await makeScene(dir, server);
  const base = join(db.directory, 'items', id),
    path = join(base, 'scene', 'native.pkg'),
    preparedPath = join(base, 'prepared.json');
  const openPreview = async () => {
    const { revision, browseToken } = await page.call('library?items=1');
    return page.call('library/native-window', { action: 'open', id, revision, browseToken });
  };
  async function damage(bytes, run) {
    const held = join(dir, 'intact.pkg');
    await holdFixture(path, held);
    try {
      if (bytes !== null) await writeFile(path, bytes, { flag: 'wx' });
      await run();
    } finally {
      if (bytes !== null) await holdFixture(path, join(dir, 'broken-' + bytes.length + '.pkg'));
      await holdFixture(held, path);
    }
  }
  return { dir, core, db, page, healthy, id, pkg, pack, path, preparedPath, openPreview, calls, damage };
}

test('portable PKG missing, empty, truncated or enlarged cannot replace a fixed choice or reach the engine', async t => {
  const { db, page, healthy, core, id, pkg, path, preparedPath, openPreview, calls, damage } = await portableFixture(t);
  assert.equal(JSON.parse(await readFile(preparedPath, 'utf8')).nativePkgBytes, pkg.length);
  await db.updateState({ mode: 'rotation', order: 'ordered', rotationType: 'mixed' });
  const first = await db.prepareSelection({ consume: true });
  assert.equal(first.selectionId, healthy);
  assert.ok(await first.commit());
  await db.updateState({ mode: 'fixed' });
  assert.ok((await core.read()).remaining.includes(id));
  const before = await readFile(core.manifest),
    revision = (await db.getState()).revision;
  for (const bytes of [null, Buffer.alloc(0), pkg.subarray(0, -1), Buffer.concat([pkg, Buffer.alloc(1)])]) {
    await damage(bytes, async () => {
      await assert.rejects(
        page.call('library', { mode: 'fixed', fixedId: id, revision, rotationType: 'scene' }),
        recheckRequired
      );
      await assert.rejects(openPreview(), recheckRequired);
      assert.deepEqual(calls, []);
      assert.deepEqual(await readFile(core.manifest), before);
      assert.equal((await db.prepareSelection({ consume: true })).selectionId, healthy);
    });
  }
  assert.equal((await db.recheckItem(id)).available, true);
  await db.updateState({ mode: 'fixed', fixedId: id, revision });
  assert.equal((await db.prepareSelection({ consume: true })).scene.nativeSource, path);
  await openPreview();
  assert.deepEqual(calls, ['lookup', 'openWallpaper']);
});

test('truncated portable PKG is skipped in rotation with or without a fallback, then recovers after recheck', async t => {
  const { db, core, id, pkg, pack, openPreview, calls, damage } = await portableFixture(t);
  const other = await add(db, 'fallback.zl-prelude-windows-scene', pack, SCENE_PORTABLE_MIME);
  await db.updateState({ mode: 'rotation', rotationType: 'scene', order: 'ordered', fixedId: id });
  await damage(pkg.subarray(0, -1), async () => {
    const before = await readFile(core.manifest);
    await assert.rejects(db.updateState({ mode: 'fixed' }), recheckRequired);
    assert.equal((await db.prepareSelection()).selectionId, other);
    assert.deepEqual(await readFile(core.manifest), before);
    const selected = await db.prepareSelection({ consume: true, assetReferences: true });
    assert.equal(selected.selectionId, other);
    assert.ok(await selected.commit());
    assert.equal((await db.getState()).current.unavailable, true);
    await db.setEnabled(other, false);
    await db.setEnabled(id, false);
    await db.setEnabled(id, true);
    const only = await db.prepareSelection({ consume: true });
    assert.ok(only.blank);
    assert.equal(only.selectionId, null);
    assert.equal((await db.recheckItem(id)).available, false);
  });
  await assert.rejects(openPreview(), recheckRequired);
  assert.deepEqual(calls, []);
  assert.equal((await db.recheckItem(id)).available, true);
  const recovered = await db.prepareSelection({ consume: true });
  assert.equal(recovered.selectionId, id);
  assert.ok(await recovered.commit());
  await db.updateState({ mode: 'fixed' });
  assert.equal((await db.prepareSelection()).selectionId, id);
  await openPreview();
  assert.deepEqual(calls, ['lookup', 'openWallpaper']);
});

test('portable items without a stored digest validate the index and scene.json on read without trusting or rewriting damaged lengths', async t => {
  const { db, dir, id, preparedPath, pkg, openPreview, core, calls, damage } = await portableFixture(t);
  const data = JSON.parse(await readFile(preparedPath, 'utf8'));
  delete data.nativePkgBytes;
  delete data.nativePkgSha256;
  delete data.nativePkgProof;
  await holdFixture(preparedPath, join(dir, 'new-prepared.json'));
  await writeFile(preparedPath, JSON.stringify(data), { flag: 'wx' });
  const previous = await readFile(preparedPath);
  await db.updateState({ mode: 'rotation', rotationType: 'scene' });
  const before = await readFile(core.manifest);
  const brokenJson = Buffer.from(pkg);
  brokenJson[brokenJson.length - 1] = 0;
  for (const bytes of [pkg.subarray(0, -1), brokenJson]) {
    await damage(bytes, async () => {
      await assert.rejects(db.updateState({ mode: 'fixed', fixedId: id }), recheckRequired);
      await assert.rejects(openPreview(), recheckRequired);
      assert.ok((await db.prepareSelection()).blank);
      assert.deepEqual(await readFile(core.manifest), before);
      assert.deepEqual(await readFile(preparedPath), previous);
    });
  }
  assert.deepEqual(calls, []);
  assert.equal((await db.prepareSelection()).selectionId, id);
  await db.updateState({ mode: 'fixed', fixedId: id });
  assert.equal((await db.prepareSelection()).selectionId, id);
  await openPreview();
  assert.deepEqual(calls, ['lookup', 'openWallpaper']);
  assert.deepEqual(await readFile(preparedPath), previous);
});

test('a saved portable scene damaged later cannot play or open a native preview until repaired', async t => {
  const { db, id, pkg, core, damage, openPreview, calls } = await portableFixture(t);
  // 明确清空历史，单独验证没有上一张固定背景时的原位恢复。
  await db.updateState({ mode: 'fixed', fixedId: null });
  await db.updateState({ mode: 'fixed', fixedId: id });
  const before = await readFile(core.manifest);
  await damage(pkg.subarray(0, -1), async () => {
    for (const consume of [false, true]) {
      const pick = await db.prepareSelection({ consume, assetReferences: true });
      assert.ok(pick.blank && pick.unavailable);
      assert.equal(pick.scene, undefined);
    }
    await assert.rejects(openPreview(), recheckRequired);
    assert.deepEqual(calls, []);
    assert.deepEqual(await readFile(core.manifest), before);
    assert.equal((await db.recheckItem(id)).available, false);
  });
  assert.equal((await db.recheckItem(id)).available, true);
  assert.ok((await db.prepareSelection({ consume: true })).scene.nativeSource);
});

test('a truncated PKG between preparation and commit cannot become the recorded length', async t => {
  const { db, pack, pkg, core, dir } = await portableFixture(t);
  const { id } = await db.upload(Readable.from([pack]), { mime: SCENE_PORTABLE_MIME, name: 'pending.zl-prelude-windows-scene' });
  await db.prepareScene(id);
  await db.prepareScene(id);
  const path = join(db.directory, 'pending', id, 'scene', 'native.pkg');
  const before = await readFile(core.manifest);
  await holdFixture(path, join(dir, 'pending-intact.pkg'));
  await writeFile(path, pkg.subarray(0, -1), { flag: 'wx' });
  await assert.rejects(db.finishImport(id, prepared), { code: 'SCENE_SOURCE_CHANGED', status: 409 });
  assert.deepEqual(await readFile(core.manifest), before);
  assert.ok(!(await db.getState({ includeItems: true })).items.some(item => item.id === id));
});

test('native preview refuses a portable PKG truncated after selection but before staging', async t => {
  const { db, dir, id, path, pkg } = await portableFixture(t);
  await db.updateState({ mode: 'fixed', fixedId: id });
  const held = join(dir, 'preview-original.pkg');
  let launched = false;
  const preview = createNativeWindowPreview({
    library: db,
    platform: 'win32',
    lookup: async () => {
      await holdFixture(path, held);
      await writeFile(path, pkg.subarray(0, -1), { flag: 'wx' });
      return { root: dir };
    },
    run: async () => {
      launched = true;
    }
  });
  try {
    await assert.rejects(preview.open(id), recheckRequired);
    assert.equal(launched, false);
  } finally {
    await preview.dispose();
    await holdFixture(path, join(dir, 'truncated-at-preview.pkg'));
    await holdFixture(held, path);
  }
});

function mutatePackage(pkg, change) {
  const data = Buffer.from(pkg);
  if (change === 'index') data.writeUInt32LE(data.length + 1, 16 + 4 + 'scene.json'.length + 4);
  if (change === 'json') data[data.length - 1] = 0;
  if (change === 'valid') {
    const offset = data.indexOf(Buffer.from('"width":32'));
    assert.ok(offset >= 0);
    data[offset + '"width":3'.length] = 49;
    assert.equal(inspectNativePackage(data).canvas.width, 31);
  }
  assert.equal(data.length, pkg.length);
  assert.notDeepEqual(data, pkg);
  return data;
}

for (const change of ['index', 'json', 'valid']) {
  test('equal-length portable change is blocked on save, rotation and preview: ' + change, async t => {
    const { db, dir, healthy, id, pack, pkg, core, preparedPath, damage, openPreview, calls, page } =
      await portableFixture(t);
    const other = await add(db, 'other.zl-prelude-windows-scene', pack, SCENE_PORTABLE_MIME);
    const data = JSON.parse(await readFile(preparedPath, 'utf8'));
    assert.equal(data.nativePkgBytes, pkg.length);
    assert.equal(data.nativePkgSha256, createHash('sha256').update(pkg).digest('hex'));
    assert.equal((await db.nativeWindowItem(id, { allowBrowse: true })).nativePkgBytes, pkg.length);
    const before = await readFile(core.manifest),
      revision = (await db.getState()).revision;
    await damage(mutatePackage(pkg, change), async () => {
      await assert.rejects(page.call('library', { revision, mode: 'fixed', fixedId: id }), recheckRequired);
      await assert.rejects(openPreview(), recheckRequired);
      assert.deepEqual(calls, []);
      assert.deepEqual(await readFile(core.manifest), before);
      assert.equal((await db.prepareSelection({ consume: true })).selectionId, healthy);
      const reopened = createLibraryStore(dir);
      await assert.rejects(reopened.updateState({ fixedId: id }), recheckRequired);
      await db.updateState({ mode: 'rotation', rotationType: 'scene', order: 'ordered' });
      const snapshot = await readFile(core.manifest);
      assert.equal((await db.prepareSelection()).selectionId, other);
      assert.deepEqual(await readFile(core.manifest), snapshot);
      const selected = await db.prepareSelection({ consume: true, assetReferences: true });
      assert.equal(selected.selectionId, other);
      assert.ok(await selected.commit());
      assert.equal((await db.recheckItem(id)).available, false);
    });
    assert.ok((await db.recheckItem(id)).available);
    await db.updateState({ mode: 'fixed', fixedId: id });
    await openPreview();
    assert.deepEqual(calls, ['lookup', 'openWallpaper']);
  });
}

test('equal-length portable change cannot be published between preparation and commit', async t => {
  const { db, dir, core, pkg, pack } = await portableFixture(t);
  const before = await readFile(core.manifest);
  for (const change of ['index', 'json', 'valid']) {
    const { id } = await db.upload(Readable.from([pack]), { mime: SCENE_PORTABLE_MIME, name: 'pending.zl-prelude-windows-scene' });
    await db.prepareScene(id);
    const file = join(db.directory, 'pending', id, 'scene', 'native.pkg');
    await holdFixture(file, join(dir, change + '.pkg'));
    await writeFile(file, mutatePackage(pkg, change), { flag: 'wx' });
    await assert.rejects(db.finishImport(id, prepared), { status: 409, code: 'SCENE_SOURCE_CHANGED' });
    assert.deepEqual(await readFile(core.manifest), before);
  }
});

test('native preview checks the actual staged portable PKG even after a valid selection', async t => {
  const { db, dir, id, pkg, path } = await portableFixture(t);
  await db.updateState({ mode: 'fixed', fixedId: id });
  for (const change of ['json', 'valid']) {
    const held = join(dir, 'intact-' + change + '.pkg');
    const preview = createNativeWindowPreview({
      library: db,
      platform: 'win32',
      lookup: async () => {
        await holdFixture(path, held);
        await writeFile(path, mutatePackage(pkg, change), { flag: 'wx' });
        return { root: dir };
      },
      run: async () => assert.fail('changed package reached the preview engine')
    });
    try {
      await assert.rejects(preview.open(id), recheckRequired);
    } finally {
      await preview.dispose();
      await holdFixture(path, join(dir, 'bad-' + change + '.pkg'));
      await holdFixture(held, path);
    }
  }
  assert.equal((await db.nativeWindowItem(id)).path, path);
});

test('failed fixed recheck restores only the previous verified choice and preserves other settings across restarts', async t => {
  const { db, dir, core, id, pkg, healthy, page, damage } = await portableFixture(t);
  await db.updateState({ mode: 'rotation', rotationType: 'mixed', order: 'ordered' });
  const first = await db.prepareSelection({ consume: true });
  assert.ok(await first.commit());
  await db.updateState({ mode: 'fixed', fixedId: id });
  await db.updateState({ mode: 'fixed', fixedId: id, wallpaperStrength: 56, artworkSubtitle: 'stay' });
  const before = await core.read();
  assert.ok(before.remaining.length);
  await damage(mutatePackage(pkg, 'valid'), async () => {
    const readOnly = await db.prepareSelection({ consume: true });
    assert.ok(readOnly.unavailable);
    assert.deepEqual(await core.read(), before);
    const result = await page.call('library/recheck', { id });
    assert.equal(result.available, false);
    assert.equal(result.restoredFixedId, healthy);
    assert.equal(result.state.current.id, healthy);
    const after = await core.read();
    assert.equal(after.revision, before.revision + 1);
    assert.equal(after.fixedId, healthy);
    assert.deepEqual(after.remaining, before.remaining);
    assert.equal(after.artworkSubtitle, 'stay');
    assert.equal(after.wallpaperStrength, 56);
    assert.equal(after.items.find(x => x.id === id).needsRecheck, true);
    const pick = await createLibraryStore(dir).prepareSelection({ consume: true });
    assert.equal(pick.selectionId, healthy);
    assert.ok(!pick.blank);
    assert.equal((await db.recheckItem(id)).available, false);
    assert.deepEqual(await core.read(), after);
  });
  assert.equal((await db.recheckItem(id)).available, true);
  assert.equal((await db.getState()).fixedId, healthy);
  await db.updateState({ fixedId: id });
  assert.equal((await db.prepareSelection()).selectionId, id);
});

test('failed fixed recheck never selects an unrelated, deleted or corrupt former background', async t => {
  const { db, dir, id, pkg, healthy, damage } = await portableFixture(t);
  await add(db, 'unrelated.png');
  await db.updateState({ mode: 'fixed', fixedId: id });
  const old = join(db.directory, 'items', healthy, 'original.png');
  await holdFixture(old, join(dir, 'old.png'));
  await writeFile(old, Buffer.alloc(cover.length), { flag: 'wx' });
  await damage(mutatePackage(pkg, 'json'), async () => {
    assert.equal((await db.recheckItem(id)).available, false);
    assert.equal((await db.getState()).fixedId, id);
    await db.removeItem(healthy);
    assert.equal((await db.recheckItem(id)).available, false);
    assert.equal((await db.getState()).fixedId, id);
  });
});

test('portable records with missing or length-only metadata detect valid JSON changes even after an earlier successful read', async t => {
  const { db, dir, preparedPath, path, pkg, id, openPreview, calls } = await portableFixture(t);
  for (const lengthOnly of [false, true]) {
    const next = lengthOnly ? { nativePkgBytes: pkg.length } : {};
    const data = JSON.parse(await readFile(preparedPath, 'utf8'));
    delete data.nativePkgProof;
    delete data.nativePkgSha256;
    delete data.nativePkgBytes;
    await holdFixture(preparedPath, join(dir, 'record-' + lengthOnly + '.json'));
    await writeFile(preparedPath, JSON.stringify({ ...data, ...next }), { flag: 'wx' });
    await db.nativeWindowItem(id, { allowBrowse: true });
    const before = await lstat(path);
    const good = await readFile(path);
    await writeFile(path, mutatePackage(pkg, 'valid'), { flag: 'r+' });
    await utimes(path, before.atime, before.mtime);
    try {
      await assert.rejects(openPreview(), recheckRequired);
      await assert.rejects(db.updateState({ fixedId: id }), recheckRequired);
      assert.deepEqual(calls, []);
    } finally {
      await holdFixture(path, join(dir, 'changed-' + lengthOnly + '.pkg'));
      await writeFile(path, good, { flag: 'wx' });
    }
  }
  assert.equal((await db.nativeWindowItem(id, { allowBrowse: true })).path, path);
});

test('portable integrity proof is optional, read-only for previews and invalidated across restarts', async t => {
  const { db, dir, core, id, pkg, preparedPath, damage } = await portableFixture(t);
  await db.updateState({ mode: 'fixed', fixedId: id });
  const data = JSON.parse(await readFile(preparedPath, 'utf8'));
  delete data.nativePkgBytes;
  delete data.nativePkgSha256;
  delete data.nativePkgProof;
  await holdFixture(preparedPath, join(dir, 'new-format.json'));
  await writeFile(preparedPath, JSON.stringify(data), { flag: 'wx' });
  const cache = join(db.directory, 'items', id, 'native-cache');
  const proof = join(cache, 'verified-v1.json');
  const before = await readFile(core.manifest);
  const launch = () => createLibraryStore(dir).prepareSelection({ consume: true });
  assert.equal((await db.prepareSelection()).selectionId, id);
  await assert.rejects(lstat(proof), { code: 'ENOENT' });
  assert.equal((await db.prepareSelection({ consume: true })).selectionId, id);
  const recorded = JSON.parse(await readFile(proof, 'utf8'));
  assert.ok(recorded.proof.startsWith(createHash('sha256').update(pkg).digest('hex') + ':'));
  assert.equal((await launch()).selectionId, id);
  await damage(mutatePackage(pkg, 'valid'), async () => {
    assert.ok((await launch()).unavailable);
    assert.deepEqual(JSON.parse(await readFile(proof, 'utf8')), recorded);
  });
  await holdFixture(proof, join(dir, 'held-proof.json'));
  await holdFixture(cache, join(dir, 'held-cache'));
  await writeFile(cache, 'unavailable', { flag: 'wx' });
  assert.equal((await launch()).selectionId, id);
  assert.equal(await readFile(cache, 'utf8'), 'unavailable');
  assert.deepEqual(await readFile(core.manifest), before);
  assert.deepEqual(JSON.parse(await readFile(preparedPath, 'utf8')), data);
});

test('portable native window rejects an altered preview copy when the library source is still intact', async t => {
  const { db, dir, id, path, pkg } = await portableFixture(t);
  await db.updateState({ mode: 'fixed', fixedId: id });
  let changed = false,
    launched = false;
  const preview = createNativeWindowPreview({
    library: {
      ...db,
      safe: async file => {
        await db.safe(file);
        if (!changed && file.endsWith(sep + 'scene.pkg') && file.includes(sep + 'native-window-preview' + sep)) {
          await holdFixture(file, join(dir, 'good-copy.pkg'));
          await writeFile(file, mutatePackage(pkg, 'valid'), { flag: 'wx' });
          changed = true;
        }
      }
    },
    platform: 'win32',
    lookup: async () => ({ root: dir }),
    run: async () => {
      launched = true;
    }
  });
  try {
    await assert.rejects(preview.open(id), recheckRequired);
    assert.ok(changed);
    assert.ok(!launched);
    assert.deepEqual(await readFile(path), pkg);
  } finally {
    await preview.dispose();
  }
});
