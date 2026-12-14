import { SCENE_LIMITS, Reader, requireScene } from './scene-assets.mjs';
import { json } from './image-effects-manifest.mjs';
import { readPkg } from './pkg-index.mjs';
// All PKG versions share a length-prefixed directory with relative data offsets.
// Container layout reference: notscuffed/repkg RePKG.Application/Package/PackageReader.cs.
// A valid archive does not imply that its scene can be faithfully rendered.
export function compatibilityReport(files, scene, version) {
  const issues = [],
    objects = Array.isArray(scene.objects) ? scene.objects : [],
    effects = new Set();
  const add = (code, label, count = 1) => {
    if (count) issues.push({ code, label, count });
  };
  let scripts = 0;
  function visit(value) {
    if (value && typeof value === 'object')
      for (const [key, child] of Object.entries(value)) {
        if (/^(?:script|scripts|sceneScript)$/i.test(key)) scripts++;
        visit(child);
      }
  }
  visit(scene);
  const names = [...files.keys()],
    scriptFiles = names.filter(name => /\.(?:js|lua|wasm)$/i.test(name));
  add('scripts', 'SceneScript / 自定义脚本', scripts + scriptFiles.length);
  add('text', '文字或时钟图层', objects.filter(item => item && typeof item === 'object' && 'text' in item).length);
  add(
    'particles',
    '雨、雾等粒子图层',
    objects.filter(item => item && typeof item === 'object' && ('particle' in item || 'particles' in item)).length
  );
  const audio = names.filter(name => /\.(?:mp3|wav|ogg|flac|aac|m4a)$/i.test(name));
  add(
    'audio',
    '音频或音频响应',
    Math.max(
      audio.length,
      objects.filter(item => item && typeof item === 'object' && ('sound' in item || 'audio' in item)).length
    )
  );
  add('embedded-video', '包内视频', names.filter(name => /\.(?:mp4|webm|mov|mkv|avi|wmv|m4v|ogv)$/i.test(name)).length);
  add('layers', '多图层合成', objects.length > 1 ? objects.length : 0);
  add('scene-version', 'scene.json 版本 ' + String(scene.version).slice(0, 20), scene.version === 1 ? 0 : 1);
  for (const item of objects)
    if (Array.isArray(item?.effects))
      for (const effect of item.effects) {
        const path = effect?.file;
        if (typeof path === 'string' && !/^effects\/(?:waterripple|shake|iris|cursorripple)\/effect\.json$/.test(path))
          effects.add(path);
      }
  if (effects.size)
    add(
      'effects',
      '其他特效：' +
        [...effects]
          .slice(0, 4)
          .map(path =>
            path
              .replace(/^effects\//, '')
              .replace(/\/effect\.json$/, '')
              .slice(0, 80)
          )
          .join('、') +
        (effects.size > 4 ? ' 等' : ''),
      effects.size
    );
  for (const [key, label] of Object.entries({
    bloom: '全局辉光',
    hdr: 'HDR',
    cameraparallax: '相机视差',
    camerashake: '相机震动'
  }))
    if (scene.general?.[key]) add(key, label);
  const projection = scene.general?.orthogonalprojection;
  if (
    projection &&
    Number.isFinite(projection.width) &&
    Number.isFinite(projection.height) &&
    (projection.width > 8192 ||
      projection.height > 8192 ||
      projection.width * projection.height > SCENE_LIMITS.assetPixels)
  )
    add('resolution', `${projection.width}×${projection.height} 画布超过当前无损场景的 1600 万像素上限`);
  const jpegTextures = names.filter(
    name =>
      /\.tex$/i.test(name) &&
      files.get(name).length >= 63 &&
      files
        .get(name)
        .toString('ascii', 46, 55)
        .match(/^TEXB000[34]\0$/) &&
      files.get(name).readInt32LE(59) === 2
  );
  add('jpeg-textures', 'JPEG 编码的场景纹理', jpegTextures.length);
  add(
    'engine-shaders',
    '覆盖引擎公共 shader',
    names.filter(name => /(?:^|\/)common(?:_perspective)?\.h$/i.test(name)).length
  );
  return {
    containerVersion: version,
    entryCount: files.size,
    objectCount: objects.length,
    imageLayers: objects.filter(item => typeof item?.image === 'string').length,
    issues,
    status: issues.length ? 'unsupported' : 'requires-validation'
  };
}
export function inspectPkgCompatibility(buffer) {
  const files = readPkg(buffer);
  requireScene(files.has('scene.json'), 'SCENE_ASSET_MISSING', '缺少场景资源：scene.json');
  return compatibilityReport(files, json(files.get('scene.json'), 'scene.json'), new Reader(buffer).string());
}
