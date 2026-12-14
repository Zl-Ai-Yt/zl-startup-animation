// 场景选项窗口：选项表单、实时预览、原版窗口、保存与重置
function createDialog(services) {
  const { $, call, status, media, lockControls } = services.model;
  const { syncRange, refresh, loadGrid, mutate } = services.library;
  const { optionText, optionValue, hexColor, colorFromHex, previewStatus, setOption, updateOptionStates } =
    services.properties;
  const { defaultEffects, renderInteractions } = services.effects;
  function renderOptionsForm() {
    const form = $('options-form'),
      definitions = services.model.options.definitions;
    form.replaceChildren();
    renderInteractions(form);
    $('options-source').textContent = definitions
      ? (services.model.options.source === 'workshop'
          ? '选项来自本机创意工坊中的 project.json' +
            (services.model.options.workshopId ? '（' + services.model.options.workshopId + '）' : '')
          : '选项来自随场景提供的 project.json') + '。保存选项后可在左侧预览。'
      : '';
    const adjustable = definitions || services.model.options.interactions.some(e => e.available);
    $('options-reset').hidden = !adjustable;
    $('options-save').hidden = !adjustable;
    if (!definitions) {
      const empty = document.createElement('div'),
        title = document.createElement('strong'),
        text = document.createElement('p');
      empty.className = 'option-empty';
      title.textContent = '尚未找到作者的其他场景选项';
      text.textContent =
        'Wallpaper Engine 把作者提供的选项（昼夜模式、时钟样式、频谱颜色等）写在壁纸文件夹的 project.json 中，而不在 .pkg 里。可从本机 Steam 创意工坊自动匹配，或手动选择该壁纸文件夹中的 project.json。';
      empty.append(title, text);
      form.append(empty);
      updateOptionStates();
      return;
    }
    const entries = Object.entries(definitions)
      .filter(
        ([name, definition]) =>
          name !== 'schemecolor' && !(definition.type === 'text' && /^ui_/.test(definition.text || ''))
      )
      .sort((a, b) => (a[1].order ?? 0) - (b[1].order ?? 0));
    for (const [name, definition] of entries) {
      if (definition.type === 'group' || definition.type === 'text') {
        const node = document.createElement('p');
        node.className = definition.type === 'group' ? 'option-group' : 'hint';
        node.dataset.option = name;
        node.textContent = optionText(name, definition);
        form.append(node);
        continue;
      }
      const row = document.createElement('div'),
        label = document.createElement('label'),
        text = document.createElement('span'),
        id = 'scene-option-' + name;
      let control;
      row.className = 'option-row';
      row.dataset.option = name;
      label.className = 'option-name';
      text.textContent = optionText(name, definition);
      label.append(text);
      if (definition.type === 'bool') {
        row.classList.add('inline-row');
        control = document.createElement('input');
        control.type = 'checkbox';
        control.className = 'switch';
        control.checked = optionValue(name) === true;
        control.addEventListener('change', () => setOption(name, control.checked));
      } else if (definition.type === 'slider') {
        const output = document.createElement('output'),
          step = definition.step || (definition.fraction ? (definition.max - definition.min) / 100 : 1),
          digits = definition.precision ?? Math.min(4, (String(step).split('.')[1] || '').length);
        control = document.createElement('input');
        control.type = 'range';
        control.min = definition.min;
        control.max = definition.max;
        control.step = step;
        control.value = optionValue(name);
        output.textContent = Number(control.value).toFixed(digits);
        label.append(output);
        control.addEventListener('input', () => {
          output.textContent = Number(control.value).toFixed(digits);
          syncRange(control);
          setOption(name, Number(control.value));
        });
      } else if (definition.type === 'combo') {
        control = document.createElement('select');
        for (const option of definition.options) {
          const node = document.createElement('option');
          node.value = String(option.value);
          node.textContent = option.label || String(option.value);
          control.append(node);
        }
        control.value = String(optionValue(name));
        control.addEventListener('input', () => {
          const match = definition.options.find(option => String(option.value) === control.value);
          setOption(name, match ? match.value : control.value);
        });
      } else if (definition.type === 'color') {
        row.classList.add('inline-row');
        control = document.createElement('input');
        control.type = 'color';
        control.value = hexColor(optionValue(name));
        control.addEventListener('input', () => setOption(name, colorFromHex(control.value)));
      } else if (definition.type === 'textinput') {
        control = document.createElement('input');
        control.type = 'text';
        control.maxLength = 1024;
        control.value = String(optionValue(name) ?? '');
        control.addEventListener('change', () => setOption(name, control.value));
      } else continue;
      control.id = id;
      label.htmlFor = id;
      row.append(label, control);
      form.append(row);
      if (control.type === 'range') syncRange(control);
    }
    updateOptionStates();
  }
  function mergedOptions() {
    if (!services.model.options?.definitions) return null;
    const out = {};
    for (const [name, definition] of Object.entries(services.model.options.definitions)) {
      out[name] = { ...definition };
      if (Object.hasOwn(services.model.options.values, name)) {
        out[name].value = services.model.options.values[name];
        out[name].userOverridden = true;
      }
    }
    return out;
  }
  function optionsPoster(item) {
    const poster = document.createElement('img');
    poster.alt = '';
    poster.src = media(item.id, 'scene-cover', true);
    poster.addEventListener('error', () => poster.remove(), { once: true });
    return poster;
  }
  function disposeOptionsPreview({ keepPoster = false } = {}) {
    if (!services.model.options) return;
    ++services.model.options.generation; // Guard against an older prepare resolving after disposal.
    clearTimeout(services.model.options.timer);
    services.model.options.controller?.abort();
    services.model.options.controller = null;
    $('options-preview-fps').hidden = true;
    services.model.options.player?.dispose();
    services.model.options.player = null;
    const stage = $('options-stage');
    if (keepPoster) stage.replaceChildren(optionsPoster(services.model.options.item));
    else stage.replaceChildren();
  }
  function schedulePreview() {
    if (!services.model.options || services.model.options.nativeWindowPaused) return;
    if (services.model.options.selection?.images?.scene?.nativeEndpoint) return;
    clearTimeout(services.model.options.timer);
    services.model.options.timer = setTimeout(() => startOptionsPreview(), 650);
  }
  async function startOptionsPreview() {
    const current = services.model.options;
    if (!current || current.nativeWindowPaused) return;
    disposeOptionsPreview({ keepPoster: true });
    const ticket = current.generation,
      controller = new AbortController(),
      stage = $('options-stage'),
      poster = stage.firstElementChild;
    current.controller = controller;
    previewStatus('正在载入实时预览…');
    try {
      const selection =
        current.selection ||
        (await call('library/selection?item=' + encodeURIComponent(current.item.id), undefined, {
          signal: controller.signal,
          timeout: 30000
        }));
      if (controller.signal.aborted || ticket !== current.generation || services.model.options !== current) return;
      current.selection = selection;
      const scene = selection.images?.scene;
      if (scene?.manifest.rendererProfile !== 'wallpaper-engine-native-v1')
        throw new Error(current.selection.error || '此素材无法使用 Wallpaper Engine 原版预览。');
      const dependencies = await window.ZLPreludeWindowsCompatLoader.ensure(scene.manifest, {
        signal: controller.signal
      });
      if (ticket !== current.generation || services.model.options !== current) return;
      let live = null;
      const player = dependencies.createPlayer({
        ...dependencies,
        nativeEndpoint: scene.nativeEndpoint,
        inputBoundary: stage,
        ownerDocument: document,
        manifest: scene.manifest,
        properties: mergedOptions(),
        generation: ticket,
        options: {
          ...(current.selection.images.scenePlayback || services.model.draft.scenePlayback),
          mode: 'interactive',
          quality: '720p',
          sceneSound: false
        },
        onCanvas: canvas => {
          if (ticket !== current.generation) {
            canvas.remove();
            return;
          }
          live = canvas;
          canvas.style.visibility = 'hidden';
          stage.append(canvas);
        },
        onError: error => {
          if (ticket === current.generation && services.model.options === current)
            previewStatus('实时预览不可用：' + (error.message || error.code || error), true);
        }
      });
      current.player = player;
      const fit = () =>
        player.resize({
          cssWidth: stage.clientWidth || 640,
          cssHeight: stage.clientHeight || 360,
          dpr: devicePixelRatio || 1,
          fit: 'contain'
        });
      fit();
      await player.prepare({ signal: controller.signal });
      if (ticket !== current.generation || services.model.options !== current) return;
      live ||= player.canvas;
      if (live && !live.isConnected) stage.append(live);
      if (live) live.style.visibility = 'visible';
      poster?.remove();
      player.handoff(stage);
      player.start();
      fit();
      const scripts = player.getStatus().scripts;
      const fps = $('options-preview-fps');
      let lastSample = performance.now(),
        lastFrames = player.getStatus().frames;
      const fpsTimer = setInterval(() => {
        const now = performance.now(),
          status = player.getStatus(),
          frames = status.frames,
          elapsed = now - lastSample;
        if (
          !document.hidden &&
          !status.error &&
          Number.isFinite(frames) &&
          Number.isFinite(lastFrames) &&
          elapsed > 0 &&
          elapsed < 2500 &&
          frames > lastFrames
        ) {
          fps.textContent =
            '720p 预览：约 ' +
            ((1000 * (frames - lastFrames)) / elapsed).toFixed(1) +
            ' 帧/秒（不等同于 ChatGPT 主窗口）';
          fps.hidden = false;
        } else fps.hidden = true;
        lastSample = now;
        lastFrames = frames;
      }, 1000);
      controller.signal.addEventListener('abort', () => clearInterval(fpsTimer), { once: true });
      previewStatus(
        '实时预览' +
          (scripts?.compiled ? ' · 已运行 ' + scripts.compiled + ' 段场景脚本' : '') +
          (scene.nativeEndpoint ? ' · 显示已保存的互动与场景选项。' : '。修改选项后会自动刷新。')
      );
    } catch (error) {
      if (controller.signal.aborted || ticket !== current.generation || services.model.options !== current) return;
      previewStatus('实时预览不可用：' + error.message, true);
    }
  }
  function applyOptions(data) {
    if (!services.model.options || !data || services.model.options.item.id !== data.id) return;
    services.model.options.sceneRevision = data.sceneRevision;
    $('options-reload').hidden = true;
    $('options-save-status').hidden = true;
    services.model.options.definitions = data.definitions || null;
    services.model.options.values = { ...(data.values || {}) };
    services.model.options.interactions = data.interactions || [];
    services.model.options.defaults = data.defaultInteractions || [];
    services.model.options.customInteractions = !!data.customInteractions;
    services.model.options.resetInteractions = false;
    services.model.options.selected = new Set(data.selectedInteractions || []);
    services.model.options.originalSelection = [...services.model.options.selected].sort().join('|');
    services.model.options.source = data.source;
    services.model.options.workshopId = data.workshopId;
    services.model.options.dirty = false;
    renderOptionsForm();
    lockControls();
  }
  function showNativeClose(show) {
    $('native-window-close').hidden = !show;
    $('options-native-close').hidden = !show;
  }
  async function openNativeWindow(item) {
    if (!item) return;
    const owner = services.model.options?.item.id === item.id ? services.model.options : null;
    const tell = (message, error = false) =>
      owner && services.model.options === owner ? previewStatus(message, error) : status(message, error);
    try {
      await mutate(async () => {
        tell('正在请求原引擎打开独立窗口…');
        const revision = services.model.state.revision;
        if (services.model.state.mode === 'fixed' && item.id !== services.model.state.fixedId) {
          const view = await call('library?items=1');
          if (view.revision !== revision || !view.items.some(entry => entry.id === item.id))
            throw Error('素材库已变化，请刷新后再打开原版预览。');
          services.model.browseToken = view.browseToken;
        }
        try {
          const result = await call(
            'library/native-window',
            { action: 'open', id: item.id, revision, browseToken: services.model.browseToken },
            { timeout: 29000 }
          );
          if (!result.requested) throw Error('未确认原版预览请求。');
          // Switch away only once the open request has been accepted. If it
          // fails, keep the existing embedded player (and any old poster).
          if (owner && services.model.options === owner) {
            owner.nativeWindowPaused = true;
            disposeOptionsPreview({ keepPoster: true });
          }
          showNativeClose(true);
          tell('已请求 Wallpaper Engine 打开独立窗口；请在那个窗口操作原版互动。');
        } catch (error) {
          if (error.code === 'NATIVE_WINDOW_NOT_CONFIRMED' || error.name === 'TimeoutError') showNativeClose(true);
          throw error;
        }
      });
    } catch (error) {
      tell(error.message, true);
    }
  }
  async function closeNativeWindow() {
    try {
      await mutate(async () => {
        const owner = services.model.options;
        const result = await call('library/native-window', { action: 'close' });
        if (!result.closed) throw Error('未确认关闭原版预览的请求。');
        showNativeClose(false);
        if (owner && services.model.options === owner && owner.nativeWindowPaused) {
          owner.nativeWindowPaused = false;
          owner.selection = null;
          startOptionsPreview();
        } else if (services.model.options) previewStatus('已请求关闭原版窗口。');
        else status('已请求关闭原版窗口。');
      });
    } catch (error) {
      if (services.model.options) previewStatus(error.message, true);
      else status(error.message, true);
    }
  }
  $('options-native-window').addEventListener('click', () => openNativeWindow(services.model.options?.item));
  $('options-native-close').addEventListener('click', closeNativeWindow);
  $('native-window-close').addEventListener('click', closeNativeWindow);
  async function openSceneOptions(item) {
    if (services.model.busy || services.model.saving || services.model.options) return;
    services.model.options = {
      item,
      definitions: null,
      values: {},
      interactions: [],
      selected: new Set(),
      dirty: false,
      generation: 0,
      player: null,
      timer: 0,
      controller: null,
      selection: null,
      nativeWindowPaused: false
    };
    for (const id of ['options-save-status', 'options-sync-status', 'options-reload']) $(id).hidden = true;
    $('options-title').textContent = item.name;
    $('options-source').textContent = '';
    $('options-form').replaceChildren();
    previewStatus('');
    $('options-workshop').hidden = item.mime !== 'application/x-wallpaper-engine-pkg';
    $('scene-options').showModal();
    lockControls();
    const current = services.model.options;
    try {
      const data = await call('library/scene/properties?id=' + encodeURIComponent(item.id));
      if (current === services.model.options) applyOptions(data);
    } catch (error) {
      if (services.model.options !== current) return;
      const note = document.createElement('p');
      note.className = 'hint';
      note.textContent = error.message;
      $('options-form').replaceChildren(note);
    }
    if (services.model.options === current) startOptionsPreview();
  }
  function closeSceneOptions() {
    if (!services.model.options) return;
    if (services.model.options.dirty && !confirm('放弃未保存的场景选项修改？')) return;
    disposeOptionsPreview();
    services.model.options = null;
    if ($('scene-options').open) $('scene-options').close();
    lockControls();
  }
  async function afterLibraryChange() {
    await refresh();
    if (services.model.draft.mode === 'rotation') await loadGrid('rotation-grid');
  }
  function saveStatus(text) {
    $('options-save-status').textContent = text;
    $('options-save-status').hidden = false;
    $('options-save-status').parentElement.scrollTop = 0;
  }
  function savedValues(latest) {
    const format = v => (v === true ? '开启' : v === false ? '关闭' : String(v ?? '').slice(0, 80));
    const entries = Object.entries(latest.definitions || {}).filter(([, def]) => !['group', 'text'].includes(def.type));
    const values = entries.map(
      ([name, def]) => optionText(name, def).slice(0, 80) + ' ' + format(latest.values[name] ?? def.value)
    );
    const enabled = new Set(latest.selectedInteractions);
    const effects = latest.interactions.filter(e => enabled.has(e.id)).map(e => e.label || e.id);
    values.push('互动 ' + (effects.join('、') || '关闭'));
    return values.join('，');
  }
  $('options-reload').addEventListener('click', async () => {
    const current = services.model.options;
    if (!current || services.model.saving || (current.dirty && !confirm('放弃当前草稿，加载最新保存的选项？'))) return;
    await mutate(async () => {
      try {
        const data = await call('library/scene/properties?id=' + encodeURIComponent(current.item.id));
        if (current !== services.model.options) return;
        applyOptions(data);
        current.selection = null;
        startOptionsPreview();
      } catch (error) {
        if (current === services.model.options) saveStatus(error.message);
      }
    });
  });
  function projectTarget() {
    const current = services.model.options;
    return current && { current, id: current.item.id, revision: current.sceneRevision };
  }
  function requireTarget(target) {
    const current = services.model.options;
    if (
      !target ||
      !current ||
      target.current !== current ||
      target.id !== current.item.id ||
      !Number.isSafeInteger(target.revision) ||
      target.revision !== current.sceneRevision
    ) {
      const message = '场景或版本已变化，本次导入已取消。请在目标场景中重新选择文件。';
      if (current) saveStatus(message);
      throw new Error(message);
    }
    return current;
  }
  function confirmReplace(current) {
    return !current.dirty || confirm('导入 project.json 会替换场景选项，未保存的修改将丢失。继续？');
  }
  async function changeOptions(body, message, target = projectTarget()) {
    if (!target) return;
    const current = requireTarget(target);
    if (body.lookup || body.project) {
      if (services.model.busy || services.model.saving) throw new Error('请等当前操作完成后再导入。');
      if (!confirmReplace(current)) return;
      if (body.lookup) previewStatus('正在本机 Steam 创意工坊中查找完全一致的 PKG…');
    }
    const readPath = 'library/scene/properties?id=' + encodeURIComponent(current.item.id);
    await mutate(async () => {
      requireTarget(target);
      let result;
      try {
        result = await call(
          'library/scene/properties',
          { ...body, id: target.id, sceneRevision: target.revision },
          { timeout: body.lookup ? 180000 : 30000 }
        );
      } catch (error) {
        if (current !== services.model.options) return;
        $('options-sync-status').hidden = true;
        saveStatus(error.message);
        if (error.code === 'SCENE_REVISION_CONFLICT' || !error.status) {
          const latest = await call(readPath).catch(() => null);
          if (current !== services.model.options) return;
          $('options-reload').hidden = false;
          saveStatus(
            (error.code === 'SCENE_REVISION_CONFLICT' ? '其他窗口已修改选项。' : '未能确认保存结果。') +
              '草稿已保留。' +
              (latest ? '最新保存的值为 ' + savedValues(latest) + '。' : '请重新读取最新选项。')
          );
        }
        throw error;
      }
      if (current === services.model.options) {
        applyOptions(result.properties);
        saveStatus(message);
        current.selection = null;
        startOptionsPreview();
      }
      status(message);
      try {
        await afterLibraryChange();
      } catch {
        const notice = message + ' 暂时无法刷新素材列表，请稍后重新加载。';
        if (current === services.model.options) saveStatus(notice);
        status(notice, true);
      }
    });
  }
  async function attachProject(file, target = projectTarget()) {
    requireTarget(target);
    if (file.size > 1024 * 1024) throw new Error('project.json 超过 1 MiB 上限。');
    let project;
    try {
      project = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
    } catch {
      throw new Error('project.json 不是有效的 JSON 文件。');
    }
    if (!project || typeof project !== 'object' || Array.isArray(project)) throw new Error('project.json 格式无效。');
    await changeOptions({ project }, '已导入 project.json 中的场景选项。', target);
  }
  $('options-close').addEventListener('click', () => closeSceneOptions());
  $('scene-options').addEventListener('cancel', event => {
    event.preventDefault();
    closeSceneOptions();
  });
  $('options-reset').addEventListener('click', () => {
    if (!services.model.options) return;
    services.model.options.values = {};
    services.model.options.selected = new Set(defaultEffects());
    services.model.options.resetInteractions = true;
    services.model.options.dirty = true;
    renderOptionsForm();
    schedulePreview();
  });
  $('options-save').addEventListener('click', () =>
    changeOptions(
      {
        ...(services.model.options.definitions ? { values: services.model.options.values } : {}),
        ...(services.model.options.resetInteractions
          ? { interactions: null }
          : [...services.model.options.selected].sort().join('|') !== services.model.options.originalSelection
            ? { interactions: [...services.model.options.selected] }
            : {})
      },
      '场景选项已保存。'
    ).catch(e => status(e.message, true))
  );
  $('options-workshop').addEventListener('click', () => {
    changeOptions({ lookup: true }, '已从本机创意工坊导入场景选项。').catch(e => {
      previewStatus('');
      status(e.message, true);
    });
  });
  let pickerTarget;
  $('options-project').addEventListener('click', () => {
    pickerTarget = projectTarget();
    $('options-project-file').click();
  });
  $('options-project-file').addEventListener('cancel', () => {
    pickerTarget = null;
  });
  $('options-project-file').addEventListener('change', () => {
    const file = $('options-project-file').files[0];
    $('options-project-file').value = '';
    const target = pickerTarget;
    pickerTarget = null;
    if (file) attachProject(file, target ?? null).catch(e => status(e.message, true));
  });
  new ResizeObserver(() => {
    const stage = $('options-stage');
    services.model.options?.player?.resize({
      cssWidth: stage.clientWidth || 640,
      cssHeight: stage.clientHeight || 360,
      dpr: devicePixelRatio || 1,
      fit: 'contain'
    });
  }).observe($('options-stage'));

  return { schedulePreview, openNativeWindow, openSceneOptions, attachProject, projectTarget };
}
