// 校验图片特效场景的清单、资源和渲染参数。
import { SCENE_LIMITS, requireScene, sceneError, dimensions } from './scene-assets.mjs';
import { uniquePath } from './pkg-index.mjs';
import { createHash } from 'node:crypto';
const hash = data => createHash('sha256').update(data).digest('hex');
const idPattern = /^[a-z][a-z0-9-]{0,63}$/,
  hashPattern = /^[a-f0-9]{64}$/;
const PROFILE = 'we-image-effects-v1';
const EFFECT_PASSES = {
  waterripple: 'b4ea726be7301f61c0e3352842ec7611beda4874ee09b9d01dc4a43d25e04ead',
  shake: '3dc39242cd77f303b12c9ce67d874619989cea61a8ccd624c1b31d7ec14876fb',
  iris: 'ca4a54fc65388e1b8fbc45d90d0ef5a99068e7462b32ce79e4287f79a832e783',
  cursorripple: '22f44de3182683ebcd4d25c91b4da7ae81cb6c399f1779556c5abd60dd966469'
};
const canonical = value =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map(key => [key, canonical(value[key])])
        )
      : value;
const SHADERS = {
  'cursorripple_apply_force.frag': '0da609893b2f569daf1d55ea714f3938570fbbec6a319ec96bb8af4b9bb2c709',
  'cursorripple_apply_force.vert': '88c338e085c74221e3fdbd2d588f8c145b740c11ea748c8357b21cc7498a17df',
  'cursorripple_combine.frag': 'f409d5e3e9842b6922461ba4c7aec3805b0d38aa120547f274a6e34f2759dceb',
  'cursorripple_combine.vert': 'c069a416825d975b9ea6ce0392097bc1f2c0506abcafd1a15fd85b4db6f8c5eb',
  'cursorripple_simulate_force.frag': '4505c5ea1f490b8d4983d9be55a11b692a6b60c83bfabcdaddc88e60d4bc174f',
  'cursorripple_simulate_force.vert': '94ebe54fb8cfb3639502da499754aa7fb4f6b0f0229ea43a2f226955241d0665',
  'iris.frag': '9b6fe6008d797469dcc7b271d19a8850590d884d9dce7534f7c63004fe9769b4',
  'iris.vert': '36d0a8fc5d118c4f05ecf7f42b99a8b3406106bc4e87b1250679939454657ac4',
  'shake.frag': '4e9910c2609d8a4ae8a89c4195dea199b690edb09b39d725763073f6b649a03e',
  'shake.vert': '6aa10ddab421c05ff00ea3cb099a6d786f42edc060ec877704850fcc51073509',
  'waterripple.frag': '6aa31f896131b4828b27c11a09ed2e48ab2c3fb91c9a2fce3481c623f0056c0d',
  'waterripple.vert': '3ebc717e2c42af24501aa1b0a29d28884939e7970e70c1d794d84beeea5e8955'
};
const PARAMS = {
  water: {
    animationspeed: [0.15, 0, 0.5],
    ratio: [1, 0, 10],
    ripplestrength: [0.1, 0, 1],
    scale: [1, 0, 10],
    scrolldirection: [0, 0, 0],
    scrollspeed: [0, 0, 0]
  },
  shake: { strength: [0.1, 0, 0.5], speed: [1, 0, 10], bounds: [[0, 1]], friction: [[1, 1]] },
  iris: {
    noiseamount: [0.5, 0, 2],
    phase: [0, 0, 0],
    rough: [1, 1, 1],
    scale: [[0.1, 0.1], 0.01, 10],
    speed: [1, 0, 2]
  },
  'cursor-ripple': { ripplescale: [1, 0, 2], rippledecay: [1, 0, 4], ripplespeed: [1, 0, 2], ripplestrength: [1, 0, 5] }
};
const fail = (message, code = 'SCENE_FEATURE_UNSUPPORTED') => {
  throw sceneError(code, message);
};
function object(value, label) {
  requireScene(value && typeof value === 'object' && !Array.isArray(value), 'PKG_CORRUPT', label + ' 必须为对象。');
  return value;
}
function keys(value, allowed, label) {
  object(value, label);
  for (const key of Object.keys(value))
    requireScene(allowed.includes(key), 'SCENE_FEATURE_UNSUPPORTED', label + ' 含尚未支持字段：' + key);
}
function boundedObject(value, depth = 0) {
  requireScene(depth <= 24, 'SCENE_LIMIT_EXCEEDED', '场景数据嵌套过深。');
  if (value && typeof value === 'object') {
    requireScene(Object.keys(value).length <= 10000, 'SCENE_LIMIT_EXCEEDED', '场景数据项过多。');
    for (const [key, child] of Object.entries(value)) {
      requireScene(!['__proto__', 'prototype', 'constructor'].includes(key), 'PKG_CORRUPT', '场景含保留属性。');
      boundedObject(child, depth + 1);
    }
  } else if (typeof value === 'number') requireScene(Number.isFinite(value), 'PKG_CORRUPT', '场景含非有限数值。');
}
function noScripts(value) {
  if (value && typeof value === 'object')
    for (const [key, child] of Object.entries(value)) {
      requireScene(
        !/^(?:script|scripts|sceneScript|particle|particles|sound|audio)$/i.test(key),
        'SCENE_FEATURE_UNSUPPORTED',
        '场景含尚未支持的脚本、粒子或音频：' + key
      );
      noScripts(child);
    }
}
export function json(buffer, label) {
  requireScene(buffer && buffer.length <= SCENE_LIMITS.jsonBytes, 'SCENE_LIMIT_EXCEEDED', label + ' JSON 过大。');
  let value;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer).replace(/^\uFEFF/, ''));
  } catch {
    fail(label + ' JSON 损坏。', 'PKG_CORRUPT');
  }
  boundedObject(value);
  return object(value, label);
}
function vector(value, length, label) {
  const array = typeof value === 'string' ? value.trim().split(/\s+/).map(Number) : value;
  requireScene(
    Array.isArray(array) && array.length === length && array.every(Number.isFinite),
    'SCENE_FEATURE_UNSUPPORTED',
    label + ' 参数无效。'
  );
  return array;
}
function equalVector(value, expected, label) {
  if (value === undefined) return;
  const actual = vector(value, expected.length, label);
  requireScene(
    actual.every((v, i) => Math.abs(v - expected[i]) < 1e-5),
    'SCENE_FEATURE_UNSUPPORTED',
    '首版不支持此 ' + label + ' 参数。'
  );
}
function parameters(type, input = {}) {
  object(input, type + ' 参数');
  const specification = PARAMS[type];
  requireScene(!!specification, 'SCENE_FEATURE_UNSUPPORTED', '尚未支持特效：' + type);
  for (const key of Object.keys(input))
    requireScene(key in specification, 'SCENE_FEATURE_UNSUPPORTED', type + ' 含尚未支持参数：' + key);
  const result = {};
  for (const [key, rule] of Object.entries(specification)) {
    let value = input[key] ?? structuredClone(rule[0]);
    if (Array.isArray(rule[0])) {
      value = vector(value, rule[0].length, key);
      if (rule.length === 1)
        requireScene(
          value.every((v, i) => v === rule[0][i]),
          'SCENE_FEATURE_UNSUPPORTED',
          type + '.' + key + ' 的此分支尚未支持。'
        );
      else
        requireScene(
          value.every(v => v >= rule[1] && v <= rule[2]),
          'SCENE_FEATURE_UNSUPPORTED',
          type + '.' + key + ' 超出支持范围。'
        );
    } else
      requireScene(
        typeof value === 'number' && Number.isFinite(value) && value >= rule[1] && value <= rule[2],
        'SCENE_FEATURE_UNSUPPORTED',
        type + '.' + key + ' 超出支持范围。'
      );
    result[key] = value;
  }
  return result;
}
export function validateImageEffectsManifest(input) {
  boundedObject(input);
  noScripts(input);
  const m = object(input, '场景清单');
  keys(
    m,
    [
      'format',
      'version',
      'rendererProfile',
      'canvas',
      'layers',
      'assets',
      'simulation',
      'userProperties',
      'compatibility',
      'source',
      'cache'
    ],
    '场景清单'
  );
  requireScene(
    m.format === 'zl-prelude-windows-scene' && m.version === 1 && m.rendererProfile === PROFILE,
    'SCENE_FEATURE_UNSUPPORTED',
    '场景包版本或渲染配置不受支持。'
  );
  keys(m.canvas, ['width', 'height'], '画布');
  dimensions(m.canvas.width, m.canvas.height);
  requireScene(
    Array.isArray(m.assets) &&
      m.assets.length > 0 &&
      m.assets.length <= 32 &&
      Array.isArray(m.layers) &&
      m.layers.length === 1,
    'SCENE_FEATURE_UNSUPPORTED',
    '首版支持一个图像层和最多 32 张纹理。'
  );
  const ids = new Set(),
    paths = new Set();
  let pixels = 0,
    bytes = 0;
  for (const a of m.assets) {
    keys(a, ['id', 'role', 'path', 'mime', 'width', 'height', 'bytes', 'sha256', 'wrap', 'filter'], '纹理');
    requireScene(
      idPattern.test(a.id) &&
        !ids.has(a.id) &&
        ['image', 'mask', 'normal'].includes(a.role) &&
        a.mime === 'image/png' &&
        ['clamp', 'repeat'].includes(a.wrap) &&
        a.filter === 'linear' &&
        hashPattern.test(a.sha256) &&
        Number.isSafeInteger(a.bytes) &&
        a.bytes > 0 &&
        a.bytes <= SCENE_LIMITS.packageBytes,
      'PKG_CORRUPT',
      '纹理清单无效。'
    );
    dimensions(a.width, a.height);
    requireScene(a.path === `textures/${a.id}.png`, 'PKG_CORRUPT', '纹理路径必须匹配资源编号。');
    uniquePath(a.path, paths);
    ids.add(a.id);
    pixels += a.width * a.height;
    bytes += a.bytes;
  }
  requireScene(
    pixels <= SCENE_LIMITS.totalPixels && bytes <= SCENE_LIMITS.packageBytes,
    'SCENE_LIMIT_EXCEEDED',
    '场景解码总量超过上限。'
  );
  const layer = object(m.layers[0], '图层');
  keys(layer, ['id', 'kind', 'texture', 'effects'], '图层');
  requireScene(
    layer.kind === 'image' && ids.has(layer.texture) && Array.isArray(layer.effects) && layer.effects.length <= 16,
    'SCENE_FEATURE_UNSUPPORTED',
    '图层或特效数量不受支持。'
  );
  const main = m.assets.find(a => a.id === layer.texture);
  requireScene(
    main.role === 'image' && main.width === m.canvas.width && main.height === m.canvas.height,
    'PKG_CORRUPT',
    '主图尺寸必须与场景画布一致。'
  );
  let cursors = 0;
  for (const effect of layer.effects) {
    keys(effect, ['type', 'params', 'textures', 'enabled', 'userProperty'], '特效');
    requireScene(typeof effect.enabled === 'boolean', 'PKG_CORRUPT', '特效开关无效。');
    effect.params = parameters(effect.type, effect.params);
    object(effect.textures, '特效纹理');
    const required = effect.type === 'water' ? ['mask', 'normal'] : ['mask'];
    requireScene(
      Object.keys(effect.textures).length === required.length && required.every(k => ids.has(effect.textures[k])),
      'SCENE_ASSET_MISSING',
      '特效缺少纹理或含未知引用。'
    );
    for (const slot of required) {
      const asset = m.assets.find(a => a.id === effect.textures[slot]);
      requireScene(
        asset.role === (slot === 'normal' ? 'normal' : 'mask') &&
          asset.wrap === (slot === 'normal' ? 'repeat' : 'clamp'),
        'SCENE_FEATURE_UNSUPPORTED',
        '特效纹理角色或包装模式不受支持：' + slot
      );
    }
    if (effect.type === 'cursor-ripple') {
      cursors++;
      requireScene(
        effect.userProperty === undefined || effect.userProperty === 'cursorRipple',
        'SCENE_FEATURE_UNSUPPORTED',
        '光标波纹用户选项无效。'
      );
    } else
      requireScene(effect.userProperty === undefined, 'SCENE_FEATURE_UNSUPPORTED', '首版仅支持光标波纹布尔用户选项。');
  }
  requireScene(cursors <= 1, 'SCENE_FEATURE_UNSUPPORTED', '首版每个场景仅支持一组光标模拟。');
  requireScene(
    m.simulation?.kind === 'cursor-ripple-v1' &&
      m.simulation.width === 256 &&
      m.simulation.height === 144 &&
      m.simulation.stepHz === 60,
    'SCENE_FEATURE_UNSUPPORTED',
    '不支持此模拟配置。'
  );
  requireScene(
    m.userProperties?.cursorRipple?.type === 'boolean' && typeof m.userProperties.cursorRipple.default === 'boolean',
    'PKG_CORRUPT',
    '场景用户选项无效。'
  );
  requireScene(
    m.compatibility?.status === 'supported' &&
      Array.isArray(m.compatibility.issues) &&
      m.compatibility.issues.length === 0,
    'SCENE_FEATURE_UNSUPPORTED',
    '该包不是已支持的互动场景。'
  );
  requireScene(
    m.source &&
      ['wallpaper-engine-pkg', 'zl-prelude-windows-scene'].includes(m.source.type) &&
      hashPattern.test(m.source.sha256),
    'PKG_CORRUPT',
    '场景来源校验无效。'
  );
  // Only documented declarative fields survive. No supplied executable source or host path is retained.
  return {
    format: 'zl-prelude-windows-scene',
    version: 1,
    rendererProfile: PROFILE,
    canvas: { width: m.canvas.width, height: m.canvas.height },
    layers: [
      {
        id: 'main',
        kind: 'image',
        texture: layer.texture,
        effects: layer.effects.map(e => ({
          type: e.type,
          params: e.params,
          textures: { ...e.textures },
          enabled: e.enabled,
          ...(e.userProperty ? { userProperty: e.userProperty } : {})
        }))
      }
    ],
    assets: m.assets.map(a =>
      Object.fromEntries(
        ['id', 'role', 'path', 'mime', 'width', 'height', 'bytes', 'sha256', 'wrap', 'filter'].map(k => [k, a[k]])
      )
    ),
    simulation: { kind: 'cursor-ripple-v1', width: 256, height: 144, stepHz: 60 },
    userProperties: { cursorRipple: { type: 'boolean', default: m.userProperties.cursorRipple.default } },
    compatibility: {
      status: 'supported',
      requiredFeatures: ['webgl2', ...new Set(layer.effects.map(e => e.type))],
      issues: []
    },
    source: {
      type: m.source.type,
      sha256: m.source.sha256,
      title: typeof m.source.title === 'string' ? m.source.title.slice(0, 240) : '互动场景',
      ...(typeof m.source.workshopId === 'string' && /^\d{1,20}$/.test(m.source.workshopId)
        ? { workshopId: m.source.workshopId }
        : {})
    },
    cache: { parserVersion: 1, decoderVersion: 1, manifestVersion: 1 }
  };
}

export { hash, PROFILE, EFFECT_PASSES, canonical, SHADERS, object, keys, noScripts, equalVector, parameters };
