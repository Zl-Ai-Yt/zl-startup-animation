import { test } from 'node:test';
import { testOutput } from './test-output.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claimFrameSlots, releaseFrameSlots } from '../extension/native-wallpaper.mjs';

const output = testOutput;
const title = n => 'ZL-Prelude-Windows-WE-' + String(n).repeat(32);

async function fixture() {
  await mkdir(output, { recursive: true });
  const root = await mkdtemp(join(output, 'frame-slots-'));
  return { root, base: join(root, 'Windows', 'native-output') };
}

// A finished session's bitmap slots are kept for the next session instead of piling up in 待删除.
test('the next session takes over the slots the last one left, under its own name', async () => {
  const { root, base } = await fixture();
  const first = join(base, title(1));
  assert.equal(await claimFrameSlots(root, first), false, 'nothing to reuse yet');
  await writeFile(join(first, '0-1.bmp'), 'a');
  await writeFile(join(first, '1-1.bmp'), 'b');
  assert.equal(await releaseFrameSlots(root, first), 'spare');
  const [spare, ...others] = await readdir(base);
  assert.match(spare, /^spare-[a-f0-9]{32}$/);
  assert.deepEqual(others, []);

  const second = join(base, title(2));
  assert.equal(await claimFrameSlots(root, second), true);
  assert.deepEqual((await readdir(second)).sort(), ['0-1.bmp', '1-1.bmp']);
  assert.deepEqual(await readdir(base), [title(2)], 'the spare is gone: it is this session now');
  assert.equal(existsSync(join(root, '待删除')), false, 'nothing went to 待删除');
  // A session that never wrote a bitmap (an import's cover) leaves nothing behind.
  assert.equal(await releaseFrameSlots(root, join(base, title(3))), null);
});

test('at most two spares are kept; more, or anything unexpected, go to 待删除', async () => {
  const { root, base } = await fixture();
  for (const n of [1, 2, 3]) {
    const dir = join(base, title(n));
    await claimFrameSlots(root, dir);
    await writeFile(join(dir, '0-1.bmp'), 'x');
  }
  assert.equal(await releaseFrameSlots(root, join(base, title(1))), 'spare');
  assert.equal(await releaseFrameSlots(root, join(base, title(2))), 'spare');
  assert.equal(await releaseFrameSlots(root, join(base, title(3))), 'trash');
  assert.ok(existsSync(join(root, '待删除', '原版画面缓冲', title(3), '0-1.bmp')));
  assert.equal((await readdir(base)).filter(name => name.startsWith('spare-')).length, 2);

  // A spare holding something other than slot files is not reused.
  const { root: other, base: otherBase } = await fixture();
  await mkdir(join(otherBase, 'spare-' + 'a'.repeat(32)), { recursive: true });
  await writeFile(join(otherBase, 'spare-' + 'a'.repeat(32), 'notes.txt'), 'x');
  const next = join(otherBase, title(4));
  assert.equal(await claimFrameSlots(other, next), false);
  assert.deepEqual(await readdir(next), [], 'a fresh, empty folder');
  assert.ok(existsSync(join(other, '待删除', '原版画面缓冲', title(4), 'notes.txt')));
});
