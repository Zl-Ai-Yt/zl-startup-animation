import defaults from '../shared/defaults.js';
// Offline, bounded TEX/LZ4/PNG decoding. Package contents are data, never code.
import { deflate, inflate } from 'node:zlib';
import { promisify } from 'node:util';
const compress = promisify(deflate),
  expand = promisify(inflate);
export const SCENE_LIMITS = Object.freeze({
  // A scene package as a whole (the largest seen on the workshop are several hundred MB).
  packageBytes: defaults.mediaBytes,
  entries: 2048,
  assetPixels: 16777216,
  totalPixels: 67108864,
  decodedBytes: 256 * 1024 * 1024,
  jsonBytes: 2 * 1024 * 1024
});
export function sceneError(code, message) {
  return Object.assign(new Error(message), { code, status: 400, expose: true });
}
export function requireScene(ok, code, message) {
  if (!ok) throw sceneError(code, message);
}
export function checkAbort(signal) {
  if (signal?.aborted) throw sceneError('IMPORT_CANCELLED', '场景导入已取消。');
}
const tick = () => new Promise(resolve => setImmediate(resolve));
export function dimensions(width, height) {
  requireScene(
    Number.isInteger(width) &&
      Number.isInteger(height) &&
      width > 0 &&
      height > 0 &&
      width <= 8192 &&
      height <= 8192 &&
      width * height <= SCENE_LIMITS.assetPixels,
    'SCENE_LIMIT_EXCEEDED',
    '纹理尺寸无效或超过 1600 万像素上限。'
  );
}
// 每次 decode 都结束当前字符串，不在名称间保留解码状态。
const utf8 = new TextDecoder('utf-8', { fatal: true });
export class Reader {
  constructor(buffer) {
    this.buffer = buffer;
    this.position = 0;
  }
  read(size) {
    requireScene(
      Number.isSafeInteger(size) && size >= 0 && this.position + size <= this.buffer.length,
      'PKG_CORRUPT',
      '包内数据长度越界或内容被截断。'
    );
    const value = this.buffer.subarray(this.position, this.position + size);
    this.position += size;
    return value;
  }
  u32() {
    return this.read(4).readUInt32LE(0);
  }
  i32() {
    return this.read(4).readInt32LE(0);
  }
  string() {
    const n = this.u32();
    requireScene(n <= 16384, 'PKG_CORRUPT', '包内名称过长。');
    return utf8.decode(this.read(n));
  }
  magic() {
    const start = this.position;
    for (let i = 0; i < 17; i++)
      if (this.read(1)[0] === 0) return this.buffer.toString('ascii', start, this.position - 1);
    throw sceneError('TEX_DECODE_FAILED', '纹理格式标识无效。');
  }
}
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let j = 0; j < 8; j++) i = i & 1 ? 0xedb88320 ^ (i >>> 1) : i >>> 1;
  return i >>> 0;
});
export function crc32(data) {
  let crc = 0xffffffff;
  for (const value of data) crc = crcTable[(crc ^ value) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const name = Buffer.from(type),
    out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  name.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}
export async function encodePng(width, height, rgba, { signal = undefined } = {}) {
  dimensions(width, height);
  requireScene(rgba.length === width * height * 4, 'TEX_DECODE_FAILED', 'RGBA 数据长度不匹配。');
  checkAbort(signal);
  // Sub filtering compresses photographic RGBA without changing any channel.
  const stride = width * 4,
    rows = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    if (y % 128 === 0) {
      checkAbort(signal);
      await tick();
    }
    const line = y * (stride + 1);
    rows[line] = 1;
    for (let x = 0; x < stride; x++)
      rows[line + 1 + x] = (rgba[y * stride + x] - (x >= 4 ? rgba[y * stride + x - 4] : 0)) & 255;
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  head[9] = 6;
  const packed = await compress(rows, { level: 6 });
  checkAbort(signal);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', head),
    chunk('IDAT', packed),
    chunk('IEND', Buffer.alloc(0))
  ]);
}
export async function decodePng(buffer, { signal = undefined } = {}) {
  requireScene(
    buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
    'TEX_DECODE_FAILED',
    '场景纹理必须是有效 PNG。'
  );
  let position = 8,
    width,
    height,
    channels,
    ended = false,
    headers = 0;
  const parts = [];
  while (position < buffer.length) {
    requireScene(position + 12 <= buffer.length, 'TEX_DECODE_FAILED', 'PNG 数据被截断。');
    const n = buffer.readUInt32BE(position),
      type = buffer.toString('ascii', position + 4, position + 8);
    requireScene(
      n <= SCENE_LIMITS.decodedBytes && position + n + 12 <= buffer.length,
      'TEX_DECODE_FAILED',
      'PNG 数据块越界。'
    );
    const data = buffer.subarray(position + 8, position + 8 + n);
    requireScene(
      crc32(buffer.subarray(position + 4, position + 8 + n)) === buffer.readUInt32BE(position + 8 + n),
      'TEX_DECODE_FAILED',
      'PNG 校验码不匹配。'
    );
    if (type === 'IHDR') {
      requireScene(++headers === 1 && position === 8 && n === 13, 'TEX_DECODE_FAILED', 'PNG 头无效。');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      dimensions(width, height);
      channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[data[9]];
      requireScene(
        data[8] === 8 && channels && data[10] === 0 && data[11] === 0 && data[12] === 0,
        'TEX_DECODE_FAILED',
        '首版仅支持非交错的 8 位灰度、RGB 或 RGBA PNG。'
      );
    } else if (type === 'IDAT') {
      requireScene(headers === 1, 'TEX_DECODE_FAILED', 'PNG 头缺失。');
      parts.push(data);
    } else if (type === 'IEND') {
      requireScene(n === 0 && position + n + 12 === buffer.length, 'TEX_DECODE_FAILED', 'PNG 结束标识无效。');
      ended = true;
    } else if (type === 'acTL' || type === 'fcTL')
      throw sceneError('SCENE_FEATURE_UNSUPPORTED', '首版场景纹理不支持逐帧动画。');
    else if (type[0] === type[0].toUpperCase()) throw sceneError('TEX_DECODE_FAILED', 'PNG 含未知必需数据块：' + type);
    position += n + 12;
  }
  requireScene(ended && headers === 1 && parts.length, 'TEX_DECODE_FAILED', 'PNG 缺少必要数据。');
  const stride = width * channels,
    expected = (stride + 1) * height;
  checkAbort(signal);
  let packed;
  try {
    packed = await expand(Buffer.concat(parts), { maxOutputLength: expected });
  } catch {
    throw sceneError('TEX_DECODE_FAILED', 'PNG 压缩数据损坏或超过尺寸上限。');
  }
  requireScene(packed.length === expected, 'TEX_DECODE_FAILED', 'PNG 解压尺寸不匹配。');
  const raw = Buffer.alloc(stride * height),
    rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    if (y % 128 === 0) {
      checkAbort(signal);
      await tick();
    }
    const filter = packed[y * (stride + 1)];
    requireScene(filter <= 4, 'TEX_DECODE_FAILED', 'PNG 滤镜类型无效。');
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? raw[y * stride + x - channels] : 0,
        up = y ? raw[(y - 1) * stride + x] : 0,
        corner = y && x >= channels ? raw[(y - 1) * stride + x - channels] : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = (left + up) >>> 1;
      else if (filter === 4) {
        const p = left + up - corner,
          a = Math.abs(p - left),
          b = Math.abs(p - up),
          c = Math.abs(p - corner);
        predictor = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      raw[y * stride + x] = (packed[y * (stride + 1) + 1 + x] + predictor) & 255;
    }
  }
  for (let i = 0, j = 0; i < width * height; i++, j += channels) {
    const p = i * 4;
    rgba[p] = raw[j];
    rgba[p + 1] = channels < 3 ? raw[j] : raw[j + 1];
    rgba[p + 2] = channels < 3 ? raw[j] : raw[j + 2];
    rgba[p + 3] = channels === 2 ? raw[j + 1] : channels === 4 ? raw[j + 3] : 255;
  }
  checkAbort(signal);
  return { width, height, rgba };
}
export async function lz4Block(data, expected, { signal = undefined } = {}) {
  requireScene(
    Number.isSafeInteger(expected) && expected > 0 && expected <= SCENE_LIMITS.decodedBytes,
    'TEX_DECODE_FAILED',
    'LZ4 解压长度无效。'
  );
  let p = 0,
    q = 0,
    budget = 0;
  const output = Buffer.alloc(expected);
  function length(n) {
    if (n === 15) {
      let next;
      do {
        requireScene(p < data.length, 'TEX_DECODE_FAILED', 'LZ4 长度被截断。');
        next = data[p++];
        n += next;
      } while (next === 255);
    }
    return n;
  }
  while (p < data.length) {
    if (q - budget > 1048576) {
      budget = q;
      checkAbort(signal);
      await tick();
    }
    const token = data[p++],
      n = length(token >>> 4);
    requireScene(p + n <= data.length && q + n <= expected, 'TEX_DECODE_FAILED', 'LZ4 字面量长度越界。');
    data.copy(output, q, p, p + n);
    p += n;
    q += n;
    if (p === data.length) break;
    requireScene(p + 2 <= data.length, 'TEX_DECODE_FAILED', 'LZ4 偏移被截断。');
    const offset = data[p] | (data[p + 1] << 8);
    p += 2;
    requireScene(offset > 0 && offset <= q, 'TEX_DECODE_FAILED', 'LZ4 偏移无效。');
    const count = length(token & 15) + 4;
    requireScene(q + count <= expected, 'TEX_DECODE_FAILED', 'LZ4 解压数据越界。');
    for (let i = 0; i < count; i++) output[q + i] = output[q + i - offset];
    q += count;
  }
  requireScene(q === expected, 'TEX_DECODE_FAILED', 'LZ4 解压长度不匹配。');
  checkAbort(signal);
  return output;
}
export async function decodeTex(buffer, { signal = undefined } = {}) {
  const r = new Reader(buffer);
  requireScene(
    r.magic() === 'TEXV0005' && r.magic() === 'TEXI0001',
    'TEX_DECODE_FAILED',
    '首版支持 TEXV0005 / TEXI0001 纹理。'
  );
  const format = r.i32(),
    flags = r.i32(),
    tw = r.i32(),
    th = r.i32(),
    width = r.i32(),
    height = r.i32();
  dimensions(tw, th);
  dimensions(width, height);
  r.u32();
  const block = r.magic();
  requireScene(
    ['TEXB0001', 'TEXB0002', 'TEXB0003', 'TEXB0004'].includes(block),
    'SCENE_FEATURE_UNSUPPORTED',
    '暂不支持此 TEX 容器或视频纹理：' + block
  );
  const version = Number(block.slice(-4)),
    count = r.u32(),
    imageFormat = version >= 3 ? r.i32() : -1,
    video = version === 4 ? r.u32() : 0;
  // TEXB0004 adds an isVideo word; non-video images retain V3 mip records (RePKG TexImageContainerReader).
  requireScene(video === 0 || video === 1, 'TEX_DECODE_FAILED', 'TEXB0004 视频标志无效。');
  requireScene(
    !video,
    'SCENE_FEATURE_UNSUPPORTED',
    'TEXB0004 含视频纹理，当前互动场景渲染器尚未支持；可将原视频导入视频轮换。'
  );
  requireScene(
    count === 1 && !(flags & 4) && !(flags & 32),
    'SCENE_FEATURE_UNSUPPORTED',
    '首版场景不支持视频或动画 TEX。'
  );
  requireScene(flags === 0 || flags === 2, 'SCENE_FEATURE_UNSUPPORTED', '此 TEX 的采样/包装标志尚未支持：' + flags);
  const levels = r.u32();
  requireScene(levels > 0 && levels <= 32, 'TEX_DECODE_FAILED', 'TEX mip 层数无效。');
  let first;
  for (let level = 0; level < levels; level++) {
    const w = r.i32(),
      h = r.i32();
    dimensions(w, h);
    const compression = version >= 2 ? r.i32() : 0,
      decoded = version >= 2 ? r.u32() : 0;
    requireScene(compression === 0 || compression === 1, 'TEX_DECODE_FAILED', 'TEX 压缩类型无效。');
    const data = r.read(r.u32());
    if (!level) first = { w, h, compression, decoded, data };
  }
  requireScene(r.position === buffer.length, 'SCENE_FEATURE_UNSUPPORTED', 'TEX 包含未支持的附加数据。');
  checkAbort(signal);
  const data = first.compression ? await lz4Block(first.data, first.decoded, { signal }) : first.data;
  let image;
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    image = await decodePng(data, { signal });
  } else {
    requireScene(
      imageFormat < 0,
      'SCENE_FEATURE_UNSUPPORTED',
      '此 TEX 的嵌入图片编码尚未支持：' + (imageFormat === 2 ? 'JPEG' : imageFormat)
    );
    requireScene(
      [0, 8, 9].includes(format),
      'SCENE_FEATURE_UNSUPPORTED',
      '首版支持 RGBA8、RG88、R8 TEX，当前格式：' + format
    );
    const channels = format === 0 ? 4 : format === 8 ? 2 : 1;
    requireScene(data.length === first.w * first.h * channels, 'TEX_DECODE_FAILED', 'TEX 像素数据长度不匹配。');
    const rgba = Buffer.alloc(first.w * first.h * 4);
    for (let i = 0; i < first.w * first.h; i++) {
      if (i % 1048576 === 0) {
        checkAbort(signal);
        await tick();
      }
      const p = i * 4,
        j = i * channels;
      rgba[p] = data[j];
      rgba[p + 1] = format === 9 ? data[j] : data[j + 1];
      rgba[p + 2] = format === 9 ? data[j] : format === 8 ? 0 : data[j + 2];
      rgba[p + 3] = format === 0 ? data[j + 3] : 255;
    }
    image = { width: first.w, height: first.h, rgba };
  }
  requireScene(
    image.width === width && image.height === height && first.w === width && first.h === height,
    'SCENE_FEATURE_UNSUPPORTED',
    '首版不支持需要图集裁切的 TEX。'
  );
  return { ...image, wrap: flags & 2 ? 'clamp' : 'repeat', filter: 'linear', format };
}
