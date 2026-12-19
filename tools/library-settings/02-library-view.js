// 素材列表：卡片、轮换分组、播放设置控件、刷新、预览、导出、筛选与保存
function createLibrary(services) {
  const {
    token,
    $,
    headers,
    previews,
    rotationLabels,
    imageAccept,
    videoAccept,
    sceneAccept,
    rotationType,
    belongsTo,
    fields,
    same,
    dirty,
    call,
    status,
    media,
    lockControls,
    icon,
    setLabel,
    button,
    clearPrivateViews,
    closePreviews,
    syncDraft
  } = services.model;
  async function decodedPoster(id) {
    const response = await fetch(media(id, 'poster', true), { cache: 'no-store', signal: AbortSignal.timeout(30000) });
    if (!response.ok) {
      if (response.status === 404) return undefined;
      throw new Error('暂时无法读取封面，请稍后重试。');
    }
    if (Number(response.headers.get('Content-Length')) > services.defaults.artworkBytes) return null;
    const blob = await response.blob();
    const image = new Image();
    const url = URL.createObjectURL(blob);
    try {
      image.src = url;
      await image.decode();
    } catch {
      return null;
    } finally {
      URL.revokeObjectURL(url);
    }
    const bytes = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
  }
  function compatibilityNote(item) {
    const text = window.ZLPreludeWindowsCompatLoader.summary(item.compatibility);
    if (!text) return null;
    const details = document.createElement('details'),
      summary = document.createElement('summary'),
      body = document.createElement('p');
    details.className = 'compat-details';
    summary.textContent = '兼容说明';
    body.textContent = text;
    details.append(summary, body);
    return details;
  }
  function kindLabel(item) {
    if (item.kind === 'scene') return item.mime === 'application/x-zl-prelude-windows-scene' ? '场景包' : 'PKG';
    if (item.kind === 'video') return '视频';
    return item.animated ? '动图' : '图片';
  }
  function mediaMeta(item) {
    const width = item.sceneWidth || item.width,
      height = item.sceneHeight || item.height;
    return [width && height ? width + ' × ' + height : '', (item.bytes / 1048576).toFixed(1) + ' MiB']
      .filter(Boolean)
      .join(' · ');
  }
  function optionsLabel(item) {
    return '互动与场景选项';
  }
  function featureChips(item) {
    const chips = [],
      add = (text, kind = '', title = '') => chips.push({ text, kind, title });
    if (item.kind === 'scene') {
      const compatibility =
          item.compatibility && typeof item.compatibility === 'object'
            ? item.compatibility
            : { status: item.compatibility },
        state = compatibility.status || 'supported';
      add(
        state === 'supported'
          ? compatibility.renderer === 'Wallpaper Engine'
            ? '原引擎绘制'
            : '场景兼容'
          : state === 'partial'
            ? '动态兼容'
            : '兼容性未知',
        state === 'supported' ? 'ok' : 'info',
        window.ZLPreludeWindowsCompatLoader.summary(compatibility)
      );
      if (item.particleCount > 0) add('粒子 ' + item.particleCount);
      if (item.effectCount > 0) add('效果 ' + item.effectCount);
      if (state === 'partial' && compatibility.scriptPolicy !== 'sandboxed')
        add(
          '建议重新导入',
          'warn',
          '场景缺少脚本与音频律动数据。请重新导入原始 PKG，以使用作者提供的时钟、昼夜切换或频谱效果。'
        );
      if (item.scriptCount > 0) {
        const sandboxed = compatibility.scriptPolicy === 'sandboxed';
        add(
          sandboxed ? '脚本 ' + item.scriptCount : '脚本未启用',
          sandboxed ? '' : 'warn',
          sandboxed
            ? '时钟、昼夜切换等作者脚本在隔离环境中运行。'
            : '场景缺少脚本数据。请重新导入原始 PKG，以使用作者提供的时钟或昼夜切换效果。'
        );
      }
      if (item.soundCount > 0)
        add(
          compatibility.audioReactive === 'soundtrack' ? '音频律动' : '含音轨',
          '',
          compatibility.audioReactive === 'soundtrack' ? '静音分析场景自带音轨，驱动频谱与律动效果。' : ''
        );
      if (item.propertyCount > 0)
        add('选项 ' + item.propertyCount, 'accent', '作者在 project.json 中提供的场景选项，可在“场景选项”中调整。');
    }
    if (!chips.length) return null;
    const box = document.createElement('div');
    box.className = 'chips';
    for (const chip of chips) {
      const node = document.createElement('span');
      node.className = 'chip' + (chip.kind ? ' ' + chip.kind : '');
      node.textContent = chip.text;
      if (chip.title) node.title = chip.title;
      box.append(node);
    }
    return box;
  }
  function thumbnail(item, browse) {
    const frame = document.createElement('div'),
      img = document.createElement('img'),
      badge = document.createElement('span');
    frame.className = 'media-frame';
    img.decoding = 'async';
    img.loading = 'lazy';
    img.src = media(item.id, item.kind === 'scene' ? 'scene-cover' : 'thumbnail', browse);
    img.alt = item.name;
    if (item.kind === 'scene') img.className = 'scene-cover';
    img.addEventListener(
      'error',
      () => {
        const error = document.createElement('div');
        error.className = 'image-error';
        error.textContent = '缩略图暂时无法读取';
        img.replaceWith(error);
      },
      { once: true }
    );
    badge.className = 'badge';
    badge.textContent = kindLabel(item);
    frame.append(img, badge);
    return frame;
  }
  function menu(entries) {
    const details = document.createElement('details'),
      summary = document.createElement('summary'),
      list = document.createElement('div');
    details.className = 'menu';
    summary.title = '更多操作';
    summary.setAttribute('aria-label', '更多操作');
    summary.append(icon('more'));
    list.className = 'menu-items';
    for (const [text, fn, iconName, kind] of entries)
      list.append(
        button(
          text,
          () => {
            details.open = false;
            return fn();
          },
          kind || '',
          iconName
        )
      );
    details.append(summary, list);
    return details;
  }
  function emptyNote(text) {
    const note = document.createElement('div');
    note.className = 'empty-note';
    const body = document.createElement('span');
    body.textContent = text;
    note.append(icon('box'), body);
    return note;
  }
  function needsCheck(item) {
    return !!(item.unavailable || item.needsRecheck);
  }
  function addRecheck(item, body, view, actions) {
    // 固定选材与预览不写清单，即使还没有失败标记，也要能在卡片上主动检查。
    const blocked = needsCheck(item);
    if (!blocked && view === 'rotation') return;
    if (blocked) {
      const hint = document.createElement('p');
      hint.className = 'hint';
      hint.textContent = item.needsRecheck
        ? '校验未通过。修复原件、封面或场景文件后请重新检查。'
        : view !== 'rotation'
          ? '暂时无法读取。请恢复文件后重新检查。'
          : item.enabled
            ? '暂时不可用，轮换时会重试。'
            : '已停用，上次读取失败。';
      body.append(hint);
    }
    const report = (message, error = false) => {
      if (view === 'picker' && $('picker').open) $('picker-status').textContent = message;
      else status(message, error);
    };
    actions.append(
      button(
        '重新检查',
        () =>
          mutate(async () => {
            report('正在检查原件、封面和场景文件…');
            const posterDigest = await decodedPoster(item.id);
            const result = await call('library/recheck', { id: item.id, posterDigest }, { timeout: 180000 });
            // 缩略图首次加载失败后会被提示文字替换。文件恢复时清单版本可能没变。
            const card = $('fixed-card');
            if (result.available && item.id === services.model.draft.fixedId && card.querySelector('.image-error'))
              delete card.dataset.key;
            if (result.restoredFixedId && result.state) {
              // 只有复检引发的固定选择变化可以自动合并。其它窗口的改动仍走冲突检查。
              const model = services.model;
              if (
                model.base?.fixedId === item.id &&
                same(fields(result.state), { ...model.base, fixedId: result.restoredFixedId })
              ) {
                if (model.draft.fixedId === item.id) model.draft.fixedId = result.restoredFixedId;
                model.base = { ...model.base, fixedId: result.restoredFixedId };
              }
            }
            await refreshAfterRecheck();
            if (result.restoredFixedId && services.model.state.fixedId === result.restoredFixedId) {
              report('校验未通过，已恢复上一个可用的固定背景。修复后可在素材库重新检查并选用。', true);
              return;
            }
            const success = blocked ? '已恢复读取。' : '校验通过，素材可用。';
            report(result.available ? success : '校验未通过，请检查原件、封面和场景文件。', !result.available);
          }).catch(e => report(e.message, true)),
        blocked ? 'small' : 'small ghost',
        'refresh'
      )
    );
  }
  async function refreshAfterRecheck() {
    // 复检会改变清单版本。重新取得浏览授权，同时保留未保存的模式、选择和表单。
    await refresh();
    const { mode, fixedId } = services.model.draft;
    if ($('picker').open) {
      const grid = $('picker-grid'),
        scroll = grid.scrollTop;
      await loadGrid('picker-grid', true);
      grid.scrollTop = scroll;
    } else if (mode === 'rotation') {
      await loadGrid('rotation-grid');
      return;
    } else if (fixedId && fixedId !== services.model.state.fixedId) {
      const data = await call('library?items=1');
      services.model.items = data.items || [];
      services.model.browseToken = data.browseToken;
    }
    if (mode === 'fixed' && fixedId !== services.model.state.fixedId) fixedCard();
  }
  function fixedCard() {
    const box = $('fixed-card'),
      item =
        services.model.state.current?.id === services.model.draft.fixedId
          ? services.model.state.current
          : services.model.items.find(x => x.id === services.model.draft.fixedId);
    services.effects.showWallpaperEffects(item);
    const key = item
      ? JSON.stringify([
          item.id,
          item.name,
          item.bytes,
          item.compatibility,
          item.propertyCount,
          item.scriptCount,
          item.unavailable,
          item.needsRecheck,
          media(item.id, item.kind === 'scene' ? 'scene-cover' : 'thumbnail', item.id !== services.model.state.fixedId)
        ])
      : String(services.model.draft.fixedId || 'blank');
    if (box.dataset.key === key) return;
    box.dataset.key = key;
    box.replaceChildren();
    if (item) {
      const info = document.createElement('div'),
        heading = document.createElement('h3'),
        meta = document.createElement('p');
      info.className = 'fixed-info';
      heading.textContent = item.name;
      meta.className = 'meta';
      meta.textContent = kindLabel(item) + ' · ' + mediaMeta(item);
      info.append(heading, meta);
      const actions = document.createElement('div');
      actions.className = 'actions';
      addRecheck(item, info, 'fixed', actions);
      const chips = featureChips(item);
      if (chips) info.append(chips);
      if (item.kind === 'scene') {
        const note = compatibilityNote(item);
        if (note) info.append(note);
        actions.append(
          button('互动预览', () => preview(item.id, true), 'small', 'eye'),
          button(optionsLabel(item), () => services.dialog.openSceneOptions(item), 'small', 'sliders'),
          button('在原引擎窗口预览', () => services.dialog.openNativeWindow(item), 'small', 'play'),
          button('导出场景包', () => exportScene(item), 'small ghost', 'download')
        );
      } else if (item.kind === 'video') {
        actions.append(button('在原引擎窗口预览', () => services.dialog.openNativeWindow(item), 'small', 'play'));
      }
      info.append(actions);
      box.append(thumbnail(item, item.id !== services.model.state.fixedId), info);
    } else {
      const empty = document.createElement('div'),
        info = document.createElement('div'),
        text = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = '黑底';
      info.className = 'fixed-info';
      text.className = 'hint';
      text.textContent = services.model.draft.fixedId
        ? '选定素材不可用，请重新选择素材并保存。'
        : '尚未选定固定素材。启动时保持黑底，不会从素材库自动挑选。也可以直接把素材拖到这个页面。';
      info.append(text);
      box.append(empty, info);
    }
  }
  function groupCounts(type) {
    const counts = services.model.state.rotationCounts?.[type];
    if (counts) return counts;
    const group = services.model.items.filter(item => belongsTo(item, type));
    return { total: group.length, enabled: group.filter(item => item.enabled && !needsCheck(item)).length };
  }
  function renderRotation() {
    const type = services.model.draft.rotationType,
      mixed = type === 'mixed',
      counts = groupCounts(type);
    for (const node of document.querySelectorAll('[data-rotation-type]'))
      node.setAttribute('aria-pressed', String(node.dataset.rotationType === type));
    for (const node of document.querySelectorAll('[data-count-for]')) {
      const value = groupCounts(node.dataset.countFor);
      node.textContent = value.enabled + '/' + value.total;
    }
    $('library-count').textContent = counts.enabled + ' / ' + counts.total + ' 个参与轮换';
    $('rotation-toolbar').hidden = mixed;
    // The workshop holds scenes and videos, no pictures.
    $('import-workshop').hidden = type === 'image';
    $('rotation-grid').hidden = mixed;
    $('rotation-mixed-summary').hidden = !mixed;
    $('rotation-hint').hidden = mixed;
    $('scene-settings').hidden = services.model.draft.mode === 'rotation' && type !== 'scene' && type !== 'mixed';
    if (mixed) {
      const images = groupCounts('image'),
        videos = groupCounts('video'),
        scenes = groupCounts('scene');
      const pending = Math.max(0, (services.model.state.enabledCount || 0) - counts.enabled);
      $('mixed-count').textContent =
        '当前可用 ' +
        images.enabled +
        ' 张图片、' +
        videos.enabled +
        ' 个视频和 ' +
        scenes.enabled +
        ' 个 PKG 场景，共 ' +
        counts.enabled +
        ' 个素材。' +
        (pending ? '另有 ' + pending + ' 个已启用的素材暂时不可用，可到相应分类重新检查。' : '');
    } else {
      setLabel(
        $('import-many'),
        type === 'image' ? '批量添加图片' : type === 'video' ? '批量添加视频' : '批量添加 PKG'
      );
      $('rotation-hint').textContent =
        type === 'image'
          ? '只轮换本组已启用的图片（含 GIF / APNG 动态图）。可直接把文件或文件夹拖到页面上。切换类型后，保存设置生效。'
          : type === 'video'
            ? '只轮换本组已启用的视频。可导入 MP4、M4V、WebM、MOV、OGV / Ogg，建议 H.264 或 VP8 / VP9 编码。切换类型后，保存设置生效。'
            : '只轮换本组已启用的 PKG / .zl-prelude-windows-scene。推荐用“添加文件夹”或直接拖入创意工坊壁纸文件夹，会自动带上同目录的 project.json；单独导入 .pkg 时也会在本机 Steam 创意工坊中查找对应项目。';
      $('many-files').accept = type === 'image' ? imageAccept : type === 'video' ? videoAccept : sceneAccept;
      $('folder-files').accept = $('many-files').accept;
    }
  }
  function syncRange(node) {
    const min = Number(node.min) || 0,
      max = Number(node.max) || 100,
      value = Number(node.value);
    node.style.setProperty('--fill', (max > min ? ((value - min) / (max - min)) * 100 : 0) + '%');
  }
  function syncSegments() {
    for (const group of document.querySelectorAll('.segmented[data-for]')) {
      const select = $(group.dataset.for);
      for (const node of group.children) node.setAttribute('aria-checked', String(node.dataset.value === select.value));
    }
  }
  function segmented(id) {
    const select = $(id),
      group = document.createElement('div');
    group.className = 'segmented';
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', select.getAttribute('aria-label') || '');
    group.dataset.for = id;
    for (const option of select.options) {
      const node = document.createElement('button');
      node.type = 'button';
      node.setAttribute('role', 'radio');
      node.dataset.value = option.value;
      node.textContent = option.dataset.short || option.textContent;
      node.title = option.textContent;
      node.addEventListener('click', () => {
        if (select.disabled || select.value === option.value) return;
        select.value = option.value;
        select.dispatchEvent(new Event('input', { bubbles: true }));
        syncSegments();
      });
      group.append(node);
    }
    select.classList.add('visually-hidden');
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');
    select.after(group);
  }
  function updateDirty() {
    const value = dirty();
    $('dirty-chip').hidden = !value;
    document.body.classList.toggle('dirty', value);
  }
  function render({ form = true } = {}) {
    $('active-mode').textContent =
      services.model.state.mode === 'rotation'
        ? '当前：' + rotationLabels[rotationType(services.model.state.rotationType)]
        : '当前：固定模式';
    if (form) {
      for (const input of document.querySelectorAll('[name=mode]'))
        input.checked = input.value === services.model.draft.mode;
      $('order').value = services.model.draft.order;
      $('background-fit').value = services.model.draft.backgroundFit;
      $('intro-speed').value = String(services.model.draft.introSpeed ?? 1);
      $('subtitle').value = services.model.draft.artworkSubtitle;
      $('strength').value = services.model.draft.wallpaperStrength;
      $('strength-value').textContent = services.model.draft.wallpaperStrength + '%';
      const scene = services.model.draft.scenePlayback;
      $('scene-mode').value = scene.mode;
      $('scene-quality').value = scene.quality;
      $('scene-fps').value = scene.fps;
      $('scene-scripts').checked = scene.sceneScripts !== false;
      $('scene-audio').checked = scene.sceneAudio !== false;
      $('scene-sound').checked = scene.sceneSound === true;
      $('scene-volume').value = Math.round((Number.isFinite(scene.sceneVolume) ? scene.sceneVolume : 0.4) * 100);
      $('scene-volume-value').textContent = $('scene-volume').value + '%';
      $('scene-volume-field').hidden = !$('scene-sound').checked;
    }
    $('fixed-panel').hidden = services.model.draft.mode !== 'fixed';
    $('rotation-panel').hidden = services.model.draft.mode !== 'rotation';
    renderRotation();
    if (services.model.draft.mode === 'fixed') fixedCard();
    else services.effects.showWallpaperEffects(services.effects.rotationEffectItem);
    for (const node of document.querySelectorAll('input[type=range]')) syncRange(node);
    syncSegments();
    updateDirty();
    lockControls();
  }
  function acceptState(next, { reset = false } = {}) {
    const keepDraft = !reset && dirty();
    if (
      keepDraft &&
      services.model.state?.current?.id === services.model.draft.fixedId &&
      !services.model.items.some(item => item.id === services.model.draft.fixedId)
    )
      services.model.items.push(services.model.state.current);
    services.model.state = next;
    if (!keepDraft) {
      services.model.draft = fields(next);
      services.model.base = { ...services.model.draft };
      services.model.baseRevision = next.revision;
      services.model.conflict = false;
    } else if (same(fields(next), services.model.base)) {
      services.model.baseRevision = next.revision;
      services.model.conflict = false;
    } else services.model.conflict = true;
    render({ form: !keepDraft });
  }
  async function refresh({ reset = false } = {}) {
    syncDraft();
    acceptState(await call('library'), { reset });
  }
  async function preview(id, interactive = false, scene = interactive) {
    syncDraft();
    if (services.model.busy || services.model.saving) return;
    if (dirty() || services.model.conflict) {
      status('有未保存的设置，请先保存（包括轮换类型、顺序和画面设置），再预览。', true);
      return;
    }
    const url =
      (interactive ? '/tools/scene-preview.html' : '/index.html') +
      '?token=' +
      encodeURIComponent(token) +
      (id ? '&item=' + encodeURIComponent(id) : '');
    // Open a blank tab during the click, so its async local check does not
    // lose the browser activation. Do not load scene content before approval.
    const popup = window.open(scene ? 'about:blank' : url, '_blank', 'width=1100,height=820');
    if (!popup) {
      status('浏览器阻止了预览窗口，请允许此本地页面打开弹窗。', true);
      return;
    }
    previews.add(popup);
    if (scene) {
      try {
        await call('library/scene/access', undefined, { timeout: 5000 });
        if (popup.closed) return;
        syncDraft();
        if (services.model.busy || services.model.saving || dirty() || services.model.conflict)
          throw new Error('设置已变化，请保存后重新打开预览。');
        popup.location.replace(url);
      } catch (error) {
        previews.delete(popup);
        popup.close();
        status(error.message, true);
        return;
      }
    }
    status('已打开' + (interactive ? '互动场景' : '动画') + '预览，轮换次数不变。');
  }
  async function exportScene(item) {
    await mutate(async () => {
      status('正在验证资源并导出场景包…');
      const response = await fetch('/api/library/scene/export', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: item.id,
          revision: services.model.state.revision,
          browseToken: services.model.browseToken
        }),
        signal: AbortSignal.timeout(120000)
      });
      if (!response.ok) {
        let value;
        try {
          value = await response.json();
        } catch {}
        throw new Error(value?.error || '场景包导出失败，请重试。');
      }
      const blob = await response.blob(),
        url = URL.createObjectURL(blob),
        link = document.createElement('a');
      link.href = url;
      const filename = response.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
      link.download = filename ? decodeURIComponent(filename) : 'scene.zl-prelude-windows-scene';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      status('场景包已导出，可通过相同入口重新导入。未保存设置保持不变。');
    });
  }
  async function loadGrid(target, selecting = false) {
    if (selecting) $('picker-status').textContent = '选定后，保存设置才会生效。';
    const generation = ++services.model.requestGeneration,
      type = services.model.draft.rotationType,
      grid = $(target);
    grid.replaceChildren();
    // Mixed rotation consumes the three groups on the server. Do not fetch the
    // library list or create hidden cards / thumbnail requests for this view.
    if (!selecting && (services.model.draft.mode !== 'rotation' || type === 'mixed')) {
      renderRotation();
      return;
    }
    const data = await call('library?items=1');
    if (
      generation !== services.model.requestGeneration ||
      (!selecting && (services.model.draft.mode !== 'rotation' || services.model.draft.rotationType !== type)) ||
      (selecting && !$('picker').open)
    )
      return;
    services.model.items = data.items || [];
    services.model.browseToken = data.browseToken;
    const visibleItems = selecting ? services.model.items : services.model.items.filter(item => belongsTo(item, type));
    renderRotation();
    if (!visibleItems.length) {
      grid.append(
        emptyNote(
          selecting
            ? '素材库还是空的，先添加图片、视频或互动场景。'
            : type === 'image'
              ? '图片库还是空的。添加或拖入图片后即可参与轮换。'
              : type === 'video'
                ? '视频库还是空的。添加或拖入视频后即可参与轮换。'
                : 'PKG 场景库还是空的。添加 .pkg、.zl-prelude-windows-scene，或拖入整个创意工坊壁纸文件夹。'
        )
      );
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const item of visibleItems) {
      const tile = document.createElement('article'),
        frame = thumbnail(item, true),
        body = document.createElement('div'),
        title = document.createElement('h3'),
        meta = document.createElement('p'),
        actions = document.createElement('div');
      tile.className = 'tile' + (!selecting && !item.enabled ? ' disabled' : '');
      tile.dataset.kind = item.kind;
      tile.dataset.itemId = item.id;
      tile.dataset.name = String(item.name).toLowerCase();
      body.className = 'tile-body';
      title.textContent = item.name;
      title.title = item.name;
      meta.className = 'meta';
      meta.textContent = mediaMeta(item);
      actions.className = 'tile-actions';
      body.append(title, meta);
      if (!selecting) addRecheck(item, body, 'rotation', actions);
      const chips = featureChips(item);
      if (chips) body.append(chips);
      const note = compatibilityNote(item);
      if (note) body.append(note);
      if (selecting) {
        if (!needsCheck(item))
          actions.append(
            button(
              '选为固定素材',
              () => {
                syncDraft();
                services.model.draft.fixedId = item.id;
                fixedCard();
                $('picker').close();
                $('picker-grid').replaceChildren();
                ++services.model.requestGeneration;
                updateDirty();
                status('已选择固定素材，点击“保存设置”生效。');
              },
              'small accent',
              'check'
            )
          );
        addRecheck(item, body, 'picker', actions);
      } else {
        const toggle = document.createElement('label'),
          check = document.createElement('input');
        toggle.className = 'tile-switch';
        toggle.title = '参与轮换';
        check.type = 'checkbox';
        check.className = 'switch';
        check.checked = item.enabled;
        check.setAttribute('aria-label', '参与轮换：' + item.name);
        check.addEventListener('change', () =>
          mutate(async () => {
            try {
              await call('library/enabled', { id: item.id, enabled: check.checked });
              await refresh();
              await loadGrid('rotation-grid');
            } catch (e) {
              check.checked = !check.checked;
              throw e;
            }
          }).catch(e => status(e.message, true))
        );
        toggle.append(document.createTextNode('轮换'), check);
        frame.append(toggle);
        if (item.kind === 'scene')
          actions.append(
            button('预览', () => preview(item.id, true), 'small', 'eye'),
            button(optionsLabel(item), () => services.dialog.openSceneOptions(item), 'small', 'sliders')
          );
        else actions.append(button('预览', () => preview(item.id), 'small', 'play'));
        const spacer = document.createElement('span');
        spacer.className = 'spacer';
        actions.append(spacer);
        const entries =
          item.kind === 'scene'
            ? [
                ['预览开场动画', () => preview(item.id, false, true), 'play'],
                ['导出场景包', () => exportScene(item), 'download']
              ]
            : [];
        if (item.kind === 'scene' || item.kind === 'video')
          entries.push(['在原引擎窗口预览', () => services.dialog.openNativeWindow(item), 'play']);
        entries.push([
          '移除',
          async () => {
            if (!confirm('从素材库移除此素材？文件会移到动画文件夹上一级的“待删除\\素材库”，可以恢复。')) return;
            await mutate(async () => {
              await call('library/remove', { id: item.id });
              if (services.model.draft.fixedId === item.id) {
                services.model.draft.fixedId = null;
                if (services.model.base.fixedId === item.id) services.model.base.fixedId = null;
              }
              await refresh();
              await loadGrid('rotation-grid');
              status('素材已移入“待删除”。');
            });
          },
          'trash',
          'danger'
        ]);
        actions.append(menu(entries));
      }
      body.append(actions);
      tile.append(frame, body);
      fragment.append(tile);
    }
    grid.append(fragment);
    if (!selecting) applySearch();
    lockControls();
  }
  function applySearch() {
    const query = $('library-search').value.trim().toLowerCase(),
      grid = $('rotation-grid');
    let shown = 0;
    for (const tile of grid.querySelectorAll('.tile')) {
      const match = !query || tile.dataset.name.includes(query);
      tile.hidden = !match;
      if (match) shown++;
    }
    grid.querySelector('.search-empty')?.remove();
    if (query && !shown && grid.querySelector('.tile')) {
      const note = emptyNote('没有名称包含“' + query + '”的素材。');
      note.classList.add('search-empty');
      grid.append(note);
    }
  }
  async function setVisibleEnabled(enabled) {
    const ids = [...$('rotation-grid').querySelectorAll('.tile:not([hidden])')]
      .map(tile => tile.dataset.itemId)
      .filter(id => {
        const item = services.model.items.find(item => item.id === id);
        return item && item.enabled !== enabled;
      });
    if (!ids.length) {
      status(enabled ? '可见素材均已启用。' : '可见素材都已停用。');
      return;
    }
    await mutate(async () => {
      await call('library/enabled', { ids, enabled });
      await refresh();
      await loadGrid('rotation-grid');
      status((enabled ? '已启用 ' : '已停用 ') + ids.length + ' 个素材。');
    });
  }
  async function mutate(action) {
    if (services.model.busy || services.model.saving) return;
    syncDraft();
    services.model.saving = true;
    lockControls();
    try {
      return await action();
    } finally {
      services.model.saving = false;
      lockControls();
    }
  }
  async function save() {
    await mutate(async () => {
      closePreviews();
      const value = await call('library', { ...services.model.draft, revision: services.model.baseRevision });
      clearPrivateViews();
      acceptState(value.state, { reset: true });
      if (services.model.draft.mode === 'rotation') await loadGrid('rotation-grid');
      status(value.liveError || value.liveNotice || '设置已保存。', !!value.liveError);
    });
  }
  return {
    fixedCard,
    syncRange,
    syncSegments,
    segmented,
    updateDirty,
    render,
    acceptState,
    refresh,
    preview,
    loadGrid,
    applySearch,
    setVisibleEnabled,
    mutate,
    save
  };
}
