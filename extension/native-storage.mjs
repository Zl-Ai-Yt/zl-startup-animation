// 原版播放副本与双缓冲位图槽的回收。
import { randomUUID } from 'node:crypto';
import { stat, lstat, mkdir, rename, readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve, relative, isAbsolute, sep, parse } from 'node:path';
export async function scopedPath(root, path) {
  const absolute = resolve(path),
    part = relative(resolve(root), absolute);
  if (isAbsolute(part) || part === '..' || part.startsWith('..' + sep)) throw Error('原版素材路径超出项目目录。');
  let cursor = parse(absolute).root;
  for (const component of absolute.slice(cursor.length).split(sep).filter(Boolean)) {
    cursor = join(cursor, component);
    try {
      const entry = await lstat(cursor);
      if (entry.isSymbolicLink() || (!entry.isDirectory() && entry.nlink !== 1)) throw Error('原版素材路径包含链接。');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return absolute;
}
// Each combination of scene options, interactions and audio has a playback copy in w.
// A sibling <key>.used marker records activity without changing engine files.
// Pruning retains a recent alternative so toggling audio can reuse it.
const cacheKeyName = /^(?:[a-f0-9]{24}|[a-f0-9]{64})$/;
export const nativeCacheTouchMs = 5 * 60 * 1000,
  nativeCacheIdleMs = 15 * 60 * 1000;
async function lastCacheUse(base, key) {
  // Use the creation time when no usage marker exists.
  for (const path of [join(base, key + '.used'), join(base, key, 'project.json')]) {
    try {
      return (await stat(path)).mtimeMs;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return 0;
}
export async function pruneNativeCache(root, base, keep, now = Date.now()) {
  const others = [];
  for (const name of await readdir(base)) {
    if (name !== keep && cacheKeyName.test(name)) others.push({ key: name, used: await lastCacheUse(base, name) });
  }
  others.sort((a, b) => b.used - a.used);
  const trash = join(resolve(root), '待删除', '原版场景缓存'),
    moved = [];
  for (const { key, used } of others.slice(1)) {
    if (now - used < nativeCacheIdleMs) continue;
    try {
      const target = join(trash, `${now}-${key}`);
      await scopedPath(root, join(base, key));
      await scopedPath(root, target);
      await mkdir(trash, { recursive: true });
      await rename(join(base, key), target);
      await rename(join(base, key + '.used'), target + '.used').catch(() => {});
      moved.push(key);
    } catch {
      // Still open somewhere (or locked by a scanner): try again at the next session.
    }
  }
  return moved;
}
// Keep two frame buffers for the runner and preview. Reclaim a spare under the
// session name for unique image URLs. Quarantine unexpected files.
const spareName = /^spare-[a-f0-9]{32}$/,
  slotName = /^[01]-\d{1,9}\.bmp$/,
  maxSpares = 2;
async function retireFrameSlots(root, outputDir) {
  const trash = join(resolve(root), '待删除', '原版画面缓冲'),
    target = join(trash, basename(outputDir));
  await scopedPath(root, outputDir);
  await scopedPath(root, target);
  await mkdir(trash, { recursive: true });
  await rename(outputDir, target);
}
export async function claimFrameSlots(root, outputDir) {
  const base = dirname(outputDir);
  await scopedPath(root, outputDir);
  await mkdir(base, { recursive: true });
  for (const name of (await readdir(base)).filter(name => spareName.test(name))) {
    try {
      await scopedPath(root, join(base, name));
      await rename(join(base, name), outputDir);
    } catch {
      continue; // another session took it first
    }
    try {
      for (const entry of await readdir(outputDir)) {
        const path = join(outputDir, entry);
        await scopedPath(root, path);
        if (!slotName.test(entry) || !(await lstat(path)).isFile()) throw Error('原版画面缓冲内容异常。');
      }
      return true;
    } catch {
      await retireFrameSlots(root, outputDir);
      break;
    }
  }
  await mkdir(outputDir, { recursive: true });
  return false;
}
export async function releaseFrameSlots(root, outputDir) {
  try {
    await stat(outputDir);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const base = dirname(outputDir);
  if ((await readdir(base)).filter(name => spareName.test(name)).length < maxSpares) {
    const spare = join(base, 'spare-' + randomUUID().replaceAll('-', ''));
    await scopedPath(root, outputDir);
    await scopedPath(root, spare);
    await rename(outputDir, spare);
    return 'spare';
  }
  await retireFrameSlots(root, outputDir);
  return 'trash';
}
