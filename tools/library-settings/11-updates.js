// 更新中心与素材草稿彼此独立。只查询本机设置服务，不向 GitHub 直接发起请求。
function createUpdates(services) {
  const { $, call } = services.model;
  const center = $('updates-center'),
    toggle = $('updates-toggle'),
    manual = $('updates-check'),
    automatic = $('updates-auto'),
    later = $('updates-later'),
    skip = $('updates-skip'),
    link = $('updates-release'),
    releases = 'https://github.com/Zl-Ai-Yt/zl-startup-animation/releases';
  const commands = ['download', 'pause', 'resume', 'cancel', 'apply', 'plain'];
  const transferErrors = {
    TIMEOUT: '连接超时，请检查网络后重试。',
    UPDATE_OFFLINE: '无法连接 GitHub 或请求过于频繁，请稍后重试。',
    UPDATE_CHANGED: '发布信息已变化或已过期，请重新检查更新。',
    UPDATE_INTEGRITY: '签名、来源或文件校验未通过。不要运行该文件。',
    UPDATE_STORAGE: '无法保存更新包，请检查磁盘剩余空间和目录写入权限。',
    UPDATE_STAGING_RETAINED: '上次更新暂存未清理，不会重复下载。',
    DISK_FULL: '磁盘空间不足，请腾出空间后重试。',
    TX_BUSY: '另一个窗口正在更新，请等待它完成。',
    TX_UNSUPPORTED: '当前环境不支持就地更新。',
    TX_INVALID: '当前安装目录不符合更新条件。',
    TX_VERIFY: '程序或更新包未通过复核，已停止安装。',
    TX_LOCATION_UNSAFE: '此安装位置允许其他 Windows 账户修改，不能在这里一键更新。当前版本和文件未改动。',
    TX_LOCATION_CHECK: '无法完成安装位置安全检查，已停止更新。请重试或按说明手动更新。',
    TX_MANUAL: '安装时已选择手动更新，此位置不启用一键更新。',
    TX_IO: '无法启动更新程序，未确认更新完成。',
    TX_RECOVERY: '上次更新尚未完成。先查看更新程序提示，不要覆盖原目录。',
    EDITOR_BUSY: '请先等素材导入或同步完成，再确认更新。'
  };
  const bytes = n => n < 1048576 ? Math.ceil(n / 1024) + ' KiB' : (n / 1048576).toFixed(1) + ' MiB';
  const codes = {
    network: '暂时连不上 GitHub。请检查网络或稍后重试。',
    rate: 'GitHub 暂时限制了检查次数。',
    invalid: '没有找到符合要求的正式发布包，无法确认最新版本。',
    storage: '无法读取或保存本机更新状态，请确认目录可读写。',
    unavailable: '暂时无法获取正式发布信息，请稍后再试。',
    busy: '另一窗口正在处理更新，请稍后再试。',
    clock: '本机时间异常，请校正日期与时间后重试。',
    policy: '更新规则未通过验证，请稍后再试。'
  };
  const semver = value =>
    typeof value === 'string' && /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(value) ? value : '';
  const stamp = value => Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000
    ? new Date(value).toLocaleString('zh-CN', { hour12: false, dateStyle: 'short', timeStyle: 'short' })
    : '';
  let state, active, timer, ticket = 0, hidden = false, offered = false;
  let attempt, accepted = false, lostReply = false;
  const storageKey = 'zl-prelude-apply-receipt';
  const validId = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  // Same editor origin/tab only. No URL, disk path or ticket is written here.
  try {
    const saved = sessionStorage.getItem(storageKey);
    if (validId(saved)) { attempt = saved; lostReply = true; }
  } catch {}
  function remember(id) {
    attempt = id;
    try {
      if (id) sessionStorage.setItem(storageKey, id);
      else sessionStorage.removeItem(storageKey);
    } catch {}
  }
  function blocked(data = state) {
    const t = data?.transfer;
    return !!attempt || accepted || ['applying', 'handoff', 'unconfirmed'].includes(t?.phase) ||
      ['busy', 'recovery', 'unknown'].includes(t?.transaction);
  }
  function blockedPanel() {
    const t = state?.transfer || {};
    $('updates-transfer').hidden = false;
    $('updates-transfer').dataset.phase = 'blocked';
    $('updates-progress').hidden = true;
    $('updates-help').hidden = true;
    $('updates-staging').hidden = true;
    link.hidden = true;
    link.removeAttribute('href');
    manual.hidden = later.hidden = skip.hidden = true;
    for (const key of commands) $('updates-' + key).hidden = true;
    $('updates-close-editor').hidden = accepted || (!lostReply && t.phase === 'applying');
    let title = '更新状态待确认', text;
    if (accepted) {
      title = '已交给更新程序';
      text = '请保存工作，退出 ChatGPT（包括托盘），关闭预览及设置窗口。等待系统提示。';
    } else if (!lostReply && (active === 'apply' || t.phase === 'applying')) {
      text = '正在准备更新程序，请稍候。不要重新点击更新。';
    } else if (t.transaction === 'busy') {
      title = '更新正在进行';
      text = '请保存工作并关闭此设置窗口和预览；更新程序会等相关程序退出。不要再下载或安装。';
    } else if (t.transaction === 'recovery' && !attempt) {
      title = '检测到未完成的更新';
      text = '请保留原目录和备份，确认更新程序已退出后再按恢复说明处理。不要重新安装或覆盖。';
    } else {
      text = '暂时无法确认更新是否已交接。请保存工作并关闭设置和预览窗口，等待系统提示；不要重复安装或手动覆盖。';
    }
    $('updates-status').textContent = title;
    $('updates-label').textContent = title;
    $('updates-detail').textContent = text;
    if (!hidden && center.hidden) expand(true);
    if (accepted && !hidden) {
      hidden = true;
      clearTimeout(timer);
      $('updates-handoff').showModal();
      // Edge/Chrome may decline window.close() in some app windows.
      setTimeout(() => window.close(), 2500);
    }
  }
  function expand(open, focus = false) {
    center.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (focus) {
      const target = open ? $('updates-title') : toggle;
      target.focus({ preventScroll: true });
      if (open) center.scrollIntoView({ block: 'start' });
    }
  }
  function error(message) {
    const output = $('updates-error');
    output.textContent = message;
    output.hidden = !message;
  }
  function transferView(t, notice) {
    const { phase, received, size, stale } = t;
    const staging = t.staging ?? {};
    const retained = staging.count > 0;
    const full = staging.blocked === true;
    const recheck = full && staging.canRecheck === true && !!t.offer && notice;
    const progress = $('updates-progress'),
      panel = $('updates-transfer'),
      pending = ['downloading', 'paused', 'ready'].includes(phase),
      available = (!full || recheck) && notice && !!t.offer && ['idle', 'failed', 'cancelled'].includes(phase);
    manual.hidden = $('updates-help').hidden = link.hidden = false;
    $('updates-close-editor').hidden = true;
    const locationFailure = t.locationFailure || (['TX_LOCATION_UNSAFE', 'TX_LOCATION_CHECK', 'TX_MANUAL'].includes(t.failure) && t.failure);
    const failed = locationFailure || full || phase === 'failed' || phase === 'unavailable' || (notice && !t.offer) || stale;
    if (failed) {
      link.href = releases;
      link.textContent = '手动下载 · GitHub 发布页 ↗';
    }
    const target = semver(t.version) ? 'v' + t.version : '';
    let detail = '';
    if (locationFailure) detail = transferErrors[locationFailure] + ' 手动更新请先备份素材和设置，再按下方「如何更新或恢复原版 ChatGPT？」操作。';
    else if (recheck && phase !== 'failed') detail = '下载暂存已满。可在线复核已有更新包。若校验不通过，请先检查暂存目录或手动更新。';
    else if (full && (!recheck || t.failure === 'UPDATE_STAGING_RETAINED')) detail = '下载暂存已满或有无法识别的内容。先确认更新已结束且无需恢复，关闭 ChatGPT、设置和预览后，按 README 检查暂存文件；不认识的文件请保留，可改手动安装。';
    else if (stale) detail = '更新包已失效。请取消本次任务，再检查更新。';
    else if (phase === 'failed') {
      detail = (Object.hasOwn(transferErrors, t.failure) ? transferErrors[t.failure] : '未能完成更新。') +
        '可从下方项目发布页手动下载。';
    } else if (phase === 'downloading') {
      detail = received === size ? '下载完成，正在校验文件…' :
        received ? '正在下载 ' + target + ' · ' + Math.floor(received * 100 / size) + '%（' +
          bytes(received) + ' / ' + bytes(size) + '）' : '正在确认签名和下载地址…';
    } else if (phase === 'paused') detail = '已暂停。为保证文件完整，继续时将从头下载。';
    else if (phase === 'ready') detail = target + ' 已下载并通过校验。' +
      (t.reused ? '已复用本机更新包，请保存工作并重新确认安装。' : '请先保存工作，再确认更新。');
    else if (phase === 'cancelled') detail = '本次更新已取消，未更改程序。';
    else if (phase === 'applying' || phase === 'handoff') detail = '请退出 ChatGPT（包括托盘），关闭预览和设置窗口。';
    else if (available) detail = '更新包 ' + bytes(t.availableBytes) + '。下载后由你确认安装。';
    else if (failed) detail = '当前无法验证可用的安装包，请先检查更新或前往项目发布页。';
    if (retained && !full) detail = (detail ? detail + ' ' : '') + 'Windows 保留了此前写入的下载暂存，不影响本次更新。';
    $('updates-detail').textContent = detail;
    $('updates-staging').hidden = !(retained || full);
    panel.dataset.phase = failed ? 'failed' : phase;
    panel.hidden = !detail && !t.plain;
    progress.hidden = phase !== 'downloading' || stale;
    if (!progress.hidden) {
      progress.max = size;
      progress.value = received;
    }
    const downloadLabel = $('updates-download').lastChild;
    if (downloadLabel?.nodeType === 3) downloadLabel.nodeValue = recheck ? '复核暂存包' : '下载更新';
    $('updates-download').hidden = !available;
    $('updates-pause').hidden = stale || phase !== 'downloading' || received >= size;
    $('updates-resume').hidden = !!locationFailure || (full && !recheck) || stale || phase !== 'paused';
    $('updates-apply').hidden = !!locationFailure || stale || phase !== 'ready';
    $('updates-cancel').hidden = !pending;
    $('updates-cancel').textContent = phase === 'ready' ? '取消更新' : '取消下载';
    $('updates-plain').hidden = !t.plain;
    if (pending) {
      later.hidden = skip.hidden = true;
      $('updates-label').textContent = stale ? '请重新检查' : phase === 'ready' ? '可安装 · ' + target :
        phase === 'paused' ? '下载已暂停' : '正在下载 · ' + target;
    }
  }
  function availability() {
    const waiting = active && active !== 'status', gate = blocked();
    const transferBusy = ['downloading', 'applying', 'handoff'].includes(state?.transfer?.phase);
    for (const key of commands) $('updates-' + key).disabled = gate || !!waiting || !state ||
      (state.checking && !['plain', 'cancel', 'pause'].includes(key));
    manual.disabled = gate || !!waiting || transferBusy || !!state?.checking || state?.retryAt > Date.now();
    automatic.disabled = gate || !!waiting || transferBusy || !state;
    later.disabled = skip.disabled = gate || !!waiting || !!state?.checking || !state;
    $('updates-close-editor').disabled = !!waiting;
    $('updates-staging').disabled = gate || !!waiting || transferBusy;
    center.setAttribute('aria-busy', String(!!waiting));
  }
  function render(data, action) {
    const current = semver(data.currentVersion),
      version = semver(data.version),
      target = semver(data.minSupported),
      build = typeof data.build === 'string' && /^Dev\d{1,9}$/.test(data.build) ? ' · ' + data.build : '',
      checked = stamp(data.checkedAt),
      retry = data.retryAt > Date.now() && stamp(data.retryAt),
      snooze = data.snoozeUntil > Date.now() && stamp(data.snoozeUntil),
      scope = data.scope === 'scene' ? '互动场景' : data.scope === 'enhancement' ? '启动增强' : '',
      notice = version && ['normal', 'important', 'mandatory'].includes(data.level),
      urgent = notice && data.level !== 'normal',
      restricted = urgent && data.level === 'mandatory' && !!scope && !!target && data.blocked === true,
      skipped = notice && !urgent && data.skipped === true,
      level = restricted ? 'mandatory' : urgent ? 'important' : notice && !skipped && !snooze ? 'normal' : '',
      label = restricted ? '需更新' : urgent ? '重要更新' : level ? '有新版本' : '更新中心';
    const t = data.transfer;
    const receipt = t?.receipt;
    let refusal;
    if (t?.phase === 'handoff' || (attempt && receipt?.id === attempt && receipt.outcome === 'accepted'))
      accepted = true;
    else if (!accepted && attempt && receipt?.id === attempt && receipt.outcome === 'refused') {
      refusal = receipt.failure;
      remember(undefined);
      lostReply = false;
    }
    state = data;
    const currentLabel = current ? 'v' + current + build : '无法确认';
    document.title = 'ZL-Prelude-Windows' + (current ? ' ' + currentLabel : '') + ' · 素材与场景';
    $('updates-current').textContent = currentLabel;
    $('updates-latest').textContent = version ? 'v' + version : '尚未确认';
    $('updates-time').textContent = checked ? '上次成功检查：' + checked : '尚无成功检查记录';
    $('updates-label').textContent = label + (level ? ' · v' + version : '');
    toggle.dataset.notice = center.dataset.notice = level;
    automatic.checked = data.automatic === true;
    // 即使远端元数据提供地址也不照用，只按固定仓库和严格版本号构造链接。
    link.href = version ? releases + '/tag/v' + version : releases;
    link.textContent = notice ? '查看更新 ↗' : '前往 GitHub 发布页 ↗';
    later.hidden = !notice || restricted || skipped || !!snooze;
    skip.hidden = !notice || urgent || skipped;
    const summary = notice && typeof data.summary === 'string'
      ? data.summary.slice(0, 1200).replace(/[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim()
      : '';
    $('updates-summary').textContent = summary;
    $('updates-summary').hidden = !summary;
    let message = '可手动检查，也可在启动时自动检查。';
    if (restricted) {
      message = data.scope === 'scene'
        ? '新的互动场景已暂停，图片、视频和原版 ChatGPT 仍可使用。'
        : '启动增强已暂停。下次启动可以选择更新，也可以直接打开原版 ChatGPT。';
      message += '请更新至 v' + target + ' 或更高版本。';
    } else if (notice) {
      message = urgent ? '有重要更新，建议尽快升级。' : '有新版本可用。';
      if (urgent && scope && target) message += '为安全使用' + scope + '，请升级至 v' + target + ' 或更高版本。当前功能未停用。';
      if (skipped) message += '已跳过此版的普通提醒。';
      else if (snooze) message += '已推迟提醒至 ' + snooze + '。';
    } else if (data.error || !current) message = '当前无法确认是否有新版本。';
    else if (checked) message = version ? '上次检查未发现更高的正式版本。' : '尚未确认最新正式版，请稍后再检查。';
    else if (!data.automatic) message = '自动检查已关闭，你仍可手动检查。';
    if (data.checking) message = '正在检查更新… ' + (notice ? message : '');
    if (action === 'auto' && !data.error)
      message = (data.automatic ? '已开启自动检查。' : '已关闭自动检查。') + (notice ? message : '');
    const localRecovery = data.recoveryRequired === true, clockRecovery = data.clockRecovery === true;
    if (localRecovery || clockRecovery) {
      message = clockRecovery ? '本机日期或时间异常。请先校准 Windows 的日期、时间和时区，再手动检查更新。' :
        '本机更新记录损坏。请手动检查更新。';
      if (localRecovery) message += '仍失败时，请从项目正式发布页下载并核验发布包后重装。';
      message += '原版 ChatGPT 可继续用。';
    }
    $('updates-status').textContent = message;
    const problem = data.error === 'invalid' && ['skip', 'later'].includes(action)
      ? '提醒已变化，本次操作未生效。请查看最新状态。'
      : data.error && Object.hasOwn(codes, data.error) ? codes[data.error] : data.error ? codes.unavailable : '';
    error([(localRecovery || clockRecovery) ? '' : problem, retry ? '下次可检查时间：' + retry + '。' : '', data.error && notice ? '以上为上次确认的版本信息。' : ''].join(''));
    if (blocked()) {
      error('');
      blockedPanel();
    } else {
      transferView(data.transfer || {}, notice);
      if (localRecovery || clockRecovery) {
        link.href = releases;
        link.textContent = '项目正式发布页 ↗';
      }
      if (refusal && data.transfer?.phase !== 'failed')
        error(Object.hasOwn(transferErrors, refusal) ? transferErrors[refusal] : '本次未开始安装。请重新确认更新。');
    }
    // 不在用户编辑素材时移动页面或抢焦点。已跳过/推迟的通知仍可主动查看。
    if (!offered && !hidden && !document.hidden && level && (restricted || !snooze) &&
        !services.model.busy && !services.model.saving && !services.model.dirty() && !window.scrollY)
      expand(true);
    offered = true;
  }
  function schedule() {
    clearTimeout(timer);
    if (hidden || document.hidden) return;
    // 只刷新本地状态；后台联网由正式启动会话控制，预览及设置页均不触发自动外联。
    const wait = blocked() ? 2000 : state?.transfer?.phase === 'downloading' ? 600 : state?.checking ? 2000 : state?.retryAt > Date.now()
      ? Math.min(60000, Math.max(1000, state.retryAt - Date.now() + 100)) : 60000;
    timer = setTimeout(() => request('status'), wait);
  }
  async function request(action) {
    if (hidden || (active && (active !== 'status' || action === 'status'))) return;
    if (blocked() && !['status', 'close', 'open'].includes(action)) return;
    const old = state;
    let body;
    if (action === 'close') {
      const model = services.model;
      if (model.busy || model.saving || model.options || model.dirty()) {
        error('请先完成素材操作并保存设置，然后再关闭。');
        return;
      }
      body = { action };
    } else if (['open', 'plain', 'staging'].includes(action)) body = { action };
    else if (commands.includes(action)) {
      const t = old?.transfer;
      if (!t || $('updates-' + action).hidden) return;
      body = { action, id: action === 'download' ? t.offer : t.id };
      if (action === 'apply') {
        const model = services.model;
        if (model.busy || model.saving || model.options || model.dirty()) {
          error('请先完成素材操作并保存设置，再更新。');
          return;
        }
        if (!window.confirm('确认更新 ZL-Prelude 至 v' + semver(t.version) +
            '？\n\n请保存工作，退出 ChatGPT（包括托盘），关闭预览和设置窗口。程序不会强制关闭应用。退出后会更新当前目录，保留素材和设置。')) return;
        body.confirmed = true;
        remember(body.id);
        lostReply = false;
        document.body.inert = true;
      }
    }
    const mine = ++ticket;
    active = action;
    if (blocked()) blockedPanel();
    clearTimeout(timer);
    availability();
    if (action === 'check') {
      error('');
      $('updates-status').textContent = '正在检查更新…';
    }
    try {
      const result = body ? await call('updates/command', body, { timeout: action === 'apply' ? 165000 : 15000 })
        : action === 'status'
        ? await call('updates/status' + (attempt ? '?apply=' + attempt : ''), undefined, { timeout: 5000 })
        : action === 'check'
          ? await call('updates/check', {}, { timeout: 25000 })
          : await call('updates/preferences', action === 'auto'
            ? { action, enabled: automatic.checked } : { action, version: old.version });
      if (mine !== ticket || hidden) return;
      if (action === 'close') { hidden = true; window.close(); return; }
      if (action === 'apply') {
        document.body.inert = false;
        lostReply = result?.transfer?.phase === 'unconfirmed';
      }
      render(result, action);
      // Only the direct handoff, never a background refresh or a download.
      if (action === 'open' && direct && !center.hidden && !blocked()) {
        const download = $('updates-download');
        const target = download.hidden ? $('updates-transfer') : download;
        if (!target.hidden) target.scrollIntoView({ block: 'center' });
      }
    } catch (problem) {
      if (mine !== ticket || hidden) return;
      if (action === 'apply') lostReply = true;
      if (blocked()) {
        // Last known ready is NOT evidence that this request was rejected.
        // Keep the monotonic pending state on failure; only readback of our
        // exact receipt can restore controls.
        if (action === 'close' && problem?.code !== 'EDITOR_BUSY') {
          hidden = true;
          window.close();
        }
        blockedPanel();
        if (action === 'close' && problem?.code === 'EDITOR_BUSY') error('请先保存并关闭预览，再关闭此窗口。');
        return;
      }
      if (old) render(old, 'status');
      else {
        $('updates-current').textContent = '无法读取';
        $('updates-status').textContent = '更新中心暂不可用。';
      }
      if (problem?.code === 'UPDATE_CHANGED') {
        error('更新状态已变化，请核对新版本后再操作。');
        state = undefined;
        setTimeout(() => request('status'), 0);
      } else if (problem?.code === 'EDITOR_BUSY') error('请先等素材导入或同步结束，再更新。');
      else if (action === 'plain') error('请从 Windows 开始菜单打开原版 ChatGPT。');
      else if (action === 'staging') error('无法打开暂存文件夹。请保存工作后按 README 检查，不要删除不认识的内容。');
      else error('无法确认本机操作结果，请重新打开「修改图片配置.bat」或从项目发布页手动下载。');
      link.href = releases;
      link.textContent = '手动下载 · GitHub 发布页 ↗';
    } finally {
      if (mine === ticket) {
        if (action === 'apply') document.body.inert = false;
        active = null;
        availability();
        schedule();
      }
    }
  }
  $('updates-staging').addEventListener('click', () => request('staging'));
  toggle.addEventListener('click', () => {
    offered = true;
    expand(center.hidden, true);
    if (!center.hidden) void request('status');
  });
  $('updates-close').addEventListener('click', () => expand(false, true));
  center.addEventListener('keydown', event => {
    if (event.key === 'Escape') expand(false, true);
  });
  for (const key of commands) $('updates-' + key).addEventListener('click', event => {
    if (event.isTrusted && !event.currentTarget.disabled) void request(key);
  });
  $('updates-close-editor').addEventListener('click', event => {
    if (event.isTrusted) void request('close');
  });
  $('updates-handoff').addEventListener('cancel', event => event.preventDefault());
  $('updates-exit').addEventListener('click', () => {
    $('updates-exit').textContent = '若未关闭，请点窗口右上角 ×';
    window.close();
  });
  manual.addEventListener('click', () => request('check'));
  automatic.addEventListener('change', () => request('auto'));
  later.addEventListener('click', () => request('later'));
  skip.addEventListener('click', () => request('skip'));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else void request('status');
  });
  window.addEventListener('pagehide', () => {
    hidden = true;
    clearTimeout(timer);
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) {
      hidden = false;
      void request('status');
    }
  });
  const direct = new URLSearchParams(location.search).get('updates') === '1';
  if (direct || attempt) expand(true);
  if (attempt) { blockedPanel(); availability(); }
  void request(direct && !attempt ? 'open' : 'status');
  return {};
}
