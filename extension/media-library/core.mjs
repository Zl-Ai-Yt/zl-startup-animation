import appDefaults from '../../shared/defaults.js';
// Storage of the library: paths, the link-checked file helpers, quarantine to 待删除, atomic
// writes, library.json (defaults, validation, cache) and the cross-process lock.
// Part of the library store: createLibraryStore (media-library.mjs) builds the store from
// these parts in order. The functions are the store's own, moved here unchanged; a part sees
// the earlier parts' names through `store`.
import { lstat, mkdir, readFile, writeFile, rename, stat, readdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve, join, dirname, parse } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { validateScenePlayback, DEFAULT_SCENE_PLAYBACK } from '../settings-file.mjs';
import { ID, MIME, renameSettled, sleep, processQueues, fail, running } from './common.mjs';

// 同一进程可能有多个设置服务。只允许接管自己已经结束且身份未变的写锁。
const pendingReleases = new Map();
export function createLibraryCore(packageRoot) {
  const root = resolve(packageRoot),
    directory = join(root, 'Windows', 'media-library'),
    manifest = join(directory, 'library.json'),
    lock = join(directory, 'state.lock');
  const rootIdentity = process.platform === 'win32' ? root.toLowerCase() : root;
  const trash = join(
    dirname(root),
    '待删除',
    '素材库',
    createHash('sha256').update(rootIdentity).digest('hex').slice(0, 12)
  );
  let manifestCache = null;
  const activeUploads = new Map(),
    activeScenePreparations = new Map();
  function rejectLink(info) {
    if (info.isSymbolicLink() || (!info.isDirectory() && info.nlink !== 1)) fail('素材路径包含链接，已停止操作。');
  }
  async function within(path, boundary) {
    path = resolve(path);
    if (path !== boundary && !path.startsWith(boundary + '\\') && !path.startsWith(boundary + '/'))
      fail('素材路径超出允许目录。');
    let cursor = parse(path).root;
    for (const part of path.slice(cursor.length).split(/[\\/]/).filter(Boolean)) {
      cursor = join(cursor, part);
      try {
        rejectLink(await lstat(cursor));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return path;
  }
  async function safe(path) {
    return within(path, root);
  }
  async function safeTrash(path) {
    return within(path, trash);
  }
  async function ensureTrash() {
    // Only this package's external quarantine subtree is writable; its parent
    // and every existing ancestor are checked for links before creating it.
    await safeTrash(trash);
    if (await mkdir(trash, { recursive: true })) await safeTrash(trash);
  }
  async function ensure(path) {
    await safe(path);
    await mkdir(path, { recursive: true });
    await safe(path);
  }
  async function readJson(path) {
    await safe(path);
    return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  }
  async function quarantine(path, label = 'residual', { trashReady = false } = {}) {
    async function inspect(p, optional = false) {
      // 子项只来自刚核对过的父目录。逐项 lstat，遇到链接即停，不重复遍历整条路径。
      if (optional || !trashReady) await safe(p);
      let info;
      try {
        info = await lstat(p);
      } catch (error) {
        if (optional && error.code === 'ENOENT') return false;
        throw error;
      }
      rejectLink(info);
      if (info.isDirectory()) for (const entry of await readdir(p)) await inspect(join(p, entry));
      return true;
    }
    const target = join(trash, `${Date.now()}-${label}-${randomUUID()}`);
    if (trashReady) {
      const [exists] = await Promise.all([inspect(path, true), safeTrash(target)]);
      if (!exists) return;
    } else {
      if (!(await inspect(path, true))) return;
      await ensureTrash();
      await safeTrash(target);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(path, target);
        break;
      } catch (error) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= (trashReady ? 1 : 60)) throw error;
        await sleep(30 + (attempt % 7) * 5);
      }
    }
    return target;
  }
  async function atomic(path, value) {
    await safe(path);
    const pending = join(dirname(path), `${randomUUID()}.pending`);
    await safe(pending);
    try {
      await writeFile(pending, JSON.stringify(value), { encoding: 'utf8', flag: 'wx' });
      // Windows 上读者可能短暂占用旧清单，重试同一次原子替换，始终保留原文件。
      await renameSettled(pending, path, 4);
      if (path === manifest) manifestCache = null;
    } catch (error) {
      await quarantine(pending, 'failed-state-write');
      throw error;
    }
  }
  function defaults() {
    return {
      version: 1,
      revision: 0,
      mode: 'fixed',
      fixedId: null,
      order: 'random',
      rotationType: 'mixed',
      items: [],
      remaining: [],
      lastId: null,
      lease: null,
      cycle: 0,
      shuffleSeed: randomUUID(),
      ...appDefaults.background,
      scenePlayback: { ...DEFAULT_SCENE_PLAYBACK }
    };
  }
  function fileVersion(info) {
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
  }
  function validateManifest(s) {
    if (
      !s ||
      s.version !== 1 ||
      !Number.isSafeInteger(s.revision) ||
      s.revision < 0 ||
      !['fixed', 'rotation'].includes(s.mode) ||
      !['random', 'ordered'].includes(s.order) ||
      !Array.isArray(s.items) ||
      !Array.isArray(s.remaining) ||
      s.items.some(
        i =>
          !i ||
          !ID.test(i.id) ||
          !MIME.has(i.mime) ||
          (i.sceneRevision !== undefined && (!Number.isSafeInteger(i.sceneRevision) || i.sceneRevision < 0)) ||
          (i.propertyFile !== undefined && (typeof i.propertyFile !== 'string' || !ID.test(i.propertyFile)))
      ) ||
      new Set(s.items.map(i => i.id)).size !== s.items.length ||
      s.remaining.some(id => !ID.test(id)) ||
      (s.fixedId !== null && (!ID.test(s.fixedId) || !s.items.some(i => i.id === s.fixedId)))
    )
      fail('素材库清单无效，请恢复备份。', 500, 'INVALID_MANIFEST');
    if (s.rotationType === undefined) s.rotationType = 'mixed';
    if (!['image', 'video', 'scene', 'mixed'].includes(s.rotationType))
      fail('素材库轮换类型无效，请恢复备份。', 500, 'INVALID_MANIFEST');
    if (!Number.isFinite(s.introSpeed) || s.introSpeed < 1 || s.introSpeed > 2) s.introSpeed = 1;
    s.scenePlayback = validateScenePlayback(s.scenePlayback ?? DEFAULT_SCENE_PLAYBACK);
    return s;
  }
  async function read() {
    // Check identity on every access; an external editor/launcher can replace the
    // manifest without a new revision. Cache only parsing, never authoritative state.
    for (let attempt = 0; attempt < 3; attempt++) {
      await safe(manifest);
      let before;
      try {
        before = await stat(manifest, { bigint: true });
      } catch (error) {
        if (error.code === 'ENOENT') {
          manifestCache = null;
          return null;
        }
        throw error;
      }
      const identity = fileVersion(before);
      if (manifestCache?.identity === identity) return structuredClone(manifestCache.value);
      let source;
      try {
        source = await readFile(manifest, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      await safe(manifest);
      let after;
      try {
        after = await stat(manifest, { bigint: true });
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (fileVersion(after) !== identity) continue;
      let value;
      try {
        value = JSON.parse(source.replace(/^\uFEFF/, ''));
      } catch {
        fail('素材库清单无效，请恢复备份。', 500, 'INVALID_MANIFEST');
      }
      manifestCache = { identity, value: validateManifest(value) };
      return structuredClone(value);
    }
    fail('素材库正在更新，请稍后重试。', 409, 'LIBRARY_BUSY');
  }
  // Windows 的同名管道只有第一个监听者能创建。进程退出时系统释放句柄。
  // 不传输数据，仅用于串行化目录锁的检查、接管和释放。
  const mutexName =
    '\\\\.\\pipe\\ZL-Prelude-Windows-library-' + createHash('sha256').update(rootIdentity).digest('hex');
  function busy() {
    fail('素材库正忙，请稍后重试。', 409, 'LIBRARY_BUSY');
  }
  async function reserve(start) {
    if (process.platform !== 'win32') return null;
    while (true) {
      const server = createServer(socket => socket.destroy());
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(mutexName, resolve);
        });
        return server;
      } catch (error) {
        if (error.code !== 'EADDRINUSE') throw error;
        if (Date.now() - start >= 5000) busy();
        await sleep(35);
      }
    }
  }
  // 使用在发布前记录的文件编号、大小和纳秒时间戳核对归属。目录时间不参与判断。
  async function lockIdentity(path) {
    const info = await lstat(path, { bigint: true });
    return info.isFile() && info.nlink === 1n ? fileVersion(info) : null;
  }
  async function publishLock(token) {
    await safe(lock);
    await collectRetired();
    const existing = await lstat(lock).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing) return false;
    // 先完整写入归属信息，再发布目录，崩溃不会留下无法识别的空锁。
    const staged = join(directory, 'lock-' + token);
    // 与 lock 同一父目录，非递归 mkdir 只接受尚不存在的名称。
    try {
      await mkdir(staged);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await ensure(directory);
      await mkdir(staged);
    }
    try {
      await writeFile(join(staged, 'owner.json'), JSON.stringify({ pid: process.pid, time: Date.now(), token }), {
        flag: 'wx'
      });
      const identity = await lockIdentity(join(staged, 'owner.json'));
      if (!identity) busy();
      await renameSettled(staged, lock, 3);
      return identity;
    } catch (error) {
      await quarantine(staged, 'unpublished-lock');
      if (
        ['EEXIST', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(error.code) &&
        (await lstat(lock).catch(() => null))?.isDirectory()
      )
        return false;
      throw error;
    }
  }
  // 先退出争用，再归集。失败时保留唯一的退役目录，下次写入或重启后可重试。
  let retryRetired = true;
  async function collectRetired() {
    if (!retryRetired) return;
    retryRetired = false;
    const names = await readdir(directory).catch(error => {
      if (error.code !== 'ENOENT') retryRetired = true;
      return [];
    });
    for (const name of names) {
      const token = name.slice(8, -5);
      if (!ID.test(token) || name !== 'retired-' + token + '.lock') continue;
      const path = join(directory, name);
      try {
        const owner = await readJson(join(path, 'owner.json'));
        if (owner.token === token) await quarantine(path, 'state-lock', { trashReady: true });
      } catch {
        retryRetired = true;
      }
    }
  }
  async function retireLock(release) {
    const { identity, token } = release;
    const ownerPath = join(lock, 'owner.json');
    await safe(lock);
    const current = await lockIdentity(ownerPath).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (current !== identity) return;
    const retired = join(directory, 'retired-' + token + '.lock');
    // 退役名与已检查的 lock 同级，禁止替换任何已存在的目标。
    try {
      await lstat(retired);
      busy();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await renameSettled(lock, retired, 3);
    // 长耗时或失败的归集不能改变已完成的业务结果。
    try {
      await quarantine(retired, 'state-lock', { trashReady: true });
    } catch {
      retryRetired = true;
    }
  }
  async function lockedDisk(fn) {
    const start = Date.now(),
      token = randomUUID(),
      ownerPath = join(lock, 'owner.json');
    const mutex = await reserve(start);
    try {
      try {
        await ensureTrash();
      } catch {
        fail('无法访问素材库的“待删除”目录，未执行写入。请检查目录后重试。', 503, 'LIBRARY_TRASH_UNAVAILABLE');
      }
      const pending = pendingReleases.get(rootIdentity);
      if (pending) {
        try {
          await retireLock(pending);
          pendingReleases.delete(rootIdentity);
        } catch {
          busy();
        }
      }
      let identity;
      while (!(identity = await publishLock(token))) {
        if (Date.now() - start >= 5000) busy();
        const owner = await readJson(ownerPath).catch(() => null);
        if (Number.isSafeInteger(owner?.pid) && owner.pid > 0 && !running(owner.pid)) {
          const current = await readJson(ownerPath).catch(() => null);
          if (current && current.pid === owner.pid && current.token === owner.token && current.time === owner.time) {
            await quarantine(lock, 'expired-lock');
            continue;
          }
        }
        await sleep(35);
      }
      try {
        return await fn();
      } finally {
        const release = { identity, token };
        try {
          await retireLock(release);
        } catch {
          pendingReleases.set(rootIdentity, release);
        }
      }
    } finally {
      mutex?.close();
    }
  }
  function locked(fn) {
    const key = rootIdentity,
      previous = processQueues.get(key) || Promise.resolve();
    const task = previous.catch(() => {}).then(() => lockedDisk(fn)),
      settled = task.catch(() => {});
    processQueues.set(key, settled);
    settled.then(() => {
      if (processQueues.get(key) === settled) processQueues.delete(key);
    });
    return task;
  }
  function fileIdentity(info) {
    return { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, dev: info.dev };
  }
  function sameIdentity(left, right) {
    return !!left && Object.entries(right).every(([key, value]) => left[key] === value);
  }
  return {
    root,
    directory,
    manifest,
    lock,
    rootIdentity,
    trash,
    activeUploads,
    activeScenePreparations,
    within,
    safe,
    safeTrash,
    ensureTrash,
    ensure,
    readJson,
    quarantine,
    atomic,
    defaults,
    manifestIdentity: fileVersion,
    validateManifest,
    read,
    lockedDisk,
    locked,
    fileIdentity,
    sameIdentity
  };
}
