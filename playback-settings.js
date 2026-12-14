/* Playback only. The media editor loads image-settings.js for importing/tracing. */
(function (scope) {
  'use strict';
  async function load() {
    if (scope.ZL_PRELUDE_WINDOWS_SETTINGS?.images?._libraryManaged)
      return { ...scope.ZL_PRELUDE_WINDOWS_SETTINGS.images };
    if (scope.ZL_PRELUDE_WINDOWS_SETTINGS_STORE) {
      const images = await scope.ZL_PRELUDE_WINDOWS_SETTINGS_STORE.load();
      if (images?._libraryManaged) return images;
    }
    return { _libraryManaged: true, _libraryBlank: true };
  }
  async function save() {
    throw new Error('请使用“修改图片配置.bat”管理固定素材和轮换模式。');
  }
  scope.imageSettings = { load, save };
})(typeof window === 'undefined' ? globalThis : window);
