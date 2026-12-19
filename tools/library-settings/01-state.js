// 页面状态与基础工具：会话令牌、请求、状态提示、图标、按钮、草稿同步
function createModel(services) {
  const token = new URLSearchParams(location.search).get('token'),
    $ = id => document.getElementById(id),
    headers = { 'X-Settings-Token': token };
  const previews = new Set(),
    mimeByExt = {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      apng: 'image/png',
      webp: 'image/webp',
      gif: 'image/gif',
      mp4: 'video/mp4',
      m4v: 'video/mp4',
      webm: 'video/webm',
      mov: 'video/quicktime',
      ogv: 'video/ogg',
      ogg: 'video/ogg',
      pkg: 'application/x-wallpaper-engine-pkg',
      'zl-prelude-windows-scene': 'application/x-zl-prelude-windows-scene'
    };
  const { playback: sceneDefaults, mediaBytes: MAX_MEDIA_BYTES, background } = services.defaults;
  const rotationLabels = { image: '图片轮换', video: '视频轮换', scene: 'PKG 轮换', mixed: '混合轮换' },
    imageAccept = 'image/jpeg,image/png,image/webp,image/gif,.apng',
    videoAccept = '.mp4,.m4v,.webm,.mov,.ogv,.ogg',
    sceneAccept = '.pkg,.zl-prelude-windows-scene,.json';
  const rotationType = value => (Object.hasOwn(rotationLabels, value) ? value : 'mixed');
  const belongsTo = (item, type) =>
    type === 'mixed' ? ['image', 'video', 'scene'].includes(item.kind) : item.kind === type;
  let state,
    draft,
    base,
    baseRevision,
    items = [],
    browseToken = '',
    busy = false,
    saving = false,
    requestGeneration = 0,
    importController,
    pollTimer,
    polling = false,
    lastPing = 0,
    conflict = false;
  const abortError = () => new DOMException('已取消导入。', 'AbortError');
  const fields = value => ({
    mode: value.mode,
    fixedId: value.fixedId ?? null,
    order: value.order || 'random',
    rotationType: rotationType(value.rotationType),
    backgroundFit: value.backgroundFit || background.backgroundFit,
    wallpaperStrength: value.wallpaperStrength ?? background.wallpaperStrength,
    artworkSubtitle: value.artworkSubtitle || '',
    introSpeed: value.introSpeed ?? background.introSpeed,
    scenePlayback: { ...sceneDefaults, ...value.scenePlayback }
  });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b),
    dirty = () => !!draft && !same(draft, base);
  let lastSync = 0;
  async function watchSync(id, dialog) {
    const ticket = ++lastSync;
    function show(message) {
      for (const node of [$('sync-status'), dialog && dialog === options && $('options-sync-status')]) {
        if (node) {
          node.textContent = message;
          node.hidden = !message;
        }
      }
    }
    show('正在同步到已打开的窗口…');
    try {
      for (let attempt = 0; attempt < 80; attempt++) {
        await new Promise(resolve => setTimeout(resolve, Math.min(1500, 350 + attempt * 200)));
        if (lastSync !== ticket) return;
        const result = await call('library/sync?id=' + encodeURIComponent(id), undefined, { timeout: 5000 });
        if (lastSync !== ticket) return;
        if (result.livePending) continue;
        show(
          result.liveError ||
            (result.superseded
              ? '有更新的设置正在同步。'
              : result.liveApplied
                ? '已同步到已打开的窗口。'
                : '下次启动会使用新设置。')
        );
        return;
      }
    } catch {}
    if (lastSync === ticket) show('设置已保存。暂时无法确认窗口同步结果。');
  }
  async function verifySave(body) {
    ++lastSync;
    const node = typeof document !== 'undefined' && $('sync-status');
    if (node) node.hidden = true;
    const current = await call('library', undefined, { timeout: 5000 }).catch(() => null);
    if (
      current &&
      Number.isSafeInteger(body.revision) &&
      current.revision === body.revision + 1 &&
      same(fields(current), fields({ ...current, ...body }))
    ) {
      return { state: current, liveNotice: '已回读确认设置已保存。暂时无法确认窗口同步结果。' };
    }
    throw new Error('未能确认保存结果，草稿已保留。请先核对已保存设置。');
  }
  async function call(path, body, { signal, timeout = 15000 } = {}) {
    const controller = new AbortController();
    let expired = false;
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) controller.abort();
    const timer = setTimeout(() => {
      expired = true;
      controller.abort();
    }, timeout);
    try {
      const response = await fetch('/api/' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal
      });
      let value;
      try {
        value = await response.json();
      } catch {
        throw new Error('设置程序返回了无法读取的结果，请重新打开设置页。');
      }
      if (!response.ok) {
        const error = new Error(value.error || (response.status === 413 ? '素材过大。' : '操作失败，请重试。'));
        error.code = value.code;
        error.status = response.status;
        throw error;
      }
      if (path === 'library' && body && !Number.isSafeInteger(value?.state?.revision)) return verifySave(body);
      if (body !== undefined && typeof document !== 'undefined' && value?.livePending && value.syncId)
        void watchSync(value.syncId, path === 'library/scene/properties' ? options : null);
      return value;
    } catch (error) {
      if (!signal?.aborted && !error.status && path === 'library' && body) return verifySave(body);
      if (expired) throw new Error('本机设置程序响应超时，请重试；若反复出现，请重新运行“修改图片配置.bat”。');
      if (signal?.aborted) throw abortError();
      if (error instanceof TypeError) throw new Error('无法连接本机设置程序，请重新运行“修改图片配置.bat”。');
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }
  function status(text, error = false) {
    $('status').textContent = text;
    $('status').classList.toggle('error', error);
  }
  function media(id, part = 'thumbnail', browse = false) {
    return (
      '/library-media/' +
      encodeURIComponent(id) +
      '/' +
      part +
      '?token=' +
      encodeURIComponent(token) +
      (browse && browseToken ? '&browse=' + encodeURIComponent(browseToken) : '')
    );
  }
  function lockControls() {
    for (const node of document.querySelectorAll('button,input,select'))
      if (node.id !== 'cancel-import' && node.id !== 'scene-audio' && !node.id?.startsWith('updates-'))
        node.disabled = (node.id !== 'reload' && !state) || busy || saving;
    $('cancel-import').disabled = !busy || !importController || importController.signal.aborted;
    services.properties.updateOptionStates();
  }
  const ICONS = {
    pin: 'M12 17v5M9 3h6l-1 6 3 3v2H7v-2l3-3z',
    repeat: 'M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3',
    grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
    upload: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12',
    folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
    image: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM3 16l5-5 4 4 3-3 6 6M15.5 9h.01',
    video: 'M4 6h11a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1zM16 10.5l5-3v9l-5-3',
    layers: 'M12 3l9 5-9 5-9-5zM3 12.5l9 5 9-5M3 17l9 5 9-5',
    shuffle: 'M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5',
    search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4',
    check: 'M20 6L9 17l-5-5',
    refresh: 'M21 4v6h-6M3 20v-6h6M5.5 9a8 8 0 0 1 13.2-3L21 10M3 14l2.3 4a8 8 0 0 0 13.2-3',
    play: 'M7 4.5v15l12-7.5z',
    save: 'M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2zM17 21v-7H7v7M7 3v4h8',
    close: 'M18 6L6 18M6 6l12 12',
    sliders: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6',
    eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
    download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
    trash: 'M3 6h18M8 6V4h8v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6',
    more: 'M5 12h.01M12 12h.01M19 12h.01',
    file: 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6',
    reset: 'M3 12a9 9 0 1 0 2.6-6.4L3 8M3 3v5h5',
    box: 'M3 7l9-4 9 4-9 4zM3 7v10l9 4 9-4V7M12 11v10'
  };
  let options = null;
  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg',
      svg = document.createElementNS(ns, 'svg'),
      path = document.createElementNS(ns, 'path');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    path.setAttribute('d', ICONS[name] || '');
    if (name === 'play') svg.style.fill = 'currentColor';
    if (name === 'more') svg.style.strokeWidth = '3.2';
    svg.append(path);
    return svg;
  }
  function setLabel(node, text) {
    const last = node.lastChild;
    if (last?.nodeType === Node.TEXT_NODE) last.textContent = text;
    else node.append(document.createTextNode(text));
  }
  function button(text, fn, kind = '', iconName) {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = kind;
    if (iconName) node.append(icon(iconName));
    node.append(document.createTextNode(text));
    node.disabled = busy || saving;
    node.addEventListener('click', () => {
      if (busy || saving) return;
      Promise.resolve()
        .then(fn)
        .catch(e => status(e.message, true));
    });
    return node;
  }
  function clearPrivateViews() {
    ++requestGeneration;
    $('rotation-grid').replaceChildren();
    $('picker-grid').replaceChildren();
    $('picker').close();
    items = [];
    browseToken = '';
  }
  function closePreviews() {
    for (const preview of previews) {
      try {
        preview.document.body.replaceChildren();
        preview.close();
      } catch {}
    }
    previews.clear();
  }
  function syncDraft() {
    if (!draft) return;
    draft.backgroundFit = $('background-fit').value;
    draft.introSpeed = Number($('intro-speed').value) || 1;
    draft.artworkSubtitle = $('subtitle').value;
    draft.wallpaperStrength = Number($('strength').value);
    draft.order = $('order').value;
    draft.scenePlayback = {
      ...draft.scenePlayback,
      mode: $('scene-mode').value,
      quality: $('scene-quality').value,
      fps: Number($('scene-fps').value),
      sceneScripts: $('scene-scripts').checked,
      sceneSound: $('scene-sound').checked,
      sceneVolume: Number($('scene-volume').value) / 100
    };
  }
  return {
    token,
    $,
    headers,
    previews,
    mimeByExt,
    rotationLabels,
    imageAccept,
    videoAccept,
    sceneAccept,
    MAX_MEDIA_BYTES,
    rotationType,
    belongsTo,
    get state() {
      return state;
    },
    set state(value) {
      state = value;
    },
    get draft() {
      return draft;
    },
    set draft(value) {
      draft = value;
    },
    get base() {
      return base;
    },
    set base(value) {
      base = value;
    },
    get baseRevision() {
      return baseRevision;
    },
    set baseRevision(value) {
      baseRevision = value;
    },
    get items() {
      return items;
    },
    set items(value) {
      items = value;
    },
    get browseToken() {
      return browseToken;
    },
    set browseToken(value) {
      browseToken = value;
    },
    get busy() {
      return busy;
    },
    set busy(value) {
      busy = value;
    },
    get saving() {
      return saving;
    },
    set saving(value) {
      saving = value;
    },
    get requestGeneration() {
      return requestGeneration;
    },
    set requestGeneration(value) {
      requestGeneration = value;
    },
    get importController() {
      return importController;
    },
    set importController(value) {
      importController = value;
    },
    get pollTimer() {
      return pollTimer;
    },
    set pollTimer(value) {
      pollTimer = value;
    },
    get polling() {
      return polling;
    },
    set polling(value) {
      polling = value;
    },
    get lastPing() {
      return lastPing;
    },
    set lastPing(value) {
      lastPing = value;
    },
    get conflict() {
      return conflict;
    },
    set conflict(value) {
      conflict = value;
    },
    abortError,
    fields,
    same,
    dirty,
    call,
    status,
    media,
    lockControls,
    get options() {
      return options;
    },
    set options(value) {
      options = value;
    },
    icon,
    setLabel,
    button,
    clearPrivateViews,
    closePreviews,
    syncDraft
  };
}
