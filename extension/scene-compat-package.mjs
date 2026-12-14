import defaults from '../shared/defaults.js';
// 负责场景资源的导入、恢复和校验，播放由 Wallpaper Engine 负责。
// The original package is retained by the library; these resources are never evaluated by Node.
import { createHash } from 'node:crypto';
import {
  SCENE_LIMITS,
  checkAbort,
  requireScene,
  sceneError,
  encodePng,
  decodePng,
  dimensions
} from './scene-assets.mjs';
import { readPkg, safeScenePath } from './pkg-index.mjs';
import { readSceneZip } from './scene-zip.mjs';
import { ENGINE_ASSET_LIMITS, ENGINE_ASSET_PREFIX, collectEngineAssets } from './scene-engine-assets.mjs';

export const COMPAT_PROFILE = 'we-browser-compat-v1';
// Resources are stored in blocks of this size; one resource may be as large as a whole
// package (video textures run to hundreds of MB).
export const COMPAT_BLOCK_BYTES = 8 * 1024 * 1024,
  COMPAT_FILE_BYTES = SCENE_LIMITS.packageBytes,
  COMPAT_MAX_BLOCKS = Math.ceil(SCENE_LIMITS.packageBytes / COMPAT_BLOCK_BYTES),
  COMPAT_MAX_LAYERS = 2048;
// Layer models that live in the engine's own assets and are never inside a package; the
// renderer provides them (BUILTIN_MODELS in the vendored renderer).
const ENGINE_MODELS = Object.freeze([
  'models/util/solidlayer.json',
  'models/util/composelayer.json',
  'models/util/fullscreenlayer.json',
  'models/util/projectlayer.json'
]);
const sha = data => createHash('sha256').update(data).digest('hex'),
  hashPattern = /^[a-f0-9]{64}$/;
const executable = /\.(?:js|mjs|cjs|lua|wasm|exe|dll|bat|cmd|ps1|html?|svg)$/i;
const scriptKey = /^(?:script|scripts|sceneScript)$/i;
// Parser 3 keeps SceneScript as data for the isolated scene frame. Parser 2 manifests
// (scripts removed at import) stay valid and keep their original behaviour.
export const SCRIPT_LIMITS = Object.freeze({ scriptBytes: 256 * 1024, totalBytes: 4 * 1024 * 1024, count: 512 });
// Shown when no local Wallpaper Engine was found at import: the scene then runs on the
// renderer's built-in stand-ins for the engine's own textures and fonts.
const NO_ENGINE_ISSUE =
  '导入时未找到本机的 Wallpaper Engine：引擎自带的粒子贴图和字体使用近似替代，安装后重新导入可还原。';
