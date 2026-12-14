import defaults from '../shared/defaults.js';
// 场景格式入口。PKG、ZIP 读取与原版场景处理保持单向依赖。
import { validateNativeManifest, inspectNativePackage } from './native-package.mjs';
import { detectInteractions } from './scene-interactions.mjs';
import { createHash } from 'node:crypto';
import { checkAbort, requireScene, decodePng } from './scene-assets.mjs';
import { json, validateImageEffectsManifest } from './image-effects-manifest.mjs';
import { readSceneZip } from './scene-zip.mjs';
export { inspectPkgCompatibility } from './compat-report.mjs';
export { readPkg, readPkgIndex, safeScenePath } from './pkg-index.mjs';
export { readSceneZip, writeSceneZip } from './scene-zip.mjs';
import {
  isCompatScene,
  validateCompatSceneManifest,
  normalizeCompatPkg,
  normalizeCompatPortable
} from './scene-compat-package.mjs';
export const SCENE_PKG_MIME = 'application/x-wallpaper-engine-pkg',
  SCENE_PORTABLE_MIME = 'application/x-zl-prelude-windows-scene';
export const isSceneMime = mime => mime === SCENE_PKG_MIME || mime === SCENE_PORTABLE_MIME;
const hash = data => createHash('sha256').update(data).digest('hex');
export function validateSceneManifest(input) {
  if (input?.rendererProfile === defaults.nativeProfile) return validateNativeManifest(input);
  if (isCompatScene(input)) return validateCompatSceneManifest(input);
  return validateImageEffectsManifest(input);
}
export async function normalizePkg(buffer, options = {}) {
  try {
    const { normalizeImageEffectsPkg } = await import('./image-effects-import.mjs');
    return await normalizeImageEffectsPkg(buffer, options);
  } catch (error) {
    // 仅在图片特效转换无法处理场景特性时回退。损坏、超限和取消都保持原错误。
    if (!['SCENE_FEATURE_UNSUPPORTED', 'TEX_DECODE_FAILED', 'SCENE_ASSET_MISSING'].includes(error.code)) throw error;
    return normalizeCompatPkg(buffer, options);
  }
}
export async function normalizePortable(buffer, { signal, onProgress = () => {}, files: supplied } = {}) {
  onProgress({ stage: 'directory', completed: 0, total: 1 });
  const files = supplied || (await readSceneZip(buffer, { signal })),
    input = json(files.get('manifest.json'), 'manifest.json');
  if (input?.rendererProfile === defaults.nativeProfile) {
    const manifest = validateNativeManifest(input),
      pkg = files.get('original.pkg'),
      asset = manifest.assets[0];
    const cover = files.get(asset.path);
    requireScene(
      pkg &&
        cover &&
        cover.length === asset.bytes &&
        hash(pkg) === manifest.source.sha256 &&
        hash(cover) === asset.sha256,
      'SCENE_ASSET_MISSING',
      '原版场景或封面校验失败。'
    );
    const original = inspectNativePackage(pkg);
    requireScene(
      original.canvas.width === manifest.canvas.width && original.canvas.height === manifest.canvas.height,
      'PKG_CORRUPT',
      '便携场景的画布与原始 PKG 不匹配。'
    );
    const allowed = new Set([
      'manifest.json',
      'original.pkg',
      asset.path,
      'source-info.json',
      'project.json',
      'poster.png',
      'poster.jpg',
      'poster.webp'
    ]);
    for (const name of files.keys())
      requireScene(allowed.has(name), 'SCENE_FEATURE_UNSUPPORTED', '原版便携包含意外文件。');
    const image = await decodePng(cover, { signal });
    requireScene(
      image.width === asset.width && image.height === asset.height,
      'TEX_DECODE_FAILED',
      '原版封面尺寸不符。'
    );
    return {
      manifest: { ...manifest, stats: original.stats },
      interactions: detectInteractions(original),
      blobs: new Map([
        ['native.pkg', pkg],
        [asset.path, cover]
      ]),
      poster: cover
    };
  }
  if (isCompatScene(input)) return normalizeCompatPortable(buffer, { signal, onProgress, files });
  const manifest = validateSceneManifest(input),
    blobs = new Map();
  const allowed = new Set([
    'manifest.json',
    'source-info.json',
    'poster.png',
    'poster.jpg',
    'poster.webp',
    ...manifest.assets.map(a => a.path)
  ]);
  for (const name of files.keys())
    requireScene(allowed.has(name), 'SCENE_FEATURE_UNSUPPORTED', '便携包含不支持文件：' + name);
  for (const [i, asset] of manifest.assets.entries()) {
    checkAbort(signal);
    const data = files.get(asset.path);
    requireScene(
      data && data.length === asset.bytes && hash(data) === asset.sha256,
      'SCENE_ASSET_MISSING',
      '场景纹理缺失或哈希不匹配：' + asset.id
    );
    const decoded = await decodePng(data, { signal });
    requireScene(
      decoded.width === asset.width && decoded.height === asset.height,
      'TEX_DECODE_FAILED',
      '纹理实际尺寸与清单不符：' + asset.id
    );
    blobs.set(asset.path, data);
    onProgress({ stage: 'decode', completed: i + 1, total: manifest.assets.length });
  }
  const main = manifest.assets.find(a => a.id === manifest.layers[0].texture);
  return { manifest, blobs, poster: blobs.get(main.path) };
}
