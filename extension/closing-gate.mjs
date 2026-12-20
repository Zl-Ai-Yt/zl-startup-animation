// Serialized into the parent document by payload.mjs. This is a separate, late gate:
// an opening can have a painted first frame while the application is still hidden.
export function createClosingGate({ shellReadySelector = '[data-app-shell-frame]' } = {}) {
  const stableMs = 300, probeMs = 40, maxFrameMs = 80;
  const blocker = [
    '.startup-loader', 'dialog[open]', '[aria-modal="true"]', '[role="alertdialog"]',
    '[role="dialog"][data-testid*="login" i]', '[role="dialog"][data-testid*="feedback" i]',
    'form[action*="login" i]', '[data-testid="login-form"]', '[data-testid="feedback-dialog"]',
    'input[type="password"]', '[data-testid="feedback-form"]'
  ].join(',');
  const skeleton = '[data-skeleton], .skeleton, [data-testid*="skeleton" i], [class*="skeleton" i]';
  const pending = '[aria-busy="true"], [data-loading="true"], .animate-pulse, [role="progressbar"]';
  const excluded = [
    '[hidden]', '[aria-hidden="true"]', '[inert]', '[data-floating]', '[disabled]', '[aria-disabled="true"]',
    '[readonly]', '[aria-readonly="true"]', '[role="search"]', '[role="searchbox"]', 'nav', 'aside', '[role="dialog"]', skeleton, pending
  ].join(',');
  const chat = '.messaging-root, .thread-pane, [data-testid="composer"], [data-composer], .composer';
  const messages = '[data-message-author-role="assistant"],[data-message-author-role="user"],[data-message-id]';
  let reference, since, lastFrame, lastProbe;
  function reset() {
    reference = null;
    since = lastFrame = lastProbe = -Infinity;
  }
  reset();

  // Read layout only. Never inspect an input value, message string, URL or screenshot.
  function inspect(chatOnly = false) {
    if (!document.body || document.body.hasAttribute('data-desktop-starting') || document.readyState === 'loading')
      return null;
    const width = window.innerWidth, height = window.innerHeight;
    if (!(width > 0 && height > 0)) return null;
    const computed = new Map();
    function appearance(node) {
      if (!computed.has(node)) computed.set(node, window.getComputedStyle(node));
      return computed.get(node);
    }
    // Include inherited fades and clipping containers, not just the leaf's own opacity.
    function box(node, minOpacity = 0.95) {
      if (!node?.isConnected) return null;
      const rect = node.getBoundingClientRect();
      const coords = [rect.left, rect.top, rect.width, rect.height];
      if (!coords.every(Number.isFinite)) return null;
      let x = Math.max(0, rect.left), y = Math.max(0, rect.top),
        right = Math.min(width, rect.left + rect.width), bottom = Math.min(height, rect.top + rect.height),
        opacity = 1;
      for (let current = node; current; current = current.parentElement) {
        const css = appearance(current);
        opacity *= Number(css.opacity);
        if (css.display === 'none' || css.visibility === 'hidden' || css.visibility === 'collapse' ||
            css.contentVisibility === 'hidden' || !(opacity > 0 && opacity >= minOpacity)) return null;
        if (current !== node && css.display !== 'contents') {
          const clipX = css.overflowX && css.overflowX !== 'visible';
          const clipY = css.overflowY && css.overflowY !== 'visible';
          if (clipX || clipY) {
            const clip = current.getBoundingClientRect();
            if (clipX) {
              x = Math.max(x, clip.left);
              right = Math.min(right, clip.left + clip.width);
            }
            if (clipY) {
              y = Math.max(y, clip.top);
              bottom = Math.min(bottom, clip.top + clip.height);
            }
          }
        }
      }
      if (!(right > x && bottom > y)) return null;
      return { node, coords, opacity, width: right - x, height: bottom - y };
    }
    function visibleWithin(scope, selector) {
      for (const item of scope.querySelectorAll(selector)) if (box(item, 0)) return true;
      return false;
    }
    if (visibleWithin(document, blocker)) return null;
    const root = document.querySelector('#root');
    if (!root) return null;
    if (visibleWithin(document, '.desktop-switch-loader')) return null;
    // Desktop uses the same surface for loading, browser handoff and sign-in.
    // A visible login surface also vetoes stale chat DOM during a transition.
    const login = '[data-desktop-login-surface]';
    if (visibleWithin(document, login)) {
      if (chatOnly || visibleWithin(document, [skeleton, pending, '[role="alert"]',
          '[data-error]', '[data-testid*="error" i]', '[aria-invalid="true"]'].join(','))) return null;
      for (const panel of root.querySelectorAll(login)) {
        const surface = box(panel);
        if (!surface || surface.width < 64 || surface.height < 48 || panel.closest(excluded)) continue;
        const title = box(panel.querySelector('h1'));
        if (!title || title.node.closest(excluded)) continue;
        // Desktop v2 action buttons, or its alternate sign-in form. The logo
        // game, cancel/retry and legal links alone are never a login action.
        const form = panel.querySelector('main form');
        const email = form?.querySelector('input[type="email"][autocomplete="email"]');
        const fields = [];
        if (email && !email.readOnly && usable(email)) fields.push(box(email));
        const buttons = fields.length ? form.querySelectorAll('button[type="submit"]')
          : panel.querySelectorAll('button.text-onboarding-body');
        for (const button of buttons) {
          const hit = usable(button);
          if (hit) return [surface, title, hit, ...fields];
        }
      }
      return null;
    }
    function usable(node) {
      if (node.matches(':disabled') || node.closest(excluded) ||
          node.closest('[data-disabled], [data-loading], [aria-busy="true"]') ||
          appearance(node).pointerEvents === 'none') return null;
      const bounds = box(node);
      if (!bounds || bounds.width < 24 || bounds.height < 16) return null;
      const [x,y,w,h] = bounds.coords;
      // The opening itself receives pointer input. Look past only our own
      // overlay and wait control, never through an application modal.
      const top = document.elementsFromPoint(x + w / 2, y + h / 2).find(el =>
        !el.closest('#zl-prelude-windows-extension-overlay, #zl-prelude-windows-closing-wait'));
      return top && node.contains(top) ? bounds : null;
    }
    const mainSelector = '[data-app-shell-main-surface]';
    for (const main of root.querySelectorAll(mainSelector)) {
      const shell = main.closest(shellReadySelector);
      if (!shell || !root.contains(shell) || main.closest(excluded)) continue;
      const surface = box(main);
      if (!surface || visibleWithin(main, skeleton)) continue;
      // A local upload or a streaming message is not an application-wide loader.
      // Block a busy ancestor, a real skeleton, or a loader covering the panel.
      let covered = false;
      for (const item of main.querySelectorAll(pending)) {
        if (item.closest(messages)) continue;
        const layer = box(item, 0);
        if (layer && layer.width >= surface.width * 0.7 && layer.height >= surface.height * 0.6) {
          covered = true;
          break;
        }
      }
      if (covered) continue;
      // display:contents has no box of its own. Keep its identity, check all its
      // inherited styles via box(main), and anchor its geometry to the visible panel.
      const anchors = [root, shell].map(node =>
        appearance(node).display === 'contents' ? { ...surface, node } : box(node)
      );
      anchors.push(surface);
      if (!anchors.every(anchor => anchor && anchor.width >= 64 && anchor.height >= 48)) continue;
      const content = chatContent(main);
      if (content) return [...anchors, content];
    }
    return null;

    function chatContent(main) {
      for (const node of main.querySelectorAll('textarea, [contenteditable]')) {
        if (node.closest(mainSelector) !== main || node.closest(excluded) || node.disabled || node.readOnly ||
            !(node.tagName === 'TEXTAREA' || node.isContentEditable ||
              ['true', '', 'plaintext-only'].includes(node.getAttribute('contenteditable')))) continue;
        // A sidebar filter, feedback textbox or arbitrary editable title isn't a chat surface.
        if (!node.matches('#prompt-textarea, .ProseMirror, [data-testid="composer-text-input"]') &&
            !node.closest(chat)) continue;
        const editor = box(node);
        if (editor && editor.width >= 24 && editor.height >= 8 && appearance(node).pointerEvents !== 'none')
          return editor;
      }
      // Empty wrappers and comment-only nodes have no rendered text rect. Don't use
      // textContent, even to trim whitespace. A decoded in-message image also qualifies.
      function hasContent(parent) {
        for (const child of parent.childNodes) {
          if (child.nodeType === 3) {
            const range = document.createRange();
            range.selectNodeContents(child);
            const rect = range.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0 && rect.left < width && rect.top < height &&
                rect.left + rect.width > 0 && rect.top + rect.height > 0) return true;
          }
          if (child.nodeType !== 1 || child.matches('button, svg, script, style, [role="button"], [aria-hidden="true"]'))
            continue;
          if (!box(child)) continue;
          if (child.tagName === 'IMG' && child.complete && child.naturalWidth > 0) return true;
          if (hasContent(child)) return true;
        }
        return false;
      }
      const history = main.querySelectorAll(messages);
      for (let i = history.length - 1; i >= 0; i--) {
        const node = history[i];
        if (node.closest(mainSelector) !== main || node.closest(excluded)) continue;
        const message = box(node);
        if (message && message.width >= 8 && message.height >= 8 && hasContent(node)) return message;
      }
      return null;
    }
  }
  function sample(final = false) {
    try {
      const now = performance.now();
      if (document.hidden || document.visibilityState === 'hidden' || !Number.isFinite(now)) {
        reset();
        return false;
      }
      // Called once per animation frame. Only measure layout periodically, and always
      // take a fresh sample in the frame which would actually release the shutter.
      if (now < lastFrame || now - lastFrame > maxFrameMs) reset();
      lastFrame = now;
      if (now - lastProbe < probeMs && !(final && reference && now - since >= stableMs)) return false;
      lastProbe = now;
      const current = inspect();
      if (performance.now() - now > maxFrameMs) {
        reset();
        return false;
      }
      if (!current) {
        reference = null;
        return false;
      }
      // Compare to the first sample (not the preceding sample) to catch slow drifts.
      if (!reference || reference.length !== current.length || current.some(({ node, coords, opacity }, i) =>
        node !== reference[i].node || Math.abs(opacity - reference[i].opacity) > 0.020001 ||
        coords.some((value, j) => Math.abs(value - reference[i].coords[j]) > 2)
      )) {
        reference = current;
        since = now;
      }
      return !!final && now - since >= stableMs;
    } catch {
      // The UI may be remounting. A failed probe is never permission to uncover it.
      reset();
      return false;
    }
  }
  // Independent of animation time. Do not let a placement probe advance or
  // reset the opening gate, even when the two overlap.
  function chatAnchor() {
    if (document.hidden || !document.hasFocus()) return null;
    return inspect(true)?.[2]?.node || null;
  }
  return { sample, reset, chatAnchor };
}
