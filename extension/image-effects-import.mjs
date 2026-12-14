// 图片特效场景离线转换器。原引擎启动时无需加载纹理转换模块。
import {
  SCENE_LIMITS,
  Reader,
  requireScene,
  sceneError,
  checkAbort,
  dimensions,
  decodeTex,
  encodePng
} from './scene-assets.mjs';
import { readPkg, safeScenePath } from './pkg-index.mjs';
import {
  hash,
  PROFILE,
  EFFECT_PASSES,
  canonical,
  SHADERS,
  object,
  keys,
  noScripts,
  json,
  equalVector,
  parameters,
  validateImageEffectsManifest
} from './image-effects-manifest.mjs';
import { compatibilityReport } from './compat-report.mjs';
function requireCompatibleScene(files, scene, version) {
  const report = compatibilityReport(files, scene, version);
  if (report.issues.length) {
    const details = report.issues.map(issue => issue.label + (issue.count > 1 ? `（${issue.count} 项）` : ''));
    const error = sceneError(
      'SCENE_FEATURE_UNSUPPORTED',
      `${version} 包目录已解析；当前互动渲染器尚未支持：${details.join('；')}。可用原引擎播放，或将完整效果录制为 MP4 / WebM 后导入视频轮换。`
    );
    error.compatibility = report;
    throw error;
  }
}
export async function normalizeImageEffectsPkg(buffer, { signal, onProgress = () => {}, project } = {}) {
  checkAbort(signal);
  onProgress({ stage: 'directory', completed: 0, total: 1 });
  const files = readPkg(buffer);
  const get = name => {
    safeScenePath(name);
    requireScene(files.has(name), 'SCENE_ASSET_MISSING', '缺少场景资源：' + name);
    return files.get(name);
  };
  const scene = json(get('scene.json'), 'scene.json');
  requireCompatibleScene(files, scene, new Reader(buffer).string());
  noScripts(scene);
  equalVector(scene.camera?.center, [0, 0, -1], '相机中心');
  equalVector(scene.camera?.eye, [0, 0, 0], '相机位置');
  equalVector(scene.camera?.up, [0, 1, 0], '相机朝向');
  const general = object(scene.general, '场景 general'),
    projection = object(general.orthogonalprojection, '正交投影');
  dimensions(projection.width, projection.height);
  requireScene(
    scene.version === 1 && Array.isArray(scene.objects) && scene.objects.length === 1,
    'SCENE_FEATURE_UNSUPPORTED',
    '首版支持 scene v1 的单图像层场景。'
  );
  for (const key of ['bloom', 'hdr', 'cameraparallax', 'camerashake'])
    requireScene(!general[key], 'SCENE_FEATURE_UNSUPPORTED', '尚未支持场景功能：' + key);
  requireScene(
    general.zoom === undefined || general.zoom === 1,
    'SCENE_FEATURE_UNSUPPORTED',
    '首版不支持额外相机缩放。'
  );
  const layer = { alignment: 'center', alpha: 1, brightness: 1, effects: [], ...object(scene.objects[0], '图像层') };
  requireScene(
    typeof layer.image === 'string' &&
      layer.alignment === 'center' &&
      layer.visible !== false &&
      !layer.perspective &&
      layer.alpha === 1 &&
      layer.brightness === 1 &&
      (layer.colorBlendMode === undefined || layer.colorBlendMode === 0),
    'SCENE_FEATURE_UNSUPPORTED',
    '首版不支持此图层类型、透明度或混合变换。'
  );
  equalVector(layer.angles, [0, 0, 0], '图层旋转');
  equalVector(layer.scale, [1, 1, 1], '图层缩放');
  equalVector(layer.color, [1, 1, 1], '图层着色');
  equalVector(layer.origin, [projection.width / 2, projection.height / 2, 0], '图层位置');
  equalVector(layer.size, [projection.width, projection.height], '图层尺寸');
  const model = json(get(layer.image), layer.image);
  keys(model, ['autosize', 'material'], '图像模型');
  requireScene(model.autosize === true, 'SCENE_FEATURE_UNSUPPORTED', '首版支持自动尺寸的平面图像模型。');
  const material = json(get(model.material), model.material);
  requireScene(
    material.passes?.length === 1 &&
      material.passes[0].shader === 'genericimage2' &&
      material.passes[0].textures?.length === 1,
    'SCENE_FEATURE_UNSUPPORTED',
    '首版仅支持 genericimage2 主图材质。'
  );
  const materialPass = material.passes[0];
  requireScene(
    materialPass.blending === 'translucent' &&
      materialPass.depthtest === 'disabled' &&
      materialPass.depthwrite === 'disabled' &&
      materialPass.cullmode === 'nocull',
    'SCENE_FEATURE_UNSUPPORTED',
    '主图材质含尚未支持混合或深度模式。'
  );
  requireScene(
    !materialPass.constantshadervalues &&
      Object.entries(materialPass.combos || {}).every(([k, v]) => k === 'VERSION' && v === 2),
    'SCENE_FEATURE_UNSUPPORTED',
    '主图包含未支持材质参数。'
  );
  const textureRefs = new Map();
  function texture(ref, role) {
    requireScene(typeof ref === 'string', 'SCENE_ASSET_MISSING', '特效缺少必要纹理。');
    const path = safeScenePath('materials/' + ref.replace(/\.tex$/i, '') + '.tex');
    get(path);
    if (!textureRefs.has(path)) textureRefs.set(path, { id: 'asset-' + hash(path).slice(0, 16), role });
    return textureRefs.get(path).id;
  }
  const main = texture(materialPass.textures[0], 'image'),
    effects = [];
  let cursorDefault = true;
  requireScene(
    Array.isArray(layer.effects) && layer.effects.length <= 16,
    'SCENE_FEATURE_UNSUPPORTED',
    '特效列表无效或过多。'
  );
  onProgress({ stage: 'compatibility', completed: 0, total: layer.effects.length });
  for (const [index, effect] of layer.effects.entries()) {
    checkAbort(signal);
    object(effect, '特效');
    const match = /^effects\/(waterripple|shake|iris|cursorripple)\/effect\.json$/.exec(effect.file);
    requireScene(match, 'SCENE_FEATURE_UNSUPPORTED', '尚未支持特效：' + effect.file);
    const name = match[1],
      type = { waterripple: 'water', cursorripple: 'cursor-ripple' }[name] || name,
      definition = json(get(effect.file), effect.file),
      shaderNames =
        name === 'cursorripple'
          ? ['cursorripple_apply_force', 'cursorripple_simulate_force', 'cursorripple_combine']
          : [name];
    requireScene(
      definition.version === 1 &&
        definition.passes?.length === shaderNames.length &&
        effect.passes?.length === shaderNames.length,
      'SCENE_FEATURE_UNSUPPORTED',
      '特效 pass 结构不受支持：' + name
    );
    requireScene(
      hash(JSON.stringify(canonical({ passes: definition.passes, fbos: definition.fbos || [] }))) ===
        EFFECT_PASSES[name],
      'SCENE_FEATURE_UNSUPPORTED',
      '特效 pass 绑定或模拟配置尚未适配：' + name
    );
    let values = {};
    const overrides = [];
    for (let p = 0; p < shaderNames.length; p++) {
      const shader = shaderNames[p],
        passDefinition = definition.passes[p],
        mat = json(get(passDefinition.material), passDefinition.material);
      requireScene(
        mat.passes?.length === 1 && mat.passes[0].shader === 'effects/' + shader,
        'SCENE_FEATURE_UNSUPPORTED',
        '特效材质不受支持：' + name
      );
      const pass = effect.passes[p];
      object(pass, '特效 pass');
      const mp = mat.passes[0];
      requireScene(
        mp.blending === 'normal' &&
          mp.depthtest === 'disabled' &&
          mp.depthwrite === 'disabled' &&
          mp.cullmode === 'nocull' &&
          !mp.constantshadervalues,
        'SCENE_FEATURE_UNSUPPORTED',
        '特效材质含尚未支持的混合或参数：' + name
      );
      const combos = { ...mat.passes[0].combos, ...pass.combos };
      for (const [key, value] of Object.entries(combos)) {
        const expected = {
          PERSPECTIVE: 0,
          SPECULAR: 0,
          NOISE: 0,
          DIRECTION: 0,
          AUDIOPROCESSING: 0,
          TIMEOFFSET: 0,
          BACKGROUND: 0,
          REFLECTION: 1,
          SHADING: 0,
          MASK: type === 'shake' ? 0 : 1
        }[key];
        requireScene(
          expected !== undefined && value === expected,
          'SCENE_FEATURE_UNSUPPORTED',
          name + ' 含尚未支持 shader 组合：' + key + '=' + value
        );
      }
      for (const suffix of ['frag', 'vert']) {
        const shaderFile = 'shaders/effects/' + shader + '.' + suffix,
          code = get(shaderFile)
            .toString('utf8')
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/\/\/[^\r\n]*/g, '')
            .replace(/\s+/g, '');
        requireScene(
          hash(code) === SHADERS[shader + '.' + suffix],
          'SCENE_FEATURE_UNSUPPORTED',
          '同名 shader 内容尚未适配：' + shaderFile
        );
      }
      values = { ...values, ...pass.constantshadervalues };
      overrides.push(pass.textures || mat.passes[0].textures || []);
    }
    let enabled = effect.visible !== false,
      userProperty;
    if (effect.visible && typeof effect.visible === 'object') {
      requireScene(
        type === 'cursor-ripple' &&
          typeof effect.visible.user === 'string' &&
          typeof effect.visible.value === 'boolean' &&
          !effect.visible.script,
        'SCENE_FEATURE_UNSUPPORTED',
        '特效可见性包含未支持脚本或选项。'
      );
      userProperty = 'cursorRipple';
      cursorDefault = effect.visible.value;
      const prop = project?.general?.properties?.[effect.visible.user];
      if (prop !== undefined) {
        requireScene(
          prop.type === 'bool' && typeof prop.value === 'boolean',
          'SCENE_FEATURE_UNSUPPORTED',
          'project.json 光标选项无效。'
        );
        cursorDefault = prop.value;
      }
    }
    const textures = { mask: texture(overrides[type === 'cursor-ripple' ? 1 : 0][1], 'mask') };
    if (type === 'water') textures.normal = texture(overrides[0][2], 'normal');
    effects.push({
      type,
      params: parameters(type, values),
      textures,
      enabled,
      ...(userProperty ? { userProperty } : {})
    });
    onProgress({ stage: 'compatibility', completed: index + 1, total: layer.effects.length });
  }
  requireScene(
    !effects.some(e => e.type === 'cursor-ripple') || projection.width * 144 === projection.height * 256,
    'SCENE_FEATURE_UNSUPPORTED',
    '首版光标波纹场景需为 16:9，以保留原 256×144 模拟尺寸。'
  );
  const assets = [],
    blobs = new Map();
  let pixelCount = 0;
  for (const [path, reference] of textureRefs) {
    checkAbort(signal);
    onProgress({ stage: 'decode', completed: assets.length, total: textureRefs.size, file: path });
    const decoded = await decodeTex(get(path), { signal });
    pixelCount += decoded.width * decoded.height;
    requireScene(pixelCount <= SCENE_LIMITS.totalPixels, 'SCENE_LIMIT_EXCEEDED', '纹理解码总像素超过上限。');
    const png = await encodePng(decoded.width, decoded.height, decoded.rgba, { signal });
    const asset = {
      ...reference,
      path: 'textures/' + reference.id + '.png',
      mime: 'image/png',
      width: decoded.width,
      height: decoded.height,
      bytes: png.length,
      sha256: hash(png),
      wrap: decoded.wrap,
      filter: decoded.filter
    };
    assets.push(asset);
    blobs.set(asset.path, png);
  }
  const source = {
    type: 'wallpaper-engine-pkg',
    sha256: hash(buffer),
    title: typeof project?.title === 'string' ? project.title : '互动场景',
    ...(project?.workshopid ? { workshopId: String(project.workshopid) } : {})
  };
  const manifest = validateImageEffectsManifest({
    format: 'zl-prelude-windows-scene',
    version: 1,
    rendererProfile: PROFILE,
    source,
    canvas: projection,
    layers: [{ id: 'main', kind: 'image', texture: main, effects }],
    assets,
    simulation: { kind: 'cursor-ripple-v1', width: 256, height: 144, stepHz: 60 },
    userProperties: { cursorRipple: { type: 'boolean', default: cursorDefault } },
    compatibility: { status: 'supported', issues: [] }
  });
  checkAbort(signal);
  onProgress({ stage: 'decoded', completed: assets.length, total: assets.length });
  return { manifest, blobs, poster: blobs.get(assets.find(a => a.id === main).path) };
}
