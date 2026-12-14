// Page-side part of the compatibility self-check (tools/compat-check.mjs): does the skin
// still let the wallpaper show through? Checking that the elements the skin styles exist is
// not enough. ChatGPT 26.1201 kept every one of them, yet declared its surface colours again
// on inner components, and an opaque panel covered the whole chat.
//
// skinCoverage runs in the app's page (serialized with toString). With apply set it puts the
// skin on the way the renderer does: the stylesheet, the root attribute and an empty wallpaper
// layer in front of #root. It then looks for large opaque backgrounds over the main panel and
// the sidebar, and takes everything off again before it returns. All of it happens in one
// task, so the page never paints the skin. Without apply it only measures (the page already
// carries the skin).
//
// Only the panel areas and their ancestors are looked at: menus and dialogs are portaled
// outside them and keep their opaque colours on purpose. Small opaque widgets (buttons, code
// blocks, pictures) are fine; a background counts when it covers at least a quarter of a
// panel. The result also lists colour tokens the skin overrides that the app no longer uses.
export function skinCoverage(css, { apply = true, minCover = 0.25, opaque = 0.9 } = {}) {
  const root = document.documentElement,
    body = document.body;
  const added = [];
  const attribute = root.getAttribute('data-zl-prelude-windows-skin');
  if (apply) {
    const style = document.createElement('style');
    style.textContent = css;
    (document.head || root).append(style);
    const layer = document.createElement('div');
    layer.className = 'zl-prelude-windows-wallpaper-layer';
    body.prepend(layer);
    added.push(style, layer);
    root.setAttribute('data-zl-prelude-windows-skin', '');
  }
  try {
    const alpha = color => {
      const match = /rgba?\(([^)]+)\)/.exec(color);
      if (!match) return color === 'transparent' ? 0 : 1;
      const parts = match[1].split(/[\s,/]+/).filter(Boolean);
      if (parts.length < 4) return 1;
      const value = parts[3];
      return value.endsWith('%') ? parseFloat(value) / 100 : parseFloat(value);
    };
    const describe = element => {
      const classes = [...element.classList]
        .slice(0, 2)
        .map(name => '.' + name)
        .join('');
      const data = [...element.attributes]
        .map(item => item.name)
        .filter(name => name.startsWith('data-'))
        .slice(0, 2)
        .map(name => `[${name}]`)
        .join('');
      return element.tagName.toLowerCase() + (element.id ? '#' + element.id : '') + classes + data;
    };
    const regions = [
      ['主区域', '[data-app-shell-main-surface]'],
      ['侧栏', '.app-shell-left-panel']
    ]
      .map(([name, selector]) => {
        const element = document.querySelector(selector);
        const rect = element?.getBoundingClientRect();
        return element && rect.width > 0 && rect.height > 0 ? { name, selector, element, rect } : null;
      })
      .filter(Boolean);
    const blockers = [];
    for (const region of regions) {
      const candidates = new Set();
      for (let node = region.element; node && node !== body; node = node.parentElement) candidates.add(node);
      for (const node of region.element.querySelectorAll('*')) candidates.add(node);
      const area = region.rect.width * region.rect.height;
      for (const element of candidates) {
        if (added.includes(element) || element.classList.contains('zl-prelude-windows-wallpaper-layer')) continue;
        const style = getComputedStyle(element);
        if (style.display === 'none' || style.visibility !== 'visible' || parseFloat(style.opacity) < 0.5) continue;
        const color = style.backgroundColor;
        if (alpha(color) < opaque) continue;
        const rect = element.getBoundingClientRect();
        const width = Math.min(rect.right, region.rect.right) - Math.max(rect.left, region.rect.left);
        const height = Math.min(rect.bottom, region.rect.bottom) - Math.max(rect.top, region.rect.top);
        if (width <= 0 || height <= 0) continue;
        const cover = (width * height) / area;
        if (cover >= minCover)
          blockers.push({ region: region.name, element: describe(element), color, cover: Math.round(cover * 100) });
      }
    }
    // Colour tokens the skin overrides, and whether any of the app's own rules still use them.
    const tokens = [...new Set(css.match(/--(?:app|color|chat|composer)-[\w-]+(?=\s*:)/g) || [])];
    let appCss = '';
    for (const sheet of [...document.styleSheets, ...(document.adoptedStyleSheets || [])]) {
      // Skip the skin itself: the one added here and the renderer's (ids zl-prelude-windows-…).
      if (added.includes(sheet.ownerNode) || /^zl-prelude-windows-/.test(sheet.ownerNode?.id || '')) continue;
      try {
        for (const rule of sheet.cssRules) appCss += rule.cssText + '\n';
      } catch {
        // A sheet the page cannot read: it is not the app's own.
      }
    }
    const unusedTokens = tokens.filter(token => !appCss.includes(token));
    return { regions: regions.map(region => region.name), blockers, tokens: tokens.length, unusedTokens };
  } finally {
    for (const node of added) node.remove();
    if (apply)
      attribute === null
        ? root.removeAttribute('data-zl-prelude-windows-skin')
        : root.setAttribute('data-zl-prelude-windows-skin', attribute);
  }
}
