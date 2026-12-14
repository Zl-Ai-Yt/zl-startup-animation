// 便携场景的 ZIP 读写，仅处理容器格式及数据完整性。
import { SCENE_LIMITS, checkAbort, crc32, requireScene, sceneError } from './scene-assets.mjs';
import { safeScenePath, uniquePath } from './pkg-index.mjs';
import { inflateRaw, deflateRaw } from 'node:zlib';
import { promisify } from 'node:util';
const inflate = promisify(inflateRaw),
  deflate = promisify(deflateRaw);
export async function readSceneZip(buffer, { signal = undefined } = {}) {
  requireScene(buffer.length <= SCENE_LIMITS.packageBytes, 'SCENE_LIMIT_EXCEEDED', '场景包超过 1 GB。');
  let end = -1;
  for (let p = buffer.length - 22; p >= Math.max(0, buffer.length - 65557); p--)
    if (buffer.readUInt32LE(p) === 0x06054b50 && p + 22 + buffer.readUInt16LE(p + 20) === buffer.length) {
      end = p;
      break;
    }
  requireScene(end >= 0, 'PKG_CORRUPT', 'ZIP 目录未找到。');
  const count = buffer.readUInt16LE(end + 10),
    size = buffer.readUInt32LE(end + 12),
    offset = buffer.readUInt32LE(end + 16);
  requireScene(
    buffer.readUInt16LE(end + 4) === 0 &&
      buffer.readUInt16LE(end + 6) === 0 &&
      buffer.readUInt16LE(end + 8) === count &&
      count > 0 &&
      count <= SCENE_LIMITS.entries &&
      offset + size === end,
    'PKG_CORRUPT',
    'ZIP 多卷、ZIP64 或目录损坏。'
  );
  let p = offset,
    total = 0;
  const names = new Set(),
    files = new Map(),
    ranges = [];
  for (let i = 0; i < count; i++) {
    checkAbort(signal);
    requireScene(p + 46 <= end && buffer.readUInt32LE(p) === 0x02014b50, 'PKG_CORRUPT', 'ZIP 目录记录损坏。');
    const flags = buffer.readUInt16LE(p + 8),
      method = buffer.readUInt16LE(p + 10),
      crc = buffer.readUInt32LE(p + 16),
      packed = buffer.readUInt32LE(p + 20),
      length = buffer.readUInt32LE(p + 24),
      n = buffer.readUInt16LE(p + 28),
      extra = buffer.readUInt16LE(p + 30),
      comment = buffer.readUInt16LE(p + 32),
      attributes = buffer.readUInt32LE(p + 38),
      local = buffer.readUInt32LE(p + 42);
    requireScene(
      !(flags & ~0x808) &&
        [0, 8].includes(method) &&
        p + 46 + n + extra + comment <= end &&
        ((attributes >>> 16) & 0xf000) !== 0xa000,
      'PKG_CORRUPT',
      'ZIP 含加密、链接或不支持的压缩。'
    );
    const name = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(p + 46, p + 46 + n));
    uniquePath(name, names);
    requireScene(
      local + 30 <= offset && buffer.readUInt32LE(local) === 0x04034b50,
      'PKG_CORRUPT',
      'ZIP 本地文件头损坏。'
    );
    const ln = buffer.readUInt16LE(local + 26),
      le = buffer.readUInt16LE(local + 28),
      start = local + 30 + ln + le;
    requireScene(
      buffer.readUInt16LE(local + 6) === flags &&
        buffer.readUInt16LE(local + 8) === method &&
        buffer.toString('utf8', local + 30, local + 30 + ln) === name &&
        start + packed <= offset,
      'PKG_CORRUPT',
      'ZIP 文件索引不一致。'
    );
    total += length;
    requireScene(
      length <= SCENE_LIMITS.packageBytes && total <= SCENE_LIMITS.packageBytes,
      'SCENE_LIMIT_EXCEEDED',
      'ZIP 解压总量超过上限。'
    );
    ranges.push([local, start + packed]);
    let data;
    try {
      data =
        method === 0
          ? buffer.subarray(start, start + packed)
          : await inflate(buffer.subarray(start, start + packed), { maxOutputLength: length });
    } catch {
      throw sceneError('PKG_CORRUPT', 'ZIP 压缩内容损坏。');
    }
    requireScene(data.length === length && crc32(data) === crc, 'PKG_CORRUPT', 'ZIP 文件长度或校验码不匹配：' + name);
    files.set(name, data);
    p += 46 + n + extra + comment;
  }
  requireScene(p === end, 'PKG_CORRUPT', 'ZIP 目录长度不匹配。');
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i++)
    requireScene(ranges[i][0] >= ranges[i - 1][1], 'PKG_CORRUPT', 'ZIP 文件范围重叠。');
  checkAbort(signal);
  return files;
}
export async function writeSceneZip(entries, { signal = undefined } = {}) {
  const locals = [],
    central = [];
  let offset = 0,
    total = 0;
  for (const [name, data] of entries) {
    checkAbort(signal);
    safeScenePath(name);
    total += data.length;
    requireScene(total <= SCENE_LIMITS.packageBytes, 'SCENE_LIMIT_EXCEEDED', '场景包超过导出上限。');
    const filename = Buffer.from(name),
      packed = await deflate(data, { level: 6 }),
      method = packed.length < data.length ? 8 : 0,
      body = method ? packed : data,
      crc = crc32(data),
      local = Buffer.alloc(30),
      record = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0x800, 8);
    record.writeUInt16LE(method, 10);
    record.writeUInt32LE(crc, 16);
    record.writeUInt32LE(body.length, 20);
    record.writeUInt32LE(data.length, 24);
    record.writeUInt16LE(filename.length, 28);
    record.writeUInt32LE(offset, 42);
    locals.push(local, filename, body);
    central.push(record, filename);
    offset += local.length + filename.length + body.length;
  }
  const directory = Buffer.concat(central),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.size, 8);
  end.writeUInt16LE(entries.size, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  checkAbort(signal);
  return Buffer.concat([...locals, directory, end]);
}
