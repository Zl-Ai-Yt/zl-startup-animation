// 设置页和 Node 使用同一份默认值。场景音频与交互强度均使用同一套配置字段。
// @ts-check
(function (scope) {
  const playback = Object.freeze({
    mode: 'interactive',
    quality: '1080p',
    fps: 30,
    pointerMove: true,
    pointerClick: false,
    interactionStrength: 1,
    sceneScripts: true,
    sceneAudio: true,
    sceneSound: false,
    sceneVolume: 0.4
  });

  const defaults = Object.freeze({
    playback,
    background: Object.freeze({
      backgroundFit: 'cover',
      wallpaperStrength: 42,
      artworkSubtitle: '欢迎你的到来',
      introSpeed: 1
    }),
    mediaBytes: 1024 * 1024 * 1024,
    artworkBytes: 96 * 1024 * 1024,
    quality: Object.freeze(['auto', '720p', '1080p', '4k']),
    fps: Object.freeze([0, 30, 60]),
    nativeProfile: 'wallpaper-engine-native-v1'
  });
  if (typeof module !== 'undefined') module.exports = defaults;
  else Object.assign(scope, { ZLPreludeWindowsDefaults: defaults });
})(globalThis);
