// 页面外壳：图标、分段控件、搜索、全选、拖放导入、引擎帧率提示与首次加载
function createPage(services) {
  const { $, rotationLabels, call, status, lockControls, icon } = services.model;
  const { segmented, refresh, loadGrid, applySearch, setVisibleEnabled } = services.library;
  const { importFiles } = services.imports;
  const { schedulePoll } = services.sync;
  const { attachProject, projectTarget } = services.dialog;
  // ---- Page chrome: icons, segmented controls, search, bulk toggles ----
  for (const node of document.querySelectorAll('[data-icon]')) node.prepend(icon(node.dataset.icon));
  for (const id of ['background-fit', 'intro-speed', 'scene-mode', 'scene-quality', 'scene-fps']) segmented(id);
  $('library-search').addEventListener('input', applySearch);
  $('enable-all').addEventListener('click', () => setVisibleEnabled(true).catch(e => status(e.message, true)));
  $('disable-all').addEventListener('click', () => setVisibleEnabled(false).catch(e => status(e.message, true)));
  document.addEventListener('click', event => {
    for (const open of document.querySelectorAll('details.menu[open]'))
      if (!open.contains(event.target)) open.open = false;
  });
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (services.model.options) {
        if (services.model.options.dirty) $('options-save').click();
        return;
      }
      if (services.model.state && !services.model.busy && !services.model.saving) $('save').click();
    }
    if (event.key === 'Escape') for (const open of document.querySelectorAll('details.menu[open]')) open.open = false;
  });

  // ---- Drag and drop: files or whole folders (keeps project.json beside its .pkg) ----
  let dragDepth = 0;
  const carriesFiles = event => [...(event.dataTransfer?.types || [])].includes('Files');
  function dropTarget() {
    if (services.model.busy || services.model.saving)
      return { ok: false, title: '正在处理，请稍候', detail: '当前任务完成后再拖入素材' };
    if (services.model.options)
      return {
        ok: true,
        title: '松开以导入 project.json',
        detail: '替换“' + services.model.options.item.name + '”的场景选项'
      };
    if (!services.model.state || !services.model.draft)
      return { ok: false, title: '正在处理，请稍候', detail: '当前任务完成后再拖入素材' };
    if (services.model.draft.mode === 'fixed')
      return {
        ok: true,
        title: '松开以导入并设为固定素材',
        detail: '支持图片、视频、.pkg、.zl-prelude-windows-scene，或含 project.json 的壁纸文件夹'
      };
    if (services.model.draft.rotationType === 'mixed')
      return { ok: false, title: '请先选择具体分组', detail: '在图片、视频或 PKG 场景分组中添加素材' };
    return {
      ok: true,
      title: '松开以添加到' + rotationLabels[services.model.draft.rotationType],
      detail:
        services.model.draft.rotationType === 'scene'
          ? '可拖入整个创意工坊壁纸文件夹，自动带上 project.json'
          : '可同时拖入多个文件或文件夹'
    };
  }
  function showDrop() {
    const target = dropTarget();
    $('drop-title').textContent = target.title;
    $('drop-detail').textContent = target.detail;
    $('drop-overlay').classList.toggle('blocked', !target.ok);
    $('drop-overlay').hidden = false;
    return target;
  }
  async function droppedFiles(entries, fallback) {
    if (!entries.length) return fallback;
    const files = [];
    async function walk(entry, path, depth) {
      if (files.length >= 2000 || depth > 8) return;
      if (entry.isFile) {
        const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
        if (path.includes('/')) Object.defineProperty(file, 'webkitRelativePath', { value: path, configurable: true });
        files.push(file);
        return;
      }
      if (!entry.isDirectory) return;
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        for (const child of batch) await walk(child, path + '/' + child.name, depth + 1);
      }
    }
    for (const entry of entries) await walk(entry, entry.name, 0);
    return files;
  }
  document.addEventListener('dragenter', event => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    if (dragDepth++ === 0) showDrop();
  });
  document.addEventListener('dragover', event => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = dropTarget().ok ? 'copy' : 'none';
  });
  document.addEventListener('dragleave', event => {
    if (!carriesFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $('drop-overlay').hidden = true;
  });
  document.addEventListener('drop', event => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    $('drop-overlay').hidden = true;
    const target = dropTarget();
    if (!target.ok) {
      status(target.title + '。', true);
      return;
    }
    // Entries must be taken synchronously, before the drop event returns.
    const entries = [...event.dataTransfer.items]
        .map(item => (item.kind === 'file' ? item.webkitGetAsEntry?.() : null))
        .filter(Boolean),
      fallback = [...event.dataTransfer.files];
    // 文件夹枚举会让出页面控制权。松手时就绑定要导入的模式、分组和固定选择。
    const sceneTarget = projectTarget();
    const { mode, rotationType, fixedId } = services.model.draft;
    droppedFiles(entries, fallback)
      .then(files => {
        if (sceneTarget) {
          const project = files.find(file => file.name.toLowerCase() === 'project.json');
          if (!project) throw new Error('请拖入该壁纸文件夹中的 project.json。');
          return attachProject(project, sceneTarget);
        }
        const current = services.model.draft;
        if (
          services.model.options ||
          !current ||
          current.mode !== mode ||
          current.rotationType !== rotationType ||
          current.fixedId !== fixedId
        )
          throw new Error('导入目标已变化，本次导入已取消。请在目标页面重新拖入文件。');
        if (services.model.busy || services.model.saving) throw new Error('正在处理其他操作，请稍后重新拖入文件。');
        return importFiles(files, mode === 'fixed');
      })
      .catch(e => status(e.message, true));
  });
  // Wallpaper Engine draws the scenes, so its own frame-rate cap (Settings > Performance > FPS)
  // limits how often a scene and its mouse interactions update. Read only; never changed here.
  async function showEngineFrameCap() {
    const note = $('engine-frame-cap');
    try {
      const { engine, frameCap } = await call('engine');
      if (!engine || !Number.isFinite(frameCap)) return;
      note.classList.toggle('warn', frameCap < 30);
      note.textContent =
        frameCap < 30
          ? 'Wallpaper Engine 当前帧率上限为 ' +
            frameCap +
            ' 帧/秒：场景画面和鼠标跟随、粒子尾迹等互动每秒最多更新 ' +
            frameCap +
            ' 次，跟随时会一顿一顿。想更流畅，可在 Wallpaper Engine 的“设置 → 性能 → 帧率”调到 30 或 60（同时也会提高桌面壁纸的耗电）。'
          : 'Wallpaper Engine 的帧率上限为 ' +
            frameCap +
            ' 帧/秒。背景的实际帧率还取决于场景和窗口尺寸，可在“互动预览”里查看实测帧间隔。';
      note.hidden = false;
    } catch {}
  }
  lockControls();
  showEngineFrameCap();
  refresh({ reset: true })
    .then(async () => {
      status('请选择播放方式。新增素材不会自动替换固定素材。');
      if (services.model.draft.mode === 'rotation') await loadGrid('rotation-grid');
    })
    .catch(e => status(e.message, true))
    .finally(() => schedulePoll());
  return {};
}
