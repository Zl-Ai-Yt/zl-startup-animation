/* The player for a scene: every scene is drawn by the original engine (native-scene-playback.js). */
(() => {
  'use strict';
  const aborted = () => new DOMException('已取消场景准备。', 'AbortError');
  async function ensure(manifest, { signal } = {}) {
    if (signal?.aborted) throw aborted();
    if (manifest?.rendererProfile !== 'wallpaper-engine-native-v1') return {};
    if (!window.ZLPreludeWindowsNativeScene) throw new Error('原版画面播放器未加载。');
    return { createPlayer: window.ZLPreludeWindowsNativeScene.createNativeScenePlayer };
  }
  function summary(compatibility) {
    if (!compatibility || compatibility.status === 'supported') return '';
    const issues = Array.isArray(compatibility.issues) ? compatibility.issues : [];
    return [
      ...new Set(
        issues
          .map(issue => (typeof issue === 'string' ? issue : issue.message || issue.label || issue.code))
          .filter(Boolean)
          .map(value => value.replace(/[。；;\s]+$/, ''))
      )
    ].join('；');
  }
  window.ZLPreludeWindowsCompatLoader = { ensure, summary };
})();
