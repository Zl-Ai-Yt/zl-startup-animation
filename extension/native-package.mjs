import defaults from '../shared/defaults.js';
// 原引擎的场景清单、按需读取及原包流式写入。
import { createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { SCENE_LIMITS } from './scene-assets.mjs';
import { pkgFiles, readPkg, readRange } from './pkg-index.mjs';
import { loadInteractionFiles } from './scene-interactions.mjs';
export const nativeProfile = defaults.nativeProfile;
const sha = buffer => createHash('sha256').update(buffer).digest('hex');
export function inspectNativePackage(data) {
  return nativeInfo(readPkg(data));
}
export async function inspectNativeFile(source, interactions = true, signal) {
  const index = await pkgFiles(source, { signal, limit: SCENE_LIMITS.entries });
  try {
    await index.read('scene.json', 32 << 20);
    const info = nativeInfo(index.files);
    if (interactions) await loadInteractionFiles(info.scene, index.read);
    return { ...info, indexed: true };
  } finally {
    await index.close();
  }
}
// 文件替换、原位改写或还原修改时间时，都需要重新核对原始摘要。
export async function packageVersion(path, expectedBytes) {
  const s = await stat(path, { bigint: true });
  const size = Number(s.size);
  if (
    !s.isFile() ||
    s.nlink !== 1n ||
    !size ||
    size > SCENE_LIMITS.packageBytes ||
    (expectedBytes !== undefined && size !== expectedBytes)
  )
    throw new Error('场景原包无效或大小不匹配。');
  return { size, version: [s.dev, s.ino, s.size, s.birthtimeNs, s.mtimeNs, s.ctimeNs].join(':') };
}

// 分块读取原件，内存与包大小无关。解析器只读包索引和入口，绝不加载互动资源。
export async function verifyPackage(path, expectedHash, expectedBytes, version) {
  if (!/^[0-9a-f]{64}$/.test(expectedHash)) throw new Error('场景缺少有效的原始摘要。');
  const before = await packageVersion(path, expectedBytes);
  if (version !== undefined && version !== before.version) throw new Error('校验前场景原包已变化。');
  await inspectNativeFile(path, false);
  const file = await open(path, 'r');
  try {
    const hash = createHash('sha256'),
      block = Buffer.allocUnsafe(Math.min(before.size, 1 << 20));
    for (let offset = 0; offset < before.size; offset += block.length) {
      const part = block.subarray(0, Math.min(block.length, before.size - offset));
      await readRange(file, offset, part);
      hash.update(part);
    }
    if (hash.digest('hex') !== expectedHash) throw new Error('场景原包内容与导入时不一致。');
  } finally {
    await file.close();
  }
  if ((await packageVersion(path, expectedBytes)).version !== before.version)
    throw new Error('校验期间场景原包已变化。');
  return before;
}

function nativeInfo(files) {
  const entry = files.get('scene.json');
  if (!entry || entry.length > 32 * 1024 * 1024) throw Error('场景包缺少有效的 scene.json。');
  const scene = JSON.parse(entry.toString('utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(scene?.objects) || !scene.general) throw Error('该文件不是 Wallpaper Engine 场景。');
  const p = scene.general.orthogonalprojection;
  const canvas =
    p && Number.isInteger(p.width) && Number.isInteger(p.height) && p.width > 0 && p.height > 0
      ? { width: p.width, height: p.height }
      : { width: 1920, height: 1080 };
  return {
    files,
    scene,
    canvas,
    stats: {
      layerCount: scene.objects.length,
      effectCount: scene.objects.reduce((n, o) => n + (Array.isArray(o?.effects) ? o.effects.length : 0), 0),
      particleCount: scene.objects.filter(o => o?.particle).length,
      soundCount: scene.objects.filter(o => Array.isArray(o?.sound) && o.sound.length).length
    }
  };
}
export function validateNativeManifest(m) {
  const a = m?.assets?.[0];
  if (
    m?.format !== 'zl-prelude-windows-scene' ||
    m.version !== 1 ||
    m.rendererProfile !== nativeProfile ||
    !m.canvas ||
    ![m.canvas.width, m.canvas.height].every(n => Number.isInteger(n) && n > 0 && n <= 65536) ||
    m.assets?.length !== 1 ||
    a?.id !== 'cover' ||
    a.path !== 'textures/cover.png' ||
    a.mime !== 'image/png' ||
    ![a.width, a.height, a.bytes].every(n => Number.isSafeInteger(n) && n > 0) ||
    a.bytes > 128 * 1024 * 1024 ||
    !/^[a-f0-9]{64}$/.test(a.sha256) ||
    !/^[a-f0-9]{64}$/.test(m.source?.sha256) ||
    !m.stats ||
    !['layerCount', 'effectCount', 'particleCount'].every(k => Number.isSafeInteger(m.stats[k]) && m.stats[k] >= 0)
  )
    throw Error('原版场景清单无效。');
  return m;
}
export function nativeManifest(info, hash, title, cover) {
  return validateNativeManifest({
    format: 'zl-prelude-windows-scene',
    version: 1,
    rendererProfile: nativeProfile,
    canvas: info.canvas,
    source: { type: 'wallpaper-engine-pkg', title, sha256: hash },
    stats: info.stats,
    posterAssetId: 'cover',
    compatibility: { status: 'supported', renderer: 'Wallpaper Engine', issues: [] },
    assets: [
      {
        id: 'cover',
        role: 'image',
        mime: 'image/png',
        path: 'textures/cover.png',
        width: cover.readUInt32BE(16),
        height: cover.readUInt32BE(20),
        bytes: cover.length,
        sha256: sha(cover)
      }
    ]
  });
}
// Reuse the source data buffers; writing modified scene metadata never re-encodes textures or shaders.
export async function writeNativePackage(path, files, source, signal) {
  const num = n => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  const header = [num(8), Buffer.from('PKGV0022'), num(files.size)];
  let offset = 0;
  for (const [name, data] of files) {
    const key = Buffer.from(name);
    header.push(num(key.length), key, num(offset), num(data.length));
    offset += data.length;
  }
  const f = await open(path, 'wx');
  let input, block;
  try {
    await f.writeFile(Buffer.concat(header));
    for (const data of files.values()) {
      signal?.throwIfAborted();
      if (Buffer.isBuffer(data) || ArrayBuffer.isView(data)) {
        await f.writeFile(Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength));
        continue;
      }
      input ??= await open(source, 'r');
      block ??= Buffer.allocUnsafe(1024 * 1024);
      for (let at = 0; at < data.length; at += block.length) {
        signal?.throwIfAborted();
        const part = block.subarray(0, Math.min(block.length, data.length - at));
        await f.writeFile(await readRange(input, data.offset + at, part));
      }
    }
  } finally {
    await Promise.all([input?.close(), f.close()]);
  }
}
