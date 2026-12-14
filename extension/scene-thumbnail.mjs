// Small, static library previews come from the complete main image texture.
// They never start a scene, alter the opening poster, or replace source pixels.
import { readFile, writeFile, stat, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { decodePng, encodePng, sceneError } from './scene-assets.mjs';

const MAX_BYTES = 512 * 1024,
  edges = [640, 480, 320],
  pending = new Map(),
  waiting = [];
let active = 0;
function size(width, height, edge) {
  const ratio = Math.min(1, edge / width, edge / height);
  return { width: Math.max(1, Math.round(width * ratio)), height: Math.max(1, Math.round(height * ratio)) };
}
async function limited(work) {
  if (active >= 2) await new Promise(resolve => waiting.push(resolve));
  else active++;
  try {
    return await work();
  } finally {
    if (waiting.length) waiting.shift()();
    else active--;
  }
}
function resize(source, width, height) {
  if (width === source.width && height === source.height) return source.rgba;
  const result = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sy = Math.max(0, Math.min(source.height - 1, ((y + 0.5) * source.height) / height - 0.5)),
      y0 = Math.floor(sy),
      y1 = Math.min(source.height - 1, y0 + 1),
      fy = sy - y0;
    for (let x = 0; x < width; x++) {
      const sx = Math.max(0, Math.min(source.width - 1, ((x + 0.5) * source.width) / width - 0.5)),
        x0 = Math.floor(sx),
        x1 = Math.min(source.width - 1, x0 + 1),
        fx = sx - x0;
      const positions = [
          (y0 * source.width + x0) * 4,
          (y0 * source.width + x1) * 4,
          (y1 * source.width + x0) * 4,
          (y1 * source.width + x1) * 4
        ],
        weights = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
      let alpha = 0,
        r = 0,
        g = 0,
        b = 0;
      for (let i = 0; i < 4; i++) {
        const offset = positions[i],
          weight = weights[i] * source.rgba[offset + 3];
        alpha += weight;
        r += source.rgba[offset] * weight;
        g += source.rgba[offset + 1] * weight;
        b += source.rgba[offset + 2] * weight;
      }
      const output = (y * width + x) * 4;
      result[output] = alpha ? Math.round(r / alpha) : 0;
      result[output + 1] = alpha ? Math.round(g / alpha) : 0;
      result[output + 2] = alpha ? Math.round(b / alpha) : 0;
      result[output + 3] = Math.round(alpha);
    }
  }
  return result;
}

export async function getSceneCover({ base, asset, sourcePath, safe, quarantine }) {
  if (!/^[a-f0-9]{64}$/.test(asset?.sha256 || '') || asset.mime !== 'image/png')
    throw sceneError('SCENE_ASSET_MISSING', '场景主图无效，无法生成完整封面。');
  const path = join(base, 'c1-' + asset.sha256.slice(0, 32) + '.png'),
    key = process.platform === 'win32' ? path.toLowerCase() : path;
  if (pending.has(key)) return pending.get(key);
  const work = limited(async () => {
    async function existing() {
      await safe(path);
      let info;
      try {
        info = await stat(path);
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
      if (!info.isFile()) throw sceneError('SCENE_ASSET_MISSING', '场景封面缓存路径被其它内容占用。');
      try {
        if (info.size < 24 || info.size > MAX_BYTES) throw new Error('Invalid cover length');
        const data = await readFile(path);
        if (
          data.length !== info.size ||
          !edges.some(edge => {
            const target = size(asset.width, asset.height, edge);
            return data.readUInt32BE(16) === target.width && data.readUInt32BE(20) === target.height;
          })
        )
          throw new Error('Invalid cover size');
        await decodePng(data);
        return { path, mime: 'image/png', size: info.size };
      } catch (error) {
        if (['EACCES', 'EPERM', 'EBUSY'].includes(error.code)) throw error;
        await quarantine(path, 'invalid-scene-cover');
        return null;
      }
    }
    const cached = await existing();
    if (cached) return cached;
    await safe(sourcePath);
    const bytes = await readFile(sourcePath);
    if (bytes.length !== asset.bytes || createHash('sha256').update(bytes).digest('hex') !== asset.sha256)
      throw sceneError('SCENE_ASSET_MISSING', '场景主图已变化，请重新导入。');
    const image = await decodePng(bytes);
    if (image.width !== asset.width || image.height !== asset.height)
      throw sceneError('SCENE_ASSET_MISSING', '场景主图尺寸与清单不符。');
    let cover;
    for (const edge of edges) {
      const target = size(image.width, image.height, edge);
      cover = await encodePng(target.width, target.height, resize(image, target.width, target.height));
      if (cover.length <= MAX_BYTES) break;
    }
    if (cover.length > MAX_BYTES) throw sceneError('SCENE_LIMIT_EXCEEDED', '场景封面超过缩略图大小限制。');
    const temporary = join(base, randomUUID() + '.pending');
    await safe(temporary);
    await safe(path);
    try {
      await writeFile(temporary, cover, { flag: 'wx' });
      try {
        await rename(temporary, path);
      } catch (error) {
        // A second settings process may have published the identical cache.
        if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        const published = await existing();
        if (!published) throw error;
        await quarantine(temporary, 'duplicate-scene-cover');
        return published;
      }
    } catch (error) {
      await quarantine(temporary, 'failed-scene-cover');
      throw error;
    }
    return { path, mime: 'image/png', size: cover.length };
  });
  pending.set(key, work);
  try {
    return await work;
  } finally {
    if (pending.get(key) === work) pending.delete(key);
  }
}
