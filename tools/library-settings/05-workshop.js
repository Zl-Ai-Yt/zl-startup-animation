// 创意工坊：列出本机订阅、挑选并导入
function createWorkshop(services) {
  const { token, $, mimeByExt, MAX_MEDIA_BYTES, call, status, lockControls, setLabel, syncDraft } = services.model;
  const { importFiles } = services.imports;
  // ---- Import from the Wallpaper Engine workshop folder on this computer ---------------------
  // The settings program lists the folder Steam downloads subscriptions to; a chosen item goes
  // through the same import as a file picked by hand (its project.json travels with it).
  let workshopItems = [],
    sceneIssue = '',
    workshopFixed = false,
    workshopLoad = 0;
  const workshopPicked = new Set();
  const workshopMedia = (id, part) =>
    '/workshop-media/' + encodeURIComponent(id) + '/' + part + '?token=' + encodeURIComponent(token);
  const megabytes = bytes =>
    bytes >= 1048576 * 1024
      ? (bytes / 1048576 / 1024).toFixed(2) + ' GB'
      : bytes >= 1048576 * 10
        ? Math.round(bytes / 1048576) + ' MB'
        : (bytes / 1048576).toFixed(1) + ' MB';
  // The kinds the place the import was opened from takes: everything for the fixed item, the
  // open rotation group otherwise.
  function workshopBlocked(item) {
    if (item.kind === 'unsupported') return item.reason || '暂不支持这种壁纸。';
    if (item.kind === 'scene' && sceneIssue) return '场景组件未就绪，暂不能导入此场景。';
    if (item.bytes > MAX_MEDIA_BYTES) return '超过单个素材 1 GiB 的上限。';
    const type = workshopFixed ? null : services.model.draft.rotationType;
    if (type && type !== item.kind) return type === 'scene' ? '当前分组只添加 PKG 场景。' : '当前分组只添加视频。';
    return '';
  }
  function workshopCount() {
    const count = workshopPicked.size;
    $('workshop-count').textContent = workshopFixed
      ? count
        ? '已选 1 个，导入后点击“保存设置”固定使用它。'
        : '选择一个壁纸作为固定素材。'
      : count
        ? '已选 ' + count + ' 个。'
        : '可以多选，导入后默认参与轮换。';
    $('workshop-import').disabled = !count || services.model.busy || services.model.saving;
    setLabel($('workshop-import'), count > 1 ? '导入所选 ' + count + ' 个' : '导入所选');
  }
  function renderWorkshop() {
    const grid = $('workshop-grid'),
      query = $('workshop-search').value.trim().toLowerCase(),
      shown = workshopItems.filter(
        item => !query || item.title.toLowerCase().includes(query) || item.id.includes(query)
      );
    if (!shown.length) {
      const empty = document.createElement('p');
      empty.className = 'hint workshop-empty';
      empty.textContent = workshopItems.length ? '没有名称匹配的壁纸。' : '创意工坊文件夹里还没有壁纸。';
      grid.replaceChildren(empty);
      workshopCount();
      return;
    }
    const fragment = document.createDocumentFragment();
    // Usable ones first, each group newest first (the order the list arrives in).
    for (const item of [
      ...shown.filter(item => !workshopBlocked(item)),
      ...shown.filter(item => workshopBlocked(item))
    ]) {
      const blocked = workshopBlocked(item),
        tile = document.createElement('article'),
        frame = document.createElement('div'),
        badge = document.createElement('span'),
        body = document.createElement('div'),
        title = document.createElement('h3'),
        meta = document.createElement('p');
      tile.className =
        'tile workshop-tile' + (blocked ? ' disabled' : '') + (workshopPicked.has(item.id) ? ' picked' : '');
      frame.className = 'media-frame';
      if (item.preview) {
        const img = document.createElement('img');
        img.decoding = 'async';
        img.loading = 'lazy';
        img.alt = item.title;
        img.src = workshopMedia(item.id, 'preview');
        img.addEventListener('error', () => img.remove(), { once: true });
        frame.append(img);
      }
      badge.className = 'badge';
      badge.textContent = item.kind === 'scene' ? 'PKG 场景' : item.kind === 'video' ? '视频' : '不支持';
      frame.append(badge);
      body.className = 'tile-body';
      title.textContent = item.title;
      title.title = item.title;
      meta.className = 'meta';
      meta.textContent = (item.bytes ? megabytes(item.bytes) + ' · ' : '') + '编号 ' + item.id;
      body.append(title, meta);
      if (blocked) {
        const note = document.createElement('p');
        note.className = 'hint';
        note.textContent = blocked;
        body.append(note);
      } else {
        const toggle = document.createElement('label'),
          check = document.createElement('input');
        toggle.className = 'tile-switch';
        check.type = 'checkbox';
        check.className = 'switch';
        check.checked = workshopPicked.has(item.id);
        check.setAttribute('aria-label', '选择：' + item.title);
        toggle.append(document.createTextNode('选择'), check);
        check.addEventListener('change', () => {
          if (check.checked) {
            if (workshopFixed) workshopPicked.clear();
            workshopPicked.add(item.id);
          } else workshopPicked.delete(item.id);
          if (workshopFixed) renderWorkshop();
          else {
            tile.classList.toggle('picked', check.checked);
            workshopCount();
          }
        });
        frame.append(toggle);
        frame.addEventListener('click', event => {
          if (event.target === check || toggle.contains(event.target)) return;
          check.click();
        });
      }
      tile.append(frame, body);
      fragment.append(tile);
    }
    grid.replaceChildren(fragment);
    workshopCount();
  }
  async function loadWorkshop(rescan) {
    const load = ++workshopLoad,
      message = document.createElement('p');
    message.className = 'hint workshop-empty';
    message.textContent = '正在读取本机创意工坊…';
    $('workshop-hint').textContent = '';
    $('workshop-grid').replaceChildren(message);
    workshopItems = [];
    workshopCount();
    try {
      const value = await call('workshop' + (rescan ? '?refresh=1' : ''), undefined, { timeout: 60000 });
      if (load !== workshopLoad) return;
      if (!value.available) {
        message.textContent = value.engine
          ? '找到了 Wallpaper Engine，但它的创意工坊文件夹还不存在（还没有订阅过壁纸）。'
          : '没有在这台电脑的 Steam 里找到 Wallpaper Engine。仍可用“导入素材”手动选择 .pkg 或视频文件。';
        return;
      }
      workshopItems = value.items;
      sceneIssue = value.sceneIssue || '';
      for (const id of workshopPicked)
        if (!workshopItems.some(item => item.id === id && !workshopBlocked(item))) workshopPicked.delete(id);
      const usable = workshopItems.filter(item => item.kind !== 'unsupported').length;
      $('workshop-hint').textContent =
        '本机共 ' +
        workshopItems.length +
        ' 个已订阅的壁纸，其中 ' +
        usable +
        ' 个是场景包或视频。只读取，不会改动创意工坊里的文件。' +
        sceneIssue;
      renderWorkshop();
    } catch (error) {
      if (load === workshopLoad) message.textContent = '读取创意工坊失败：' + error.message;
    }
  }
  function openWorkshop(fixed) {
    if (services.model.busy || services.model.saving) return;
    syncDraft();
    workshopFixed = fixed;
    workshopPicked.clear();
    $('workshop-search').value = '';
    $('workshop').showModal();
    loadWorkshop(false);
  }
  function closeWorkshop() {
    ++workshopLoad;
    if ($('workshop').open) $('workshop').close();
    $('workshop-grid').replaceChildren();
  }
  async function importWorkshop() {
    const chosen = workshopItems.filter(item => workshopPicked.has(item.id) && !workshopBlocked(item)),
      fixed = workshopFixed;
    if (!chosen.length || services.model.busy || services.model.saving) return;
    closeWorkshop();
    status('正在读取所选壁纸的信息…');
    const entries = [];
    for (const item of chosen) {
      const extension = item.file.slice(item.file.lastIndexOf('.')),
        // The library names the item after the file, so the file is given the wallpaper's title.
        name =
          (item.title
            .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
            .trim()
            .slice(0, 120) || item.id) + extension,
        folder = item.id + '/';
      const place = (file, path) => Object.defineProperty(file, 'webkitRelativePath', { value: path });
      entries.push({
        name,
        size: item.bytes,
        webkitRelativePath: folder + name,
        load: async signal => {
          const response = await fetch(workshopMedia(item.id, 'file'), { signal, cache: 'no-store' });
          if (!response.ok) throw new Error('创意工坊里的文件读取失败，可能已被 Steam 更新或移除，请重新扫描。');
          return place(
            new File([await response.blob()], name, { type: mimeByExt[extension.slice(1).toLowerCase()] || '' }),
            folder + name
          );
        }
      });
      if (item.kind !== 'scene') continue;
      try {
        const response = await fetch(workshopMedia(item.id, 'project'), { cache: 'no-store' });
        if (response.ok)
          entries.push(
            place(
              new File([await response.blob()], 'project.json', { type: 'application/json' }),
              folder + 'project.json'
            )
          );
      } catch {
        // Without it the scene is still imported; the settings program looks the project up itself.
      }
    }
    await importFiles(entries, fixed);
  }
  for (const [id, fixed] of [
    ['import-workshop-fixed', true],
    ['import-workshop', false]
  ])
    $(id).addEventListener('click', () => openWorkshop(fixed));
  $('workshop-close').addEventListener('click', closeWorkshop);
  $('workshop').addEventListener('cancel', () => {
    ++workshopLoad;
    $('workshop-grid').replaceChildren();
  });
  $('workshop-search').addEventListener('input', renderWorkshop);
  $('workshop-refresh').addEventListener('click', () => loadWorkshop(true));
  $('workshop-import').addEventListener('click', () => importWorkshop().catch(e => status(e.message, true)));
  $('cancel-import').addEventListener('click', () => {
    services.model.importController?.abort();
    lockControls();
    status('正在取消导入并回收未完成的临时文件…');
  });
  return {};
}