const COMPAT_ISSUES = Object.freeze([
  '保留图层、特效、粒子与 SceneScript（时钟、昼夜切换、可见性逻辑等）。脚本只在独立沙箱内运行，没有网络和本机文件权限；单个脚本持续超时会自动停用。',
  '场景声音默认不播放，可在设置里开启“播放场景声音”；未开启时音频可视化由场景自带音乐静音分析驱动。没有自带音乐的场景，音频条保持静止。系统媒体信息（正在播放的歌曲、专辑封面）不可用。',
  '缺失的字体使用替代字体，部分自定义着色效果可能与原引擎存在差异。'
]);
const blockId = index => 'block-' + String(index).padStart(3, '0');
const blockPath = index => 'resources/' + blockId(index) + '.bin';
const tick = () => new Promise(resolve => setImmediate(resolve));
export const isCompatScene = manifest => manifest?.version === 1 && manifest.rendererProfile === COMPAT_PROFILE;
export function scenePosterAsset(manifest) {
  if (manifest.rendererProfile === defaults.nativeProfile) return manifest.assets[0];
  return manifest.assets.find(
    asset => asset.id === (isCompatScene(manifest) ? manifest.posterAssetId : manifest.layers[0].texture)
  );
}
export function sceneStats(manifest) {
  if (manifest.rendererProfile === defaults.nativeProfile) return { ...manifest.stats };
  return isCompatScene(manifest)
    ? { ...manifest.stats }
    : {
        layerCount: manifest.layers.length,
        effectCount: manifest.layers.reduce((n, layer) => n + layer.effects.length, 0),
        particleCount: 0
      };
}
function object(value, label) {
  requireScene(value && typeof value === 'object' && !Array.isArray(value), 'PKG_CORRUPT', label + ' 必须为对象。');
  return value;
}
function keys(value, allowed, label) {
  object(value, label);
  for (const key of Object.keys(value))
    requireScene(allowed.includes(key), 'PKG_CORRUPT', label + ' 含未支持字段：' + key);
}
function finiteData(value, { scripts = 'reject', budget } = {}, depth = 0) {
  requireScene(depth <= 24, 'SCENE_LIMIT_EXCEEDED', '兼容场景数据嵌套过深。');
  if (typeof value === 'number') requireScene(Number.isFinite(value), 'PKG_CORRUPT', '场景含非有限数值。');
  if (!value || typeof value !== 'object') return value;
  requireScene(Object.keys(value).length <= 10000, 'SCENE_LIMIT_EXCEEDED', '场景数据项过多。');
  if (Array.isArray(value)) return value.map(item => finiteData(item, { scripts, budget }, depth + 1));
  const output = {};
  for (const [key, child] of Object.entries(value)) {
    requireScene(!['__proto__', 'prototype', 'constructor'].includes(key), 'PKG_CORRUPT', '场景含保留属性。');
    if (scriptKey.test(key)) {
      if (scripts === 'remove') continue;
      requireScene(scripts === 'keep', 'SCENE_FEATURE_UNSUPPORTED', '便携场景含脚本内容，请从原 PKG 重新导入。');
      // SceneScript stays data here: it is never evaluated by Node, only measured.
      requireScene(
        typeof child === 'string' && child.length <= SCRIPT_LIMITS.scriptBytes,
        'SCENE_LIMIT_EXCEEDED',
        '场景脚本格式无效或单个脚本超过 256 KB。'
      );
      if (budget) {
        budget.count++;
        budget.bytes += child.length;
        requireScene(
          budget.count <= SCRIPT_LIMITS.count && budget.bytes <= SCRIPT_LIMITS.totalBytes,
          'SCENE_LIMIT_EXCEEDED',
          '场景脚本数量或总量超过上限。'
        );
      }
      output[key] = child;
      continue;
    }
    output[key] = finiteData(child, { scripts, budget }, depth + 1);
  }
  return output;
}
function json(bytes, label, scripts = 'reject', budget) {
  requireScene(
    bytes && bytes.length > 0 && bytes.length <= SCENE_LIMITS.jsonBytes,
    'SCENE_LIMIT_EXCEEDED',
    label + ' JSON 过大或缺失。'
  );
  let value;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, ''));
  } catch {
    throw sceneError('PKG_CORRUPT', label + ' JSON 损坏。');
  }
  return finiteData(value, { scripts, budget });
}
function canvasSize(canvas) {
  keys(canvas, ['width', 'height'], '画布');
  requireScene(
    Number.isInteger(canvas.width) &&
      Number.isInteger(canvas.height) &&
      canvas.width > 0 &&
      canvas.height > 0 &&
      canvas.width <= 8192 &&
      canvas.height <= 8192 &&
      canvas.width * canvas.height <= 67108864,
    'SCENE_LIMIT_EXCEEDED',
    '兼容场景画布超过 8192 像素边长或 6400 万像素上限。'
  );
}
function uniquePath(path, paths) {
  safeScenePath(path);
  const key = path.toLowerCase();
  requireScene(!paths.has(key), 'PKG_CORRUPT', '场景资源路径发生冲突：' + path);
  paths.add(key);
}
function checkSourceScene(scene, resourcePaths, enginePaths) {
  object(scene, 'scene.json');
  // The editor may omit this field. Validate scene features independently of its version.
  requireScene(
    scene.version === undefined || (Number.isInteger(scene.version) && scene.version >= 0 && scene.version <= 999),
    'PKG_CORRUPT',
    'scene.json 的版本字段无效。'
  );
  canvasSize(scene.general?.orthogonalprojection);
  requireScene(
    Array.isArray(scene.objects) && scene.objects.length > 0 && scene.objects.length <= COMPAT_MAX_LAYERS,
    'SCENE_LIMIT_EXCEEDED',
    '兼容场景图层数量无效或超过 ' + COMPAT_MAX_LAYERS + '。'
  );
  for (const layer of scene.objects) {
    object(layer, '图层');
    if (layer.effects !== undefined)
      requireScene(
        Array.isArray(layer.effects) && layer.effects.length <= 64,
        'SCENE_LIMIT_EXCEEDED',
        '单图层特效超过 64 组。'
      );
    // Scenes written by older editors keep empty slots as null ("image": null on a particle
    // layer, for one); those are absent, not broken.
    if (layer.image !== undefined && layer.image !== null) {
      safeScenePath(layer.image);
      if (resourcePaths)
        requireScene(
          resourcePaths.has(layer.image) || ENGINE_MODELS.includes(layer.image) || !!enginePaths?.has(layer.image),
          'SCENE_ASSET_MISSING',
          '兼容场景缺少图层模型：' + layer.image
        );
    }
    for (const effect of layer.effects || []) {
      object(effect, '图层特效');
      safeScenePath(effect.file);
      if (resourcePaths)
        requireScene(
          resourcePaths.has(effect.file) || !!enginePaths?.has(effect.file),
          'SCENE_FEATURE_UNSUPPORTED',
          '特效定义不存在，无法兼容播放：' + effect.file
        );
    }
  }
  return {
    layerCount: scene.objects.length,
    effectCount: scene.objects.reduce((count, layer) => count + (layer.effects?.length || 0), 0),
    particleCount: scene.objects.filter(layer => 'particle' in layer || 'particles' in layer).length,
    textCount: scene.objects.filter(layer => layer.text !== undefined).length,
    soundCount: scene.objects.filter(layer => Array.isArray(layer.sound) && layer.sound.length > 0).length
  };
}
export function validateCompatSceneManifest(input) {
  const m = finiteData(input);
  keys(
    m,
    [
      'format',
      'version',
      'rendererProfile',
      'canvas',
      'entry',
      'assets',
      'resourceIndex',
      'posterAssetId',
      'coverPending',
      'stats',
      'compatibility',
      'source',
      'cache'
    ],
    '兼容场景清单'
  );
  requireScene(
    m.format === 'zl-prelude-windows-scene' && isCompatScene(m),
    'SCENE_FEATURE_UNSUPPORTED',
    '兼容场景清单版本不受支持。'
  );
  canvasSize(m.canvas);
  requireScene(
    m.entry === 'scene.json' && m.posterAssetId === 'cover' && typeof m.coverPending === 'boolean',
    'PKG_CORRUPT',
    '兼容场景入口或封面标记无效。'
  );
  requireScene(
    Array.isArray(m.assets) &&
      m.assets.length >= 2 &&
      m.assets.length <= COMPAT_MAX_BLOCKS + 1 &&
      Array.isArray(m.resourceIndex) &&
      m.resourceIndex.length > 0 &&
      m.resourceIndex.length <= SCENE_LIMITS.entries + ENGINE_ASSET_LIMITS.files,
    'SCENE_LIMIT_EXCEEDED',
    '兼容场景资源数量无效。'
  );
  const ids = new Set(),
    paths = new Set(),
    blocks = [],
    assets = [];
  let total = 0,
    cover;
  for (const asset of m.assets) {
    keys(asset, ['id', 'role', 'path', 'mime', 'bytes', 'sha256', 'width', 'height'], '兼容资源');
    requireScene(
      typeof asset.id === 'string' &&
        !ids.has(asset.id) &&
        hashPattern.test(asset.sha256) &&
        Number.isSafeInteger(asset.bytes) &&
        asset.bytes > 0,
      'PKG_CORRUPT',
      '兼容资源描述无效。'
    );
    ids.add(asset.id);
    uniquePath(asset.path, paths);
    total += asset.bytes;
    if (asset.role === 'resource-block') {
      const index = blocks.length;
      requireScene(
        asset.id === blockId(index) &&
          asset.path === blockPath(index) &&
          asset.mime === 'application/octet-stream' &&
          asset.bytes <= COMPAT_BLOCK_BYTES &&
          asset.width === undefined &&
          asset.height === undefined,
        'PKG_CORRUPT',
        '兼容资源块编号、大小或格式无效。'
      );
      blocks.push(asset);
    } else {
      requireScene(
        asset.id === 'cover' &&
          asset.role === 'image' &&
          asset.path === 'textures/cover.png' &&
          asset.mime === 'image/png' &&
          asset.bytes <= 64 * 1024 * 1024 &&
          !cover,
        'PKG_CORRUPT',
        '兼容场景封面无效。'
      );
      dimensions(asset.width, asset.height);
      cover = asset;
    }
    assets.push({ ...asset });
  }
  requireScene(
    cover && blocks.length > 0 && total <= SCENE_LIMITS.packageBytes,
    'SCENE_LIMIT_EXCEEDED',
    '兼容资源总量超过 1 GB。'
  );
  requireScene(
    m.coverPending ? cover.width === 1 && cover.height === 1 : cover.width >= 2 && cover.height >= 2,
    'PKG_CORRUPT',
    '兼容场景的准备标记与封面尺寸不符。'
  );
  const resources = [],
    resourcePaths = new Set();
  let blockIndex = 0,
    blockOffset = 0;
  for (const resource of m.resourceIndex) {
    keys(resource, ['path', 'bytes', 'sha256', 'segments'], '逻辑资源');
    uniquePath(resource.path, resourcePaths);
    requireScene(
      !executable.test(resource.path) &&
        Number.isSafeInteger(resource.bytes) &&
        resource.bytes >= 0 &&
        resource.bytes <= COMPAT_FILE_BYTES &&
        hashPattern.test(resource.sha256) &&
        Array.isArray(resource.segments) &&
        resource.segments.length <= COMPAT_MAX_BLOCKS + 1,
      'PKG_CORRUPT',
      '兼容逻辑资源无效。'
    );
    let length = 0;
    const segments = [];
    for (const segment of resource.segments) {
      keys(segment, ['assetId', 'offset', 'length'], '资源分段');
      const block = blocks[blockIndex];
      requireScene(
        block &&
          segment.assetId === block.id &&
          segment.offset === blockOffset &&
          Number.isSafeInteger(segment.length) &&
          segment.length > 0 &&
          segment.offset + segment.length <= block.bytes,
        'PKG_CORRUPT',
        '资源分段越界、重叠或顺序不一致。'
      );
      length += segment.length;
      blockOffset += segment.length;
      segments.push({ ...segment });
      if (blockOffset === block.bytes) {
        blockIndex++;
        blockOffset = 0;
      }
    }
    requireScene(length === resource.bytes, 'PKG_CORRUPT', '逻辑资源分段总长度不符。');
    resources.push({ ...resource, segments });
  }
  requireScene(
    blockIndex === blocks.length && blockOffset === 0 && resourcePaths.has('scene.json'),
    'PKG_CORRUPT',
    '资源块未完整引用或场景入口缺失。'
  );
  const statKeys = ['layerCount', 'effectCount', 'particleCount', 'textCount', 'soundCount', 'scriptCount'];
  keys(m.stats, statKeys, '场景统计');
  for (const key of statKeys) {
    const value = m.stats[key];
    if (value === undefined && !['layerCount', 'effectCount', 'particleCount'].includes(key)) continue;
    requireScene(Number.isInteger(value) && value >= 0 && value <= 8192, 'PKG_CORRUPT', '场景统计无效：' + key);
  }
  requireScene(
    m.stats.layerCount > 0 && m.stats.layerCount <= COMPAT_MAX_LAYERS && m.stats.particleCount <= m.stats.layerCount,
    'PKG_CORRUPT',
    '场景图层统计无效。'
  );
  keys(m.compatibility, ['status', 'issues', 'scriptPolicy', 'audioReactive', 'fontPolicy', 'renderer'], '兼容状态');
  const sandboxed = m.cache?.scriptPolicy === 'sandboxed';
  requireScene(
    m.compatibility.status === 'partial' &&
      m.compatibility.scriptPolicy === (sandboxed ? 'sandboxed' : 'disabled') &&
      m.compatibility.audioReactive === (sandboxed ? 'soundtrack' : false) &&
      m.compatibility.fontPolicy === 'substitute' &&
      m.compatibility.renderer === 'ZL-Prelude-Windows-Compat' &&
      Array.isArray(m.compatibility.issues) &&
      m.compatibility.issues.length >= 3 &&
      m.compatibility.issues.length <= 16 &&
      m.compatibility.issues.every(issue => typeof issue === 'string' && issue.length > 0 && issue.length <= 300),
    'PKG_CORRUPT',
    '兼容场景必须明确脚本、音频响应和字体限制。'
  );
  keys(m.source, ['type', 'sha256', 'title', 'workshopId'], '场景来源');
  requireScene(
    ['wallpaper-engine-pkg', 'zl-prelude-windows-scene'].includes(m.source.type) && hashPattern.test(m.source.sha256),
    'PKG_CORRUPT',
    '场景来源校验无效。'
  );
  requireScene(
    m.cache?.parserVersion === 1 &&
      m.cache?.manifestVersion === 1 &&
      m.cache?.scriptPolicy === (sandboxed ? 'sandboxed' : 'disabled'),
    'PKG_CORRUPT',
    '兼容场景缓存版本无效。'
  );
  return {
    format: 'zl-prelude-windows-scene',
    version: 1,
    rendererProfile: COMPAT_PROFILE,
    canvas: { ...m.canvas },
    entry: 'scene.json',
    assets,
    resourceIndex: resources,
    posterAssetId: 'cover',
    coverPending: m.coverPending,
    stats: { ...m.stats },
    compatibility: { ...m.compatibility, issues: [...m.compatibility.issues] },
    source: {
      type: m.source.type,
      sha256: m.source.sha256,
      title: typeof m.source.title === 'string' ? m.source.title.slice(0, 240) : '兼容动态场景',
      ...(typeof m.source.workshopId === 'string' && /^\d{1,20}$/.test(m.source.workshopId)
        ? { workshopId: m.source.workshopId }
        : {})
    },
    cache: { parserVersion: m.cache.parserVersion, manifestVersion: 1, scriptPolicy: m.cache.scriptPolicy }
  };
}
// engineAssets: an async reader for the local engine's assets folder (path -> bytes | null),
// or nothing when no engine is installed.
export async function normalizeCompatPkg(buffer, { signal, onProgress = () => {}, project, engineAssets } = {}) {
  checkAbort(signal);
  const budget = { count: 0, bytes: 0 },
    files = readPkg(buffer),
    scene = json(files.get('scene.json'), 'scene.json', 'keep', budget),
    // What the scene needs from the engine's own assets and the package does not hold.
    // They travel with the scene under their own prefix, so the renderer can tell them
    // from the author's files and keeps its order: package, built-in, engine file.
    engine =
      typeof engineAssets === 'function'
        ? await collectEngineAssets(files, scene, engineAssets, { signal })
        : new Map(),
    stats = checkSourceScene(scene, new Set(files.keys()), new Set(engine.keys())),
    resources = [],
    blobs = new Map(),
    assets = [];
  let current = Buffer.alloc(COMPAT_BLOCK_BYTES),
    offset = 0,
    index = 0,
    total = 0;
  function publish() {
    if (!offset) return;
    const data = current.subarray(0, offset),
      id = blockId(index),
      path = blockPath(index);
    assets.push({
      id,
      role: 'resource-block',
      path,
      mime: 'application/octet-stream',
      bytes: data.length,
      sha256: sha(data)
    });
    blobs.set(path, data);
    index++;
    current = Buffer.alloc(COMPAT_BLOCK_BYTES);
    offset = 0;
  }
  const entries = [...files].map(([path, data]) => [path, data, true]);
  for (const [path, data] of engine) entries.push([ENGINE_ASSET_PREFIX + path, data, false]);
  for (const [path, original, own] of entries) {
    checkAbort(signal);
    if (executable.test(path)) continue;
    const data =
      own && /\.json$/i.test(path)
        ? Buffer.from(JSON.stringify(path === 'scene.json' ? scene : json(original, path, 'keep', budget)))
        : original;
    total += data.length;
    requireScene(total <= SCENE_LIMITS.packageBytes, 'SCENE_LIMIT_EXCEEDED', '兼容资源总量超过 1 GB。');
    const resource = { path, bytes: data.length, sha256: sha(data), segments: [] };
    let position = 0;
    while (position < data.length) {
      if (offset === COMPAT_BLOCK_BYTES) publish();
      const length = Math.min(COMPAT_BLOCK_BYTES - offset, data.length - position);
      resource.segments.push({ assetId: blockId(index), offset, length });
      data.copy(current, offset, position, position + length);
      offset += length;
      position += length;
    }
    resources.push(resource);
    onProgress({ stage: 'compatibility-resources', completed: resources.length, total: entries.length, file: path });
    await tick();
  }
  publish();
  const cover = await encodePng(1, 1, Buffer.from([0, 0, 0, 255]), { signal });
  const coverAsset = {
    id: 'cover',
    role: 'image',
    path: 'textures/cover.png',
    mime: 'image/png',
    width: 1,
    height: 1,
    bytes: cover.length,
    sha256: sha(cover)
  };
  assets.push(coverAsset);
  blobs.set(coverAsset.path, cover);
  const manifest = validateCompatSceneManifest({
    format: 'zl-prelude-windows-scene',
    version: 1,
    rendererProfile: COMPAT_PROFILE,
    canvas: { width: scene.general.orthogonalprojection.width, height: scene.general.orthogonalprojection.height },
    entry: 'scene.json',
    assets,
    resourceIndex: resources,
    posterAssetId: 'cover',
    coverPending: true,
    stats: { ...stats, scriptCount: budget.count },
    compatibility: {
      status: 'partial',
      scriptPolicy: 'sandboxed',
      audioReactive: 'soundtrack',
      fontPolicy: 'substitute',
      renderer: 'ZL-Prelude-Windows-Compat',
      issues: typeof engineAssets === 'function' ? [...COMPAT_ISSUES] : [...COMPAT_ISSUES, NO_ENGINE_ISSUE]
    },
    source: {
      type: 'wallpaper-engine-pkg',
      sha256: sha(buffer),
      title: typeof project?.title === 'string' ? project.title : '兼容动态场景',
      ...(project?.workshopid ? { workshopId: String(project.workshopid) } : {})
    },
    cache: { parserVersion: 1, manifestVersion: 1, scriptPolicy: 'sandboxed' }
  });
  checkAbort(signal);
  return { manifest, blobs, poster: cover };
}
export async function normalizeCompatPortable(buffer, { signal, onProgress = () => {}, files: providedFiles } = {}) {
  const files = providedFiles || (await readSceneZip(buffer, { signal })),
    manifest = validateCompatSceneManifest(json(files.get('manifest.json'), 'manifest.json')),
    scripts = manifest.cache.scriptPolicy === 'sandboxed' ? 'keep' : 'reject',
    budget = { count: 0, bytes: 0 };
  requireScene(!manifest.coverPending, 'SCENE_FEATURE_UNSUPPORTED', '此场景还未完成动态首帧准备，不能作为便携包导入。');
  const allowed = new Set([
      'manifest.json',
      'source-info.json',
      'poster.png',
      'poster.jpg',
      'poster.webp',
      ...manifest.assets.map(asset => asset.path)
    ]),
    blobs = new Map(),
    blocks = new Map();
  for (const path of files.keys()) requireScene(allowed.has(path), 'PKG_CORRUPT', '便携兼容场景含未授权资源：' + path);
  for (const asset of manifest.assets) {
    checkAbort(signal);
    const data = files.get(asset.path);
    requireScene(
      data && data.length === asset.bytes && sha(data) === asset.sha256,
      'SCENE_ASSET_MISSING',
      '兼容场景资源缺失或校验失败：' + asset.id
    );
    blobs.set(asset.path, data);
    blocks.set(asset.id, data);
  }
  for (const [index, resource] of manifest.resourceIndex.entries()) {
    checkAbort(signal);
    const hash = createHash('sha256'),
      parts = [];
    for (const segment of resource.segments) {
      const data = blocks.get(segment.assetId).subarray(segment.offset, segment.offset + segment.length);
      hash.update(data);
      if (/\.json$/i.test(resource.path)) parts.push(data);
    }
    requireScene(hash.digest('hex') === resource.sha256, 'SCENE_ASSET_MISSING', '逻辑资源哈希不匹配：' + resource.path);
    if (parts.length) {
      const value = json(Buffer.concat(parts), resource.path, scripts, budget);
      if (resource.path === 'scene.json') {
        const stats = checkSourceScene(value, new Set(manifest.resourceIndex.map(item => item.path)));
        requireScene(
          ['layerCount', 'effectCount', 'particleCount'].every(key => stats[key] === manifest.stats[key]) &&
            ['textCount', 'soundCount'].every(
              key => manifest.stats[key] === undefined || stats[key] === manifest.stats[key]
            ) &&
            value.general.orthogonalprojection.width === manifest.canvas.width &&
            value.general.orthogonalprojection.height === manifest.canvas.height,
          'PKG_CORRUPT',
          '场景统计或尺寸与资源内容不符。'
        );
      }
    }
    onProgress({ stage: 'compatibility-resources', completed: index + 1, total: manifest.resourceIndex.length });
    await tick();
  }
  const cover = scenePosterAsset(manifest),
    poster = blobs.get(cover.path),
    image = await decodePng(poster, { signal });
  requireScene(
    image.width === cover.width && image.height === cover.height,
    'TEX_DECODE_FAILED',
    '兼容封面实际尺寸不符。'
  );
  return { manifest, blobs, poster };
}
