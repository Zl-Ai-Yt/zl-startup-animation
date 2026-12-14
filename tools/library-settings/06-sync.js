// 保存与同步：重新加载、保存、预览按钮，后台轮询和离开页面提示
function createSync(services) {
  const { $, fields, same, dirty, call, status, clearPrivateViews, closePreviews, syncDraft } = services.model;
  const { fixedCard, acceptState, refresh, preview, loadGrid, mutate, save } = services.library;
  $('reload').addEventListener('click', () => {
    if (dirty() && !confirm('放弃当前未保存的修改，加载已经保存的设置？')) return;
    mutate(async () => {
      clearPrivateViews();
      closePreviews();
      delete $('fixed-card').dataset.key;
      await refresh({ reset: true });
      if (services.model.draft.mode === 'rotation') await loadGrid('rotation-grid');
      status('已加载保存的设置。');
    }).catch(e => status(e.message, true));
  });
  $('save').addEventListener('click', () =>
    save().catch(e =>
      status(
        e.code === 'REVISION_CONFLICT'
          ? '其它窗口已修改设置，当前草稿仍保留。请先点击“加载已保存设置”查看最新设置。'
          : e.message,
        true
      )
    )
  );
  $('preview').addEventListener('click', () => preview());
  function schedulePoll(ms = document.hidden ? 20000 : 4000) {
    clearTimeout(services.model.pollTimer);
    services.model.pollTimer = setTimeout(poll, ms);
  }
  async function poll() {
    if (services.model.polling) {
      schedulePoll();
      return;
    }
    services.model.polling = true;
    try {
      if (Date.now() - services.model.lastPing > 15000) {
        await call(
          services.model.pendingUpload ? 'ping?upload=' + encodeURIComponent(services.model.pendingUpload) : 'ping'
        );
        services.model.lastPing = Date.now();
      }
      if (!services.model.state || services.model.busy || services.model.saving || document.hidden) return;
      const revision = services.model.state.revision,
        next = await call('library');
      if (services.model.busy || services.model.saving || services.model.state.revision !== revision) return;
      if (next.revision !== services.model.state.revision) {
        syncDraft();
        const changedFields = !same(fields(next), fields(services.model.state));
        closePreviews();
        if (!dirty()) clearPrivateViews();
        acceptState(next);
        if (services.model.draft.mode === 'rotation') await loadGrid('rotation-grid');
        else if (
          dirty() &&
          services.model.draft.fixedId &&
          services.model.draft.fixedId !== services.model.state.fixedId
        ) {
          const data = await call('library?items=1');
          services.model.items = data.items || [];
          services.model.browseToken = data.browseToken;
          fixedCard();
        }
        if (services.model.conflict)
          status('其它窗口修改了设置，你的未保存草稿已保留。请加载已保存设置后再继续。', true);
        else if (changedFields) status('已同步其它窗口保存的设置。');
      }
    } catch (e) {
      if (!services.model.busy && !services.model.saving && !document.hidden) status(e.message, true);
    } finally {
      services.model.polling = false;
      schedulePoll();
    }
  }
  document.addEventListener('visibilitychange', () => schedulePoll(document.hidden ? 20000 : 100));
  window.addEventListener('beforeunload', event => {
    if (services.model.busy || dirty()) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  return { schedulePoll };
}
