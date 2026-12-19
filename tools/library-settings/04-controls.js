// 列表控件：播放方式切换、素材选择器与上传按钮
function createControls(services) {
  const { $, rotationLabels, status, clearPrivateViews, closePreviews, syncDraft } = services.model;
  const { syncRange, syncSegments, updateDirty, render, loadGrid } = services.library;
  const { importFiles } = services.imports;
  function clearLists() {
    // Only keep the unsaved fixed card, not the rest of the browsed library.
    const { draft, state, items, browseToken } = services.model;
    const selected = draft.fixedId !== state.fixedId && items.find(item => item.id === draft.fixedId);
    clearPrivateViews();
    if (selected) {
      services.model.items = [selected];
      services.model.browseToken = browseToken;
    }
  }
  for (const input of document.querySelectorAll('[name=mode]'))
    input.addEventListener('change', async () => {
      if (!services.model.draft || services.model.busy || services.model.saving) return;
      syncDraft();
      services.model.draft.mode = input.value;
      clearLists();
      closePreviews();
      render();
      status('播放方式已修改，保存后生效。');
      if (services.model.draft.mode === 'rotation')
        try {
          await loadGrid('rotation-grid');
        } catch (e) {
          status(e.message, true);
        }
    });
  for (const node of document.querySelectorAll('[data-rotation-type]'))
    node.addEventListener('click', async () => {
      if (
        !services.model.draft ||
        services.model.busy ||
        services.model.saving ||
        services.model.draft.rotationType === node.dataset.rotationType
      )
        return;
      syncDraft();
      services.model.draft.rotationType = node.dataset.rotationType;
      clearLists();
      closePreviews();
      render();
      status('已选择' + rotationLabels[services.model.draft.rotationType] + '，保存设置后生效。');
      try {
        await loadGrid('rotation-grid');
      } catch (e) {
        status(e.message, true);
      }
    });
  for (const id of [
    'background-fit',
    'intro-speed',
    'subtitle',
    'strength',
    'order',
    'scene-mode',
    'scene-quality',
    'scene-fps',
    'scene-scripts',
    'scene-sound',
    'scene-volume'
  ])
    $(id).addEventListener('input', () => {
      syncDraft();
      $('scene-volume-value').textContent = $('scene-volume').value + '%';
      $('scene-volume-field').hidden = !$('scene-sound').checked;
      $('strength-value').textContent = $('strength').value + '%';
      for (const node of document.querySelectorAll('input[type=range]')) syncRange(node);
      syncSegments();
      updateDirty();
    });
  $('choose-fixed').addEventListener('click', () => {
    $('picker').showModal();
    loadGrid('picker-grid', true).catch(e => status(e.message, true));
  });
  $('close-picker').addEventListener('click', () => {
    $('picker').close();
    $('picker-grid').replaceChildren();
    ++services.model.requestGeneration;
  });
  $('picker').addEventListener('cancel', () => {
    $('picker-grid').replaceChildren();
    ++services.model.requestGeneration;
  });
  for (const [buttonId, inputId, fixed] of [
    ['import-fixed', 'fixed-file', true],
    ['import-many', 'many-files', false],
    ['import-folder', 'folder-files', false]
  ]) {
    $(buttonId).addEventListener('click', () => $(inputId).click());
    $(inputId).addEventListener('change', () => {
      importFiles($(inputId).files, fixed).catch(e => status(e.message, true));
      $(inputId).value = '';
    });
  }
  return {};
}
