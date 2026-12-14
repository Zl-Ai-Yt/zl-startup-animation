import { test } from 'node:test';
import { testOutput } from './test-output.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { createLibraryStore } from '../extension/media-library.mjs';
import { encodePng } from '../extension/scene-assets.mjs';
import { inspectNativePackage, nativeManifest, writeNativePackage } from '../extension/native-wallpaper.mjs';
import { writeSceneZip, SCENE_PORTABLE_MIME } from '../extension/scene-package.mjs';

async function fixture(t) {
  const out = testOutput;
  await mkdir(out, { recursive: true });
  const root = await mkdtemp(join(out, 'rotation-queue-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = createLibraryStore(root);
  const cover = await encodePng(32, 18, Buffer.alloc(32 * 18 * 4, 255));
  async function add(name, kind = 'image') {
    let data = cover;
    const mime = { image: 'image/png', video: 'video/mp4', scene: SCENE_PORTABLE_MIME }[kind];
    if (kind === 'video') {
      // The queue only validates that the uploaded source and prepared cover exist.
      // This sentinel is not a claim about video decoding.
      data = Buffer.from('000000186674797069736F6D0000020069736F6D69736F32', 'hex');
    } else if (kind === 'scene') {
      const path = join(root, name + '.pkg');
      await writeNativePackage(path, new Map([['scene.json',
        Buffer.from(JSON.stringify({ general: { orthogonalprojection: { width: 32, height: 18 } }, objects: [] }))]]));
      const pkg = await readFile(path);
      const hash = createHash('sha256').update(pkg).digest('hex');
      const manifest = nativeManifest(inspectNativePackage(pkg), hash, name, cover);
      data = await writeSceneZip(new Map([['manifest.json', Buffer.from(JSON.stringify(manifest))],
        ['original.pkg', pkg], ['textures/cover.png', cover]]));
    }
    const extension = { image: '.png', video: '.mp4', scene: '.zl-prelude-windows-scene' }[kind];
    const { id } = await db.upload(Readable.from([data]), { name: name + extension, mime, length: data.length });
    if (kind === 'scene') await db.prepareScene(id);
    await db.finishImport(id, { artwork: 'data:image/png;base64,' + cover.toString('base64'), contours: [[[0, 0], [1, 1]]] });
    return id;
  }
  async function consume(expected) {
    const selected = await db.prepareSelection({ consume: true });
    assert.equal(selected.selectionId, expected);
    assert.equal(await selected.commit(), true);
    return selected;
  }
  return { db, root, add, consume };
}

test('Select all for a partially played group keeps every upcoming item and does not invalidate its lease', async t => {
  const { db, add, consume } = await fixture(t);
  const a = await add('img-a'), b = await add('img-b'), c = await add('vid-c', 'video');
  await db.updateState({ mode: 'rotation', rotationType: 'mixed', order: 'ordered' });
  await consume(a);
  // The next image has been prepared, but the app has not yet confirmed its first frame.
  const next = await db.prepareSelection({ consume: true });
  assert.equal(next.selectionId, b);
  const revision = (await db.getState()).revision;
  assert.equal((await db.setEnabled([a, b], true)).revision, revision);
  assert.equal(await next.commit(), true);
  await consume(c);
  await consume(a);
});

test('Selecting all enables the disabled item without removing the already-enabled upcoming item', async t => {
  const { db, add, consume } = await fixture(t);
  const a = await add('img-a'), b = await add('img-b'), c = await add('vid-c', 'video'), d = await add('img-d');
  await db.updateState({ mode: 'rotation', rotationType: 'mixed', order: 'ordered' });
  await db.setEnabled(d, false);
  await consume(a);
  await db.setEnabled([a, b, d], true);
  await consume(b);
  await consume(c);
  await consume(a);
  await consume(b);
  await consume(c);
  await consume(d);
});

test('Mixed rotation consumes each kind in order; preview, rollback and missing files behave predictably', async t => {
  const { db, root, add, consume } = await fixture(t);
  const image = await add('img'), video = await add('vid', 'video'), scene = await add('pkg', 'scene');
  await db.updateState({ mode: 'rotation', rotationType: 'mixed', order: 'ordered' });
  assert.equal((await db.prepareSelection()).selectionId, image);
  assert.equal((await db.prepareSelection()).selectionId, image);
  const tentative = await db.prepareSelection({ consume: true });
  assert.equal(tentative.selectionId, image);
  assert.equal((await db.prepareSelection({ consume: true })).busy, true);
  assert.equal(await tentative.rollback(), true);
  assert.equal((await consume(image)).media.kind, 'image');
  assert.equal((await consume(video)).media.kind, 'video');
  assert.equal((await consume(scene)).media.kind, 'scene');
  await consume(image);
  await rename(join(root, 'Windows', 'media-library', 'items', video, 'original.mp4'), join(root, 'missing.mp4'));
  await consume(scene);
  await db.updateState({ rotationType: 'image' });
  await consume(image);
  await consume(image);
});

test('Random rotation has no duplicates within a cycle or across its boundary', async t => {
  const { db, add } = await fixture(t);
  const ids = new Set([await add('img'), await add('vid', 'video'), await add('pkg', 'scene')]);
  await db.updateState({ mode: 'rotation', rotationType: 'mixed', order: 'random' });
  let previous;
  for (let cycle = 0; cycle < 3; cycle++) {
    const seen = new Set();
    for (let i = 0; i < ids.size; i++) {
      const selected = await db.prepareSelection({ consume: true });
      assert.ok(ids.has(selected.selectionId));
      assert.ok(!seen.has(selected.selectionId));
      assert.notEqual(selected.selectionId, previous);
      seen.add(selected.selectionId);
      previous = selected.selectionId;
      assert.equal(await selected.commit(), true);
    }
    assert.deepEqual(seen, ids);
  }
});
