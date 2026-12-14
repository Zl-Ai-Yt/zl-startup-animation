import defaults from '../shared/defaults.js';
function invalid(message) {
  throw Object.assign(new Error(message), { status: 400, code: 'INVALID_SETTINGS', expose: true });
}

// Largest first frame accepted as a data URL: the settings page's own limit
// (image-settings.js DATA_LIMIT), so nothing it prepares is refused at the end.
export const MAX_ARTWORK_DATA_URL = defaults.artworkBytes;
// A request carrying a prepared import: the first frame plus its contours, weights and
// thumbnail (the tracer keeps at most 5500 lines; measured under 1 MiB as JSON).
export const MAX_PREPARED_REQUEST = MAX_ARTWORK_DATA_URL + 16 * 1024 * 1024;

export const DEFAULT_SCENE_PLAYBACK = defaults.playback;
export function validateScenePlayback(value) {
  if (value === undefined) return { ...DEFAULT_SCENE_PLAYBACK };
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('互动场景设置格式无效。');
  for (const key of Object.keys(value))
    if (!Object.hasOwn(DEFAULT_SCENE_PLAYBACK, key)) invalid('互动场景设置包含不支持的选项。');
  const result = { ...DEFAULT_SCENE_PLAYBACK, ...value };
  if (!['interactive', 'poster'].includes(result.mode)) invalid('请选择互动场景或静态封面。');
  if (!defaults.quality.includes(result.quality)) invalid('场景画质必须为自动、720p、1080p 或 4K。');
  // fps 0 follows the display refresh rate.
  if (!defaults.fps.includes(result.fps)) invalid('场景帧率必须为跟随屏幕、30 或 60。');
  if (
    typeof result.pointerMove !== 'boolean' ||
    typeof result.pointerClick !== 'boolean' ||
    typeof result.sceneScripts !== 'boolean' ||
    typeof result.sceneAudio !== 'boolean' ||
    typeof result.sceneSound !== 'boolean'
  )
    invalid('场景交互与动态开关必须为布尔值。');
  if (!Number.isFinite(result.sceneVolume) || result.sceneVolume < 0 || result.sceneVolume > 1)
    invalid('场景音量必须在 0 到 1 之间。');
  if (!Number.isFinite(result.interactionStrength) || result.interactionStrength < 0 || result.interactionStrength > 2)
    invalid('交互强度必须在 0 到 2 之间。');
  return result;
}

export function validateSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('图片配置格式无效。');
  if (value.motion !== undefined) invalid('请将动态素材导入素材库。');
  const images = {};
  if (value.scenePlayback !== undefined) images.scenePlayback = validateScenePlayback(value.scenePlayback);
  if (value.backgroundFit !== undefined) {
    if (!['cover', 'contain'].includes(value.backgroundFit)) invalid('请选择有效的图片适应方式。');
    images.backgroundFit = value.backgroundFit;
  }
  if (value.artwork !== undefined) {
    // The settings page accepts a first frame up to 96 MiB as a data URL (image-settings.js
    // DATA_LIMIT). A 40 MiB limit here refused larger ones only after the whole import had
    // run: an 8K scene's cover (5461 x 3072 PNG, about 43 MiB as a data URL) and big images.
    if (
      typeof value.artwork !== 'string' ||
      value.artwork.length > MAX_ARTWORK_DATA_URL ||
      !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value.artwork)
    )
      invalid('首帧图片格式无效或体积过大。');
    images.artwork = value.artwork;
    // The tracer keeps up to 5500 lines (image-settings.js maxPaths); 8000 leaves room.
    if (!Array.isArray(value.contours) || !value.contours.length || value.contours.length > 8000)
      invalid('线稿缺失或数量无效，请重新导入素材。');
    let points = 0;
    for (const path of value.contours) {
      if (!Array.isArray(path) || path.length < 2) invalid('线稿格式无效，请重新导入素材。');
      points += path.length;
      if (points > 500000) invalid('线稿点数过多，请重新导入素材。');
      for (const point of path)
        if (
          !Array.isArray(point) ||
          point.length !== 2 ||
          !point.every(Number.isFinite) ||
          point[0] < 0 ||
          point[0] > 1536 ||
          point[1] < 0 ||
          point[1] > 1024
        )
          invalid('线稿坐标无效，请重新导入素材。');
    }
    images.contours = value.contours;
  }
  if (value.contourWeights !== undefined) {
    // One contrast rank per contour, used for line width and tone.
    if (
      !images.contours ||
      !Array.isArray(value.contourWeights) ||
      value.contourWeights.length !== images.contours.length ||
      !value.contourWeights.every(weight => Number.isFinite(weight) && weight >= 0 && weight <= 1)
    )
      invalid('线稿增强参数无效，请重新导入素材。');
    images.contourWeights = value.contourWeights;
  }
  if (value.artworkSubtitle !== undefined) {
    if (typeof value.artworkSubtitle !== 'string' || value.artworkSubtitle.length > 60)
      invalid('图片说明不能超过 60 个字符。');
    images.artworkSubtitle = value.artworkSubtitle;
  }
  if (value.introSpeed !== undefined) {
    // Opening speed: 1 = standard (about 7.4 s), 1.6 = quick (about 4.6 s).
    if (!Number.isFinite(value.introSpeed) || value.introSpeed < 1 || value.introSpeed > 2)
      invalid('开场速度必须在 1 到 2 倍之间。');
    images.introSpeed = value.introSpeed;
  }
  if (value.wallpaperStrength !== undefined) {
    if (!Number.isFinite(value.wallpaperStrength) || value.wallpaperStrength < 0 || value.wallpaperStrength > 75)
      invalid('图片亮度必须在 0% 到 75% 之间。');
    images.wallpaperStrength = value.wallpaperStrength;
  }
  return images;
}
