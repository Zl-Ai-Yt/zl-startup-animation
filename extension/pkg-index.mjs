// PKG 目录仅解析一次。路径去重和区间校验同时用于导入、复检与原版播放。
import { open } from 'node:fs/promises';
import { SCENE_LIMITS, Reader, sceneError, requireScene } from './scene-assets.mjs';
// Every container version met so far (PKGV0001 to PKGV0024 on real workshop items) has the
// same directory: a length-prefixed version string, an entry count, then name, offset and
// size per entry, with offsets relative to the end of the directory. The version is not a
// whitelist; what makes a package readable is that this directory is consistent.
const PKG_VERSION = /^PKGV\d{4}$/;
export function safeScenePath(value) {
  requireScene(
    typeof value === 'string' &&
      value.length > 0 &&
      value.length <= 240 &&
      !/[\\\x00-\x1f<>:"|?*%]/.test(value) &&
      !value.startsWith('/'),
    'PKG_CORRUPT',
    '包内资源路径无效。'
  );
  const parts = value.split('/');
  requireScene(
    parts.every(
      p => p && p !== '.' && p !== '..' && !/[ .]$/.test(p) && !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(p)
    ),
    'PKG_CORRUPT',
    '包内资源路径含越界或保留名称。'
  );
  return value;
}
// The name of a package entry as the scene refers to it: forward slashes, no leading
// './'. Names that could not be stored or addressed safely (see safeScenePath) give null.
function packagePath(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  try {
    // 原引擎的工程入口固定为小写。其他路径必须保留作者原有拼写。
    return safeScenePath(name.toLowerCase() === 'scene.json' ? 'scene.json' : name);
  } catch {
    return null;
  }
}
export function uniquePath(name, names) {
  safeScenePath(name);
  const key = name.toLowerCase();
  requireScene(!names.has(key), 'PKG_CORRUPT', '包内存在重名或大小写冲突路径：' + name);
  names.add(key);
}
export function readPkg(buffer) {
  const files = readPkgIndex(buffer);
  for (const [name, { offset, length }] of files) files.set(name, buffer.subarray(offset, offset + length));
  return files;
}
// The disk reader uses this same validator on an expanding prefix. Offsets are
// absolute so unchanged texture and video ranges can be copied in small blocks.
/**
 * @param {Buffer} buffer
 * @param {number} [total] 文件完整长度，前缀读取时用于检查数据区边界。
 * @param {number} [limit] 当前读取场景允许的条目数。
 */
export function readPkgIndex(buffer, total = buffer.length, limit = SCENE_LIMITS.entries) {
  requireScene(total <= SCENE_LIMITS.packageBytes, 'SCENE_LIMIT_EXCEEDED', '场景包超过 1 GB。');
  const r = new Reader(buffer);
  let version;
  try {
    version = r.string();
  } catch {
    throw sceneError('PKG_FORMAT_UNSUPPORTED', '这不是支持的 Wallpaper Engine PKG 包。');
  }
  requireScene(
    PKG_VERSION.test(version),
    'PKG_FORMAT_UNSUPPORTED',
    '这不是 Wallpaper Engine 的 PKG 包（包头：' + String(version).slice(0, 32) + '）。'
  );
  const count = r.u32();
  requireScene(count > 0 && count <= limit, 'SCENE_LIMIT_EXCEEDED', 'PKG 文件数量无效或过多。');
  let renamedEntry = false;
  const names = new Set(),
    entries = [];
  for (let i = 0; i < count; i++) {
    if (buffer.length < total) {
      const length = r.position + 4 <= buffer.length ? buffer.readUInt32LE(r.position) : null;
      requireScene(length === null || length <= 16384, 'PKG_CORRUPT', '包内名称过长。');
      if (length === null || r.position + 12 + length > buffer.length)
        throw sceneError('PKG_MORE', '需要继续读取场景索引。');
    }
    const raw = r.string(),
      offset = r.u32(),
      size = r.u32(),
      name = packagePath(raw);
    // An entry whose name cannot be used (see packagePath) or repeats an earlier one in
    // another letter case is left out; the rest of the package stays usable. Its data
    // range is still checked below.
    if (name === null || names.has(name.toLowerCase())) entries.push({ name: null, offset, size });
    else {
      if (name === 'scene.json' && raw !== 'scene.json') renamedEntry = true;
      names.add(name.toLowerCase());
      entries.push({ name, offset, size });
    }
  }
  const base = r.position,
    ranges = [];
  const files = new Map();
  for (const entry of entries) {
    requireScene(
      base + entry.offset + entry.size <= total,
      'PKG_CORRUPT',
      'PKG 文件越界：' + (entry.name ?? '（未命名）')
    );
    ranges.push([entry.offset, entry.offset + entry.size]);
    if (entry.name !== null) files.set(entry.name, { offset: base + entry.offset, length: entry.size });
  }
  requireScene(files.size > 0, 'PKG_CORRUPT', 'PKG 中没有可用的文件。');
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i++)
    requireScene(ranges[i][0] >= ranges[i - 1][1], 'PKG_CORRUPT', 'PKG 文件数据区发生重叠。');
  if (renamedEntry) Object.defineProperty(files, 'renamedEntry', { value: true });
  return files;
}
export async function readRange(handle, offset, buffer) {
  for (let at = 0; at < buffer.length; ) {
    const { bytesRead } = await handle.read(buffer, at, buffer.length - at, offset + at);
    if (!bytesRead) throw Error('场景数据被截断。');
    at += bytesRead;
  }
  return buffer;
}

// 初次导入遵守场景资源上限。素材库复检按索引读取大型场景包。
/** @param {string} path
 * @param {{signal?:AbortSignal,limit?:number}} [options]
 */
export async function pkgFiles(path, { signal, limit = 100000 } = {}) {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    let files, head;
    for (let bytes = 65536; ; bytes *= 2) {
      signal?.throwIfAborted();
      head = await readRange(handle, 0, Buffer.allocUnsafe(Math.min(bytes, size)));
      try {
        files = readPkgIndex(head, size, limit);
        break;
      } catch (e) {
        if (e.code !== 'PKG_MORE' || bytes >= 64 * 1024 * 1024) throw e;
      }
    }
    const names = new Map();
    for (const name of files.keys()) names.set(name.toLowerCase(), name);
    async function read(key, max = 64 * 1024 * 1024) {
      signal?.throwIfAborted();
      const name = names.get(
        String(key)
          .replaceAll('\\', '/')
          .replace(/^(?:\.\/)+/, '')
          .toLowerCase()
      );
      const entry = files.get(name);
      if (!entry || entry.length > max) return null;
      if (Buffer.isBuffer(entry)) return entry;
      // 场景清单常紧跟索引。复制命中的区间，让索引缓冲可在关闭后独立释放。
      const end = entry.offset + entry.length;
      const data =
        end <= head.length
          ? Buffer.from(head.subarray(entry.offset, end))
          : await readRange(handle, entry.offset, Buffer.allocUnsafe(entry.length));
      files.set(name, data);
      return data;
    }
    return { files, read, close: () => handle.close() };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
