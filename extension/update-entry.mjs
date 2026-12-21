// Runs in an isolated world on the verified, already-open main surface only.
// No HTML strings, release text, URLs, credentials, requests or IPC in this world.
// Keep this function self-contained: the installed runtime serializes it.
export function mountUpdateEntry(page, level) {
  function mainPage() {
    const url = new URL(location.href);
    return window === window.top && url.protocol === page.protocol && url.hostname === page.host &&
      url.pathname === page.path && !url.username && !url.password && !url.port &&
      !new RegExp(page.excludeRoutes, 'i').test(url.searchParams.get('initialRoute') || '/');
  }
  if (!mainPage()) return null;
  const marker = 'data-zl-prelude-update';
  const native = navigator.windowControlsOverlay;
  const fullscreen = matchMedia('(display-mode: fullscreen)');
  const rootSelector = '#root';
  // Only compare explicitly named controls; never consult the conversation
  // text, accessible tree, title of the window or application data.
  const named = (attributes, values) => attributes.flatMap(a => values.map(v => '[' + a + '="' + v + '" i]')).join(',');
  const control = (labels, tests) => ':is(button,[role="button"]):is(' +
    named(['aria-label', 'title'], labels) + ',' + named(['data-testid'], tests) + ')';
  const minimize = control(['最小化', '最小化窗口', '最小化視窗', 'Minimize', 'Minimize window'],
    ['minimize-window', 'window-minimize', 'titlebar-minimize']);
  const maximize = control(['最大化', '最大化窗口', '最大化視窗', '还原', '还原窗口', '還原', 'Maximize',
    'Maximize window', 'Restore', 'Restore window', 'Restore down'], ['maximize-window', 'window-maximize',
    'titlebar-maximize', 'restore-window', 'window-restore', 'titlebar-restore']);
  const close = control(['关闭', '关闭窗口', '關閉', '關閉視窗', 'Close', 'Close window'],
    ['close-window', 'window-close', 'titlebar-close']);
  const phone = control(['通话', '开始通话', '发起通话', '语音通话', '开始语音通话', '语音模式',
    '开始语音模式', '通話', '開始通話', '語音通話', 'Call', 'Start call', 'Start a call', 'Voice call',
    'Start voice call', 'Voice mode', 'Start voice mode'], ['call-button', 'voice-call-button',
    'start-call-button', 'voice-mode-button']);
  const companion = control(['历史记录', '历史', '设置', '更多', '更多选项', '歷史紀錄', '設定',
    'History', 'Settings', 'More', 'More options'], ['history-button', 'settings-button', 'more-button']);
  const toolbar = 'header,[role="toolbar"],[data-app-shell-header],[data-app-shell-page-header],[data-testid="toolbar"]';
  const titlebar = '[data-app-shell-titlebar],[data-titlebar],[data-testid="titlebar"],[data-testid="window-titlebar"]';
  const excluded = 'article,form,dialog,[role="dialog"],[role="menu"],[contenteditable="true"],[inert],[aria-hidden="true"]';
  const rect = element => element.getBoundingClientRect();
  const visible = element => {
    if (!element?.isConnected || element.closest(excluded)) return false;
    if (element.checkVisibility && !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const box = rect(element);
    return box.width >= 16 && box.height >= 16 && box.top >= -1 && box.left >= -1 &&
      box.bottom <= innerHeight + 1 && box.right <= innerWidth + 1;
  };
  function safeSurface() {
    return level !== 'none' && mainPage() && !document.hidden && !document.fullscreenElement && !fullscreen.matches &&
      innerWidth >= 560 && innerHeight >= 240 && !document.querySelector('dialog[open],[aria-modal="true"]') &&
      visible(document.querySelector(page.shellReadySelector));
  }
  function hit(element, edges = false) {
    if (!visible(element)) return false;
    const { x, y, width, height } = rect(element);
    const at = (a, b) => {
      const target = document.elementFromPoint(x + width * a, y + height * b);
      return !!target && element.contains(target);
    };
    return at(.5, .5) && (!edges || (at(.1, .15) && at(.9, .15) && at(.1, .85) && at(.9, .85)));
  }
  function flexRow(row) {
    if (!row || row.closest('button,a,[role="button"]') || !visible(row)) return false;
    const css = getComputedStyle(row);
    return ['flex', 'inline-flex'].includes(css.display) && css.flexDirection === 'row' &&
      css.flexWrap === 'nowrap' && css.direction === 'ltr' && rect(row).height <= 80;
  }
  function aligned(first, next) {
    const one = rect(first), two = rect(next);
    return two.left >= one.right - .5 && two.left - one.right < 40 &&
      Math.abs(one.top + one.height / 2 - two.top - two.height / 2) < 6;
  }
  function triple(first, second, third) {
    return first.matches(minimize) && second.matches(maximize) && third.matches(close) &&
      hit(first) && hit(second) && hit(third) && aligned(first, second) && aligned(second, third) &&
      rect(first).top < 26 && rect(first).bottom <= 72 && rect(first).left > innerWidth / 2 &&
      innerWidth - rect(third).right < 32;
  }
  // Windows can draw native buttons over a full-width drag row. Use only
  // empty drag space inside the OS web rectangle. Never guess caption widths.
  const buttonWidth = 96, buttonHeight = 26;
  function nativeSlot(row) {
    if (!native?.visible || !flexRow(row) ||
        getComputedStyle(row).getPropertyValue('-webkit-app-region') !== 'drag') return null;
    const area = native.getTitlebarAreaRect(), bar = rect(row);
    const x = area.right - buttonWidth - 8, y = area.top + (area.height - buttonHeight) / 2;
    if (area.top < 0 || area.top >= 26 || area.height < buttonHeight || area.height > 72 ||
        innerWidth - area.right < 60 || x < Math.max(area.left, bar.left, innerWidth / 2) ||
        y < bar.top || y + buttonHeight > bar.bottom || bar.right < area.right - 2) return null;
    // Require unobstructed background across the proposed target, including
    // controls added under the button after a resize or shell replacement.
    for (const dx of [0, 24, 48, 72, buttonWidth - 1]) {
      for (const dy of [0, buttonHeight / 2, buttonHeight - 1]) {
        if (document.elementsFromPoint(x + dx, y + dy).find(n => n !== host) !== row) return null;
      }
    }
    for (const child of row.querySelectorAll('button,a,[role="button"],input,[tabindex]')) {
      const box = rect(child);
      if (box.width && box.height && box.left < x + buttonWidth + 3 && box.right > x - 3 &&
          box.top < y + buttonHeight && box.bottom > y) return null;
    }
    return { x, y };
  }
  function* options(root) {
    // Prefer actual caption controls in a horizontal row, never a guessed
    // rectangle in non-client space. Some builds wrap each button separately.
    for (const first of root.querySelectorAll(minimize)) {
      let before = first;
      for (let n = 0; n < 3 && before && before !== root; n++, before = before.parentElement) {
        const row = before.parentElement;
        if (!flexRow(row)) continue;
        const second = row.querySelector(maximize), third = row.querySelector(close);
        const valid = () => before.parentElement === row && before.contains(first) &&
          row.contains(second) && row.contains(third) && triple(first, second, third);
        if (valid()) yield { row, before, controls: [first, second, third], anchor: first, valid, slot: 'caption' };
      }
    }
    // With native caption controls, require an actual overlay API, reserved
    // right edge AND a verified title row whose layout leaves room.
    if (native?.visible) {
      const area = native.getTitlebarAreaRect();
      const rows = new Set(root.querySelectorAll(titlebar));
      // Borderless apps may use an unnamed draggable title row. Accept it
      // only where the overlay API places web content against the controls.
      let near = document.elementFromPoint(area.right - 2, area.top + area.height / 2);
      for (let n = 0; n < 4 && near && near !== root && root.contains(near); n++, near = near.parentElement) {
        if (getComputedStyle(near).getPropertyValue?.('-webkit-app-region') === 'drag' &&
            rect(near).right >= area.right - 2) rows.add(near);
      }
      for (const row of rows) {
        const slot = nativeSlot(row);
        if (slot) {
          const valid = () => {
            const current = nativeSlot(row);
            return !!current && Math.abs(rect(host).left - current.x) < 1 &&
              Math.abs(rect(host).top - current.y) < 1;
          };
          yield { row, before: null, controls: [], anchor: null, valid, slot: 'drag', point: slot };
        }
        const valid = () => {
          if (!native.visible || !flexRow(row)) return false;
          const area = native.getTitlebarAreaRect(), box = rect(row);
          return area.width > 0 && innerWidth - area.right >= 60 && area.top < 26 &&
            area.height <= 72 && box.left >= area.left - 1 && box.right <= area.right + 1 &&
            box.top >= area.top - 1 && box.bottom <= area.bottom + 1;
        };
        if (valid()) yield { row, before: null, controls: [], anchor: null, valid, slot: 'overlay' };
      }
    }
    for (const first of root.querySelectorAll(phone)) {
      const bar = first.closest(toolbar);
      if (!bar || rect(bar).top > 116) continue;
      let before = first;
      for (let n = 0; n < 3 && before && before !== bar; n++, before = before.parentElement) {
        const row = before.parentElement;
        if (!flexRow(row)) continue;
        const other = row.querySelector(companion);
        const valid = () => before.parentElement === row && before.contains(first) && row.contains(other) &&
          first.matches(phone) && other.matches(companion) && first.closest(toolbar) === bar &&
          hit(first) && hit(other) && rect(first).left > innerWidth / 2 && rect(first).top <= 116 &&
          rect(other).left >= rect(first).right && Math.abs(rect(other).top - rect(first).top) <= 8;
        if (valid()) yield { row, before, controls: [first, other], anchor: first, valid, slot: 'toolbar' };
      }
    }
  }

  const host = document.createElement('span');
  host.style.cssText = 'all:initial!important;display:inline-flex!important;position:static!important;' +
    `flex:0 0 ${buttonWidth}px!important;width:${buttonWidth}px!important;height:${buttonHeight}px!important;align-self:center!important;` +
    'margin:0 3px 0 0!important;pointer-events:auto!important;color:inherit!important;' +
    '-webkit-app-region:no-drag!important;app-region:no-drag!important;';
  const shadow = host.attachShadow({ mode: 'closed' });
  const button = document.createElement('button'), style = document.createElement('style');
  button.type = 'button';
  style.textContent =
    'button{display:flex;align-items:center;justify-content:center;gap:4px;font:600 12px/1 system-ui;white-space:nowrap;position:relative;box-sizing:border-box;width:100%;height:100%;' +
    'background:color-mix(in srgb,currentColor 7%,transparent);border:0;padding:0;color:inherit;border-radius:6px;cursor:pointer;' +
    '-webkit-app-region:no-drag;app-region:no-drag}' +
    'button:hover,button:focus-visible{background:color-mix(in srgb,currentColor 12%,transparent)}' +
    'button:focus-visible{outline:2px solid currentColor;outline-offset:-2px}' +
    'svg,b{pointer-events:none}b{position:absolute;top:1px;right:0;border-radius:100px;' +
    'background:#d82f46;color:white;font:700 11px/13px system-ui;width:13px;height:13px}' +
    'b:empty{width:7px;height:7px;top:2px;right:2px}b[data-level=important]{background:#a74a00}' +
    '@media(forced-colors:active){b{border:1px solid ButtonText}}';
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const icon = document.createElementNS(svg.namespaceURI, 'path');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('aria-hidden', 'true');
  icon.setAttribute('d', 'M10 2.75v10m-4-4 4 4 4-4M3.5 13v3.5h13V13');
  icon.setAttribute('fill', 'none');
  icon.setAttribute('stroke', 'currentColor');
  icon.setAttribute('stroke-width', '1.6');
  icon.setAttribute('stroke-linecap', 'round');
  icon.setAttribute('stroke-linejoin', 'round');
  svg.append(icon);
  const badge = document.createElement('b');
  badge.setAttribute('aria-hidden', 'true');
  button.append(svg, '下载更新', badge);
  shadow.append(style, button);
  let failed = false;
  function paint(next) {
    level = ['normal', 'important', 'mandatory'].includes(next) ? next : 'none';
    const value = failed ? '请运行「修改图片配置.bat」打开更新中心' : 'ZL Prelude · 下载更新';
    button.title = value;
    button.setAttribute('aria-label', value);
    badge.dataset.level = level;
    badge.hidden = !failed && level !== 'important' && level !== 'mandatory';
    badge.textContent = failed ? '?' : level === 'important' || level === 'mandatory' ? '!' : '';
  }

  let active, disposed = false, frame = 0, lease, pending, waitTimer, last = -Infinity, busy = false;
  const changes = new MutationObserver(schedule);
  const sizes = new ResizeObserver(schedule);
  function valid(place) {
    if (button.scrollWidth > button.clientWidth || host.parentElement !== place.row || !flexRow(place.row) || !place.valid() || !hit(host, true)) return false;
    const box = rect(host), row = rect(place.row), anchor = place.anchor && rect(place.anchor);
    const edge = anchor ? anchor.left : native.getTitlebarAreaRect().right;
    return box.width >= 24 && box.height >= 24 && box.left >= row.left - .5 && box.top >= row.top - .5 &&
      box.bottom <= row.bottom + .5 && box.right <= edge && edge - box.right <= 32 &&
      (!anchor || Math.abs(box.top + box.height / 2 - anchor.top - anchor.height / 2) <= 5) &&
      place.row.scrollWidth <= place.row.clientWidth + 1;
  }
  function unmount() {
    changes.disconnect();
    sizes.disconnect();
    host.remove();
    active = null;
  }
  function mount(place) {
    const { row, before, controls } = place;
    // Try only a normal flex item. Roll back synchronously, before paint,
    // if any existing action moved or a reserved hit target was lost.
    const prior = Array.from(new Set([...controls, ...row.querySelectorAll('button,[role="button"],a')]));
    if (prior.length > 32) return false;
    const boxes = prior.map(rect);
    host.setAttribute(marker, place.slot);
    host.style.setProperty('position', place.point ? 'fixed' : 'static', 'important');
    host.style.setProperty('left', place.point ? place.point.x + 'px' : 'auto', 'important');
    host.style.setProperty('top', place.point ? place.point.y + 'px' : 'auto', 'important');
    // In native overlay mode let the *margin* absorb spare space. It
    // remains draggable: never make a strip of the title bar a button.
    host.style.setProperty('margin-left', place.slot === 'overlay' ? 'auto' : '0', 'important');
    row.insertBefore(host, before);
    if (!valid(place) || prior.some((node, i) => {
      const box = rect(node);
      return ['top', 'left', 'width', 'height'].some(k => Math.abs(box[k] - boxes[i][k]) > .75);
    })) {
      host.remove();
      return false;
    }
    active = place;
    sizes.observe(row);
    for (const node of controls) {
      sizes.observe(node);
      changes.observe(node, { attributes: true, attributeFilter: ['aria-label', 'title', 'data-testid', 'hidden'] });
    }
    // Watch only the control strip and its ancestor chain. Never subscribe
    // to streaming messages, read text changes or scan on animation frames.
    for (let node = row; node && node !== document.documentElement; node = node.parentElement) {
      changes.observe(node, { childList: true, attributes: node === row,
        ...(node === row ? { attributeFilter: ['class', 'style', 'hidden'] } : {}) });
    }
    return true;
  }
  function reconcile() {
    frame = 0;
    if (disposed) return;
    try {
      if (!safeSurface()) return unmount();
      if (active && valid(active)) return;
      unmount();
      const root = document.querySelector(rootSelector);
      if (root && !document.querySelector('[' + marker + ']')) {
        for (const place of options(root)) if (mount(place)) break;
      }
    } catch { unmount(); }
  }
  function schedule() {
    if (disposed || frame) return;
    frame = requestAnimationFrame(reconcile);
  }

  function answer(code) {
    clearTimeout(waitTimer);
    const done = pending;
    pending = null;
    done?.(code);
  }
  button.addEventListener('click', event => {
    event.stopPropagation();
    event.preventDefault();
    if (!event.isTrusted || event.button !== 0 || event.altKey || event.metaKey || event.ctrlKey ||
        event.shiftKey || busy || disposed || !pending || !active || !document.hasFocus() ||
        performance.now() - last < 3000) return;
    try {
      if (!safeSurface() || !valid(active)) return;
      if (event.detail > 0 && document.elementFromPoint(event.clientX, event.clientY) !== host) return;
      if (event.detail === 0 && shadow.activeElement !== button) return;
    } catch { return; }
    last = performance.now();
    busy = true;
    answer(1);
  });
  for (const name of ['dblclick', 'pointerdown', 'mousedown', 'mouseup']) {
    button.addEventListener(name, e => e.stopPropagation());
  }
  for (const name of ['keydown', 'keyup']) {
    button.addEventListener(name, e => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); });
  }
  const listeners = [
    [window, 'resize'], [window, 'focus'], [window, 'popstate'], [window, 'hashchange'],
    [document, 'visibilitychange'], [document, 'fullscreenchange'], [fullscreen, 'change'], [native, 'geometrychange']
  ];
  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(lease);
    if (frame) cancelAnimationFrame(frame);
    answer(-1);
    unmount();
    for (const [target, name] of listeners) target?.removeEventListener(name, schedule);
    window.removeEventListener('pagehide', dispose);
    window.removeEventListener('zl-prelude-update-entry-replaced', dispose);
    window.removeEventListener('zl-prelude-windows-appearance-disposed', dispose);
  }
  function pulse(next) {
    if (disposed) return false;
    clearTimeout(lease);
    lease = setTimeout(dispose, 45000);
    paint(next);
    schedule();
    return true;
  }
  for (const [target, name] of listeners) target?.addEventListener(name, schedule);
  // Retire a disconnected owner's lease on this same document immediately.
  // This event can only remove UI, never authorize opening the center.
  window.dispatchEvent(new Event('zl-prelude-update-entry-replaced'));
  window.addEventListener('zl-prelude-update-entry-replaced', dispose);
  window.addEventListener('pagehide', dispose);
  window.addEventListener('zl-prelude-windows-appearance-disposed', dispose);
  pulse(level);
  // Held by object reference in this isolated world, not window or a binding.
  // There is no callable page endpoint. Only return a single bit on trusted
  // activation; do not let the app supply arguments to the native launcher.
  return {
    pulse, dispose,
    wait() {
      if (disposed || pending) return -1;
      return new Promise(resolve => {
        pending = resolve;
        waitTimer = setTimeout(() => answer(0), 25000);
      });
    },
    result(ok) {
      if (disposed) return;
      failed = ok !== true;
      busy = false;
      paint(level);
    }
  };
}
