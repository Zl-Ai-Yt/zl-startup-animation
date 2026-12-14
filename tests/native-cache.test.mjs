import { test } from 'node:test';
import { testOutput } from './test-output.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pruneNativeCache, nativeCacheIdleMs } from '../extension/native-wallpaper.mjs';

const output = testOutput;
const key = n => String(n).repeat(64);
const hour = 3600 * 1000;

// copies: [key number, last use (ms before now), marked with .used (else project.json counts)]
async function cache(copies, now) {
  await mkdir(output, { recursive: true });
  const root = await mkdtemp(join(output, 'native-cache-'));
  const base = join(root, 'Windows', 'media-library', 'items', 'x', 'native-cache');
  for (const [n, ago, marked] of copies) {
    const dir = join(base, key(n));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'project.json'), '{}');
    await writeFile(join(dir, 'scene.pkg'), 'pkg');
    const when = new Date(now - ago);
    if (marked) {
      await writeFile(join(base, key(n) + '.used'), '');
      await utimes(join(base, key(n) + '.used'), when, when);
    } else await utimes(join(dir, 'project.json'), when, when);
  }
  // Other entries of native-cache are not playback copies.
  await mkdir(join(base, 'restored'), { recursive: true });
  await mkdir(join(base, 'prep-abc'), { recursive: true });
  return { root, base };
}

// One playback copy exists per set of scene options, interactions and sound settings.
test('idle playback copies of a scene move to 待删除; the latest other one stays for a quick switch back', async () => {
  const now = Date.now();
  const { root, base } = await cache(
    [
      [1, 0, true], // the session being opened
      [2, 2 * hour, true], // the most recently used other copy: kept
      [3, 5 * hour, true],
      [4, 30 * hour, false] // made before the marks existed: its preparation time counts
    ],
    now
  );
  assert.deepEqual((await pruneNativeCache(root, base, key(1), now)).sort(), [key(3), key(4)]);
  assert.deepEqual(
    (await readdir(base)).sort(),
    [key(1), key(1) + '.used', key(2), key(2) + '.used', 'prep-abc', 'restored'].sort()
  );
  const trash = join(root, '待删除', '原版场景缓存');
  assert.ok(existsSync(join(trash, `${now}-${key(3)}`, 'scene.pkg')));
  assert.ok(existsSync(join(trash, `${now}-${key(3)}.used`)));
  assert.ok(existsSync(join(trash, `${now}-${key(4)}`, 'project.json')));
  // Nothing else to release at the next session.
  assert.deepEqual(await pruneNativeCache(root, base, key(1), now), []);
});

test('copies that other sessions are still using are never moved', async () => {
  const now = Date.now();
  const { root, base } = await cache(
    [
      [1, 0, true],
      [2, nativeCacheIdleMs / 3, true], // running elsewhere (marked every few minutes)
      [3, nativeCacheIdleMs / 2, true], // running elsewhere too
      [4, 3 * hour, true]
    ],
    now
  );
  assert.deepEqual(await pruneNativeCache(root, base, key(1), now), [key(4)]);
  for (const n of [1, 2, 3]) assert.ok(existsSync(join(base, key(n), 'scene.pkg')));
});
