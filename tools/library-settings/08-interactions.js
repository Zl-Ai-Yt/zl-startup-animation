// 互动效果：检测结果分组、每行的开关与说明
function createEffects(services) {
  const { $, call, status, lockControls } = services.model;
  const { acceptState, mutate } = services.library;
  const { plainInteractionText, interactionReportText } = services.imports;
  const { updateOptionStates } = services.properties;
  function defaultEffects() {
    return [...(services.model.options?.defaults || [])];
  }
  let effectView,
    rotationEffectItem,
    rotationPickerRequest = 0;
  function showWallpaperEffects(item, force = false) {
    const rotating = services.model.draft.mode === 'rotation',
      section = $('wallpaper-effects'),
      note = $('wallpaper-effects-note'),
      list = $('wallpaper-effects-list'),
      off = $('wallpaper-effects-off');
    const key = [services.model.draft.mode, item?.id, services.model.state.revision].join('/');
    if (!force && effectView?.key === key) return;
    effectView?.controller.abort();
    const view = { key, item, controller: new AbortController() };
    effectView = view;
    section.hidden = !rotating && !item;
    off.hidden = true;
    off.onclick = null;
    $('wallpaper-effects-title').textContent = rotating ? '轮换壁纸的互动' : '当前壁纸的互动';
    $('wallpaper-effects-choose').hidden = !rotating;
    $('wallpaper-effects-picker').hidden = true;
    ++rotationPickerRequest;
    if (!rotating) rotationEffectItem = null;
    $('wallpaper-effects-retry').hidden = true;
    list.replaceChildren();
    list.hidden = true;
    $('wallpaper-effects-name').textContent = item?.name || '';
    if (section.hidden) return;
    if (!item) {
      note.textContent = '选择一个素材，查看它的互动检查结果。';
      return;
    }
    if (item.kind !== 'scene') {
      note.textContent = plainInteractionText(item.kind);
      return;
    }
    note.textContent = '正在读取壁纸互动…';
    call('library/scene/properties?id=' + encodeURIComponent(item.id), undefined, {
      signal: view.controller.signal,
      timeout: 30000
    })
      .then(data => {
        if (effectView !== view) return;
        if (data.id !== item.id || !Array.isArray(data.interactions) || !Array.isArray(data.selectedInteractions))
          throw Error('设置服务需要更新。请保存当前修改，重新运行“修改图片配置.bat”。');
        const available = data.interactions.filter(effect => effect.available);
        const selected = new Set(data.selectedInteractions);
        for (const effect of groupInteractions(data.interactions)) {
          const row = interactionRow(
            effect,
            effect.ids.every(id => selected.has(id)),
            checked => {
              mutate(async () => {
                const result = await call(
                  'library/scene/properties',
                  {
                    id: item.id,
                    sceneRevision: data.sceneRevision,
                    interactionToggle: { ids: effect.ids, enabled: checked }
                  },
                  { timeout: 30000 }
                );
                if (effect.ids.some(id => result.properties?.selectedInteractions?.includes(id) !== checked))
                  throw Error('互动状态未能保存，请重新读取。');
                acceptState(result.state);
                status(
                  result.liveError || '已为这张壁纸' + (checked ? '开启' : '关闭') + '“' + effect.label + '”。',
                  !!result.liveError
                );
              }).catch(error => {
                if (effectView === view) showWallpaperEffects(item, true);
                status(error.message, true);
              });
            }
          );
          list.append(row);
        }
        list.hidden = !data.interactions.length;
        note.textContent =
          interactionReportText(data.interactionReport) + (available.length ? ' 开关自动保存到这张壁纸。' : '');
        off.hidden = !selected.size;
        if (selected.size)
          off.onclick = () => {
            mutate(async () => {
              const result = await call(
                'library/scene/properties',
                { id: item.id, sceneRevision: data.sceneRevision, interactions: [] },
                { timeout: 30000 }
              );
              if (
                !Array.isArray(result.properties?.selectedInteractions) ||
                result.properties.selectedInteractions.length
              )
                throw Error('互动状态未能保存，请重新读取。');
              acceptState(result.state);
              status(result.liveError || '已关闭这张壁纸的可配置互动。', !!result.liveError);
            }).catch(error => {
              if (effectView === view) showWallpaperEffects(item, true);
              status(error.message, true);
            });
          };
        lockControls();
      })
      .catch(error => {
        if (effectView !== view) return;
        note.textContent = error.message;
        $('wallpaper-effects-retry').hidden = false;
      });
  }
  $('wallpaper-effects-retry').addEventListener('click', () => showWallpaperEffects(effectView.item, true));
  $('wallpaper-effects-choose').addEventListener('click', async () => {
    const ticket = ++rotationPickerRequest,
      picker = $('wallpaper-effects-picker');
    try {
      const data = await call('library?items=1');
      if (ticket !== rotationPickerRequest || services.model.draft.mode !== 'rotation') return;
      const materials = data.items;
      if (!materials.length) {
        $('wallpaper-effects-note').textContent = '素材库中还没有素材。';
        return;
      }
      picker.replaceChildren(new Option('请选择素材', ''), ...materials.map(item => new Option(item.name, item.id)));
      picker.value = rotationEffectItem?.id || '';
      picker.hidden = false;
      picker.onchange = () => {
        rotationEffectItem = materials.find(item => item.id === picker.value);
        showWallpaperEffects(rotationEffectItem, true);
      };
      picker.focus();
    } catch (error) {
      if (ticket === rotationPickerRequest) $('wallpaper-effects-note').textContent = error.message;
    }
  });
  // The same effect in the same state on several layers (24 "Launcher" layers that all follow the
  // mouse) is one row; its switch turns all of them on or off together.
  function groupInteractions(list) {
    const groups = new Map();
    for (const effect of list) {
      const key = [effect.kind, effect.label, !!effect.available, effect.reason || '', effect.note || ''].join(
        '\u0000'
      );
      if (!groups.has(key)) groups.set(key, { ...effect, ids: [], layers: [] });
      const group = groups.get(key);
      group.ids.push(effect.id);
      if (effect.layer && !group.layers.includes(effect.layer)) group.layers.push(effect.layer);
    }
    return [...groups.values()];
  }
  function layerSummary(effect) {
    const layers = effect.layers || (effect.layer ? [effect.layer] : []);
    return layers.length <= 2 ? layers.join('、') : layers.slice(0, 2).join('、') + ' 等 ' + layers.length + ' 个图层';
  }
  function interactionRow(effect, checked, change) {
    const row = document.createElement('label'),
      copy = document.createElement('span'),
      name = document.createElement('strong'),
      detail = document.createElement('small');
    row.className = 'toggle';
    name.textContent = effect.label + (effect.ids?.length > 1 ? ' ×' + effect.ids.length : '');
    const mode = !effect.available
      ? effect.reason || '当前嵌入窗口不支持这项输入'
      : 'Wallpaper Engine 原引擎绘制＋输入适配';
    detail.textContent = [
      layerSummary(effect),
      mode,
      effect.available && effect.mode === 'native-adapted' && services.model.draft.scenePlayback?.sceneScripts === false
        ? '需在播放设置中开启场景脚本'
        : ''
    ]
      .filter(Boolean)
      .join(' · ');
    copy.append(name, detail);
    if (effect.note) {
      const note = document.createElement('small');
      note.className = 'interaction-note';
      note.textContent = effect.note;
      copy.append(note);
    }
    row.append(copy);
    if (effect.available) {
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.className = 'switch';
      input.checked = checked;
      input.addEventListener('change', () => change(input.checked));
      row.append(input);
    }
    return row;
  }
  function renderInteractions(form) {
    const title = document.createElement('h3');
    title.className = 'option-group';
    title.textContent = '这张壁纸的互动';
    form.append(title);
    if (!services.model.options.interactions.length) {
      const text = document.createElement('p');
      text.className = 'hint';
      text.textContent = '未识别到这张壁纸自带的鼠标互动。';
      form.append(text);
    }
    const unavailable = services.model.options.interactions.filter(e => !e.available);
    const details = document.createElement('details');
    if (unavailable.length) {
      const summary = document.createElement('summary');
      summary.textContent = '另有 ' + unavailable.length + ' 项互动暂不支持';
      details.append(summary);
    }
    for (const effect of groupInteractions(services.model.options.interactions)) {
      const row = interactionRow(
        effect,
        effect.ids.every(id => services.model.options.selected.has(id)),
        checked => {
          for (const id of effect.ids)
            if (checked) services.model.options.selected.add(id);
            else services.model.options.selected.delete(id);
          services.model.options.resetInteractions = false;
          services.model.options.dirty = true;
          updateOptionStates();
        }
      );
      (effect.available ? form : details).append(row);
    }
    if (unavailable.length) form.append(details);
  }
  return {
    defaultEffects,
    get rotationEffectItem() {
      return rotationEffectItem;
    },
    set rotationEffectItem(value) {
      rotationEffectItem = value;
    },
    showWallpaperEffects,
    renderInteractions
  };
}
