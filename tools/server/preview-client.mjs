// 注入的预览客户端只使用独立形参和浏览器标准接口。
export function previewClient(token) {
  return '(' + installPreview.toString() + ')(' + JSON.stringify(token) + ');';
}
function installPreview(token) {
  const headers = { 'X-Settings-Token': token };
  let revision,
    polling = false;
  function showError(message) {
    let box = document.getElementById('library-load-error');
    if (!box) {
      box = document.createElement('div');
      box.id = 'library-load-error';
      box.setAttribute('role', 'alert');
      Object.assign(box.style, {
        position: 'fixed',
        inset: '0',
        zIndex: '2147483647',
        background: '#080a0b',
        color: '#f0eeee',
        display: 'grid',
        placeContent: 'center',
        gap: '18px',
        padding: '32px',
        font: '16px system-ui',
        textAlign: 'center'
      });
      document.body.append(box);
    }
    const text = document.createElement('p'),
      retry = document.createElement('button');
    text.textContent = message;
    retry.textContent = '重新加载预览';
    retry.onclick = () => location.reload();
    box.replaceChildren(text, retry);
  }
  async function call(path) {
    const response = await fetch(path, { headers, signal: AbortSignal.timeout(20000) });
    let value;
    try {
      value = await response.json();
    } catch {
      throw new Error('预览响应无效，请重新打开设置页。');
    }
    if (!response.ok || value.error) throw new Error(value.error || '素材预览加载失败。');
    return value;
  }
  window.ZL_PRELUDE_WINDOWS_SETTINGS_STORE = {
    load: async () => {
      try {
        const item = new URLSearchParams(location.search).get('item'),
          value = await call('/api/library/selection' + (item ? '?item=' + encodeURIComponent(item) : ''));
        revision = value.revision;
        if (value.images.scene && value.images.scenePlayback?.mode !== 'poster') {
          await window.ZLPreludeWindowsCompatLoader.ensure(value.images.scene.manifest);
        }
        window.ZL_PRELUDE_WINDOWS_SETTINGS = { version: 1, images: value.images, updatedAt: value.updatedAt };
        return value.images;
      } catch (error) {
        showError(error.name === 'TimeoutError' ? '加载素材超时，请重新打开预览。' : error.message);
        throw error;
      }
    }
  };
  setInterval(async () => {
    if (polling || document.hidden || revision === undefined) return;
    polling = true;
    try {
      const state = await call('/api/library');
      if (state.revision !== revision) {
        document.documentElement.style.visibility = 'hidden';
        document.body.replaceChildren();
        location.replace('/index.html?token=' + encodeURIComponent(token));
      }
    } catch (error) {
      showError(error.name === 'TimeoutError' ? '设置服务没有响应，请重新打开设置页。' : error.message);
    } finally {
      polling = false;
    }
  }, 2500);
}
