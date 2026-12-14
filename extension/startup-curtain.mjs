import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// The opening's own mark (index.html .brand-intro path). The launcher cover, this
// curtain and the opening all show it centred at 56 CSS px, so from the click until
// the line art starts the mark never moves or blinks. extension/host/BrandMark.cs
// reads the same path for the native cover.
export const brandMarkFromHtml = html => /class="brand-intro"[\s\S]*?<path[^>]*\sd="([^"]+)"/.exec(html)?.[1] || '';
const brandMarks = new Map();
export function loadBrandMark(root) {
  if (!brandMarks.has(root))
    brandMarks.set(
      root,
      readFile(join(root, 'index.html'), 'utf8')
        .then(brandMarkFromHtml)
        .catch(() => '')
    );
  return brandMarks.get(root);
}

// A small, temporary first-paint cover. It contains no artwork or app state.
export function installStartupCurtain(token, expiresAt = Date.now() + 25000, mark = '') {
  if (window.top !== window || window.__zlPreludeWindowsExtension) return { installed: false };
  // A late CDP acknowledgement must not leave an old navigation script able to
  // cover a later visit after this launch has already ended.
  if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) return { installed: false, expired: true };
  if (window.__zlPreludeWindowsStartupSkipped === true) return { installed: false, skipped: true };
  if (window.__zlPreludeWindowsStartupCurtain) return { installed: true, owned: false };
  const node = document.createElement('div');
  node.id = 'zl-prelude-windows-early-startup-curtain';
  node.setAttribute('aria-hidden', 'true');
  node.style.cssText =
    'all:initial!important;position:fixed!important;inset:0!important;background:#000!important;opacity:1!important;visibility:visible!important;z-index:2147483647!important;pointer-events:auto!important;color-scheme:dark!important;-webkit-app-region:drag!important;';
  if (typeof mark === 'string' && /^[MmLlHhVvCcZz0-9.,\s+-]{16,16384}$/.test(mark)) {
    const ns = 'http://www.w3.org/2000/svg',
      svg = document.createElementNS(ns, 'svg'),
      path = document.createElementNS(ns, 'path');
    svg.setAttribute('viewBox', '0 0 21 21');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.cssText =
      'all:initial!important;position:absolute!important;left:50%!important;top:50%!important;width:56px!important;height:56px!important;margin:-28px 0 0 -28px!important;display:block!important;pointer-events:none!important;';
    path.setAttribute('fill', '#ffffff');
    path.setAttribute('d', mark);
    svg.append(path);
    node.append(svg);
  }
  let observer = null,
    timer,
    closed = false;
  const api = { token, release };
  function release() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    observer?.disconnect();
    node.remove();
    window.removeEventListener('keydown', keyboard, true);
    if (window.__zlPreludeWindowsStartupCurtain === api) delete window.__zlPreludeWindowsStartupCurtain;
  }
  function keyboard(event) {
    if (event.key === 'Escape') {
      window.__zlPreludeWindowsStartupSkipped = true;
      release();
    }
  }
  function mount() {
    if (document.documentElement && !closed) {
      document.documentElement.append(node);
      observer?.disconnect();
    }
  }
  window.__zlPreludeWindowsStartupCurtain = api;
  window.addEventListener('keydown', keyboard, true);
  if (document.documentElement) mount();
  else {
    observer = new MutationObserver(mount);
    observer.observe(document, { childList: true });
  }
  // A disconnected launcher must never leave the user's window covered forever.
  timer = setTimeout(release, Math.max(0, expiresAt - Date.now()));
  return { installed: true, owned: true };
}

export function startupCurtainSource(token, expiresAt = Date.now() + 25000, mark = '') {
  return `(${installStartupCurtain.toString()})(${JSON.stringify(token)},${JSON.stringify(expiresAt)},${JSON.stringify(mark || '')})`;
}

// This confirms DOM coverage across two rendering opportunities, not physical
// desktop presentation. The native launcher still needs a bounded fallback.
export function waitForStartupCover(token, timeoutMs = 2000) {
  return new Promise(resolve => {
    let timer,
      animationFrame = 0,
      finished = false,
      coveredFrames = 0;
    function finish(ready, reason) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      cancelAnimationFrame(animationFrame);
      resolve({ ready, reason });
    }
    function opaque(node) {
      if (!node?.isConnected) return false;
      const style = getComputedStyle(node),
        bounds = node.getBoundingClientRect();
      return (
        style.visibility === 'visible' &&
        style.display !== 'none' &&
        Number(style.opacity) === 1 &&
        /^(?:rgb\(0, 0, 0\)|rgba\(0, 0, 0, 1\))$/.test(style.backgroundColor) &&
        bounds.left <= 0 &&
        bounds.top <= 0 &&
        bounds.right >= innerWidth &&
        bounds.bottom >= innerHeight
      );
    }
    function probe() {
      if (finished) return;
      const owned = window.__zlPreludeWindowsStartupCurtain?.token === token;
      const covered =
        (owned && opaque(document.getElementById('zl-prelude-windows-early-startup-curtain'))) ||
        (!!window.__zlPreludeWindowsExtension &&
          (opaque(document.getElementById('zl-prelude-windows-startup-cover')) ||
            opaque(document.getElementById('zl-prelude-windows-extension-overlay'))));
      coveredFrames = covered ? coveredFrames + 1 : 0;
      if (coveredFrames >= 2) return finish(true, 'opaque-dom-two-frames');
      animationFrame = requestAnimationFrame(probe);
    }
    timer = setTimeout(() => finish(false, 'paint-timeout'), Math.max(1, Math.min(2000, timeoutMs)));
    animationFrame = requestAnimationFrame(probe);
  });
}

export function startupCoverReadySource(token, timeoutMs = 2000) {
  return `(${waitForStartupCover.toString()})(${JSON.stringify(token)},${JSON.stringify(timeoutMs)})`;
}

export function releaseStartupCurtainSource(token) {
  return `(()=>{const cover=window.__zlPreludeWindowsStartupCurtain;if(cover?.token===${JSON.stringify(token)})cover.release();})()`;
}
