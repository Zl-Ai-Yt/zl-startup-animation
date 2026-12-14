// Signing out reloads the main document. Register the wallpaper before navigation
// with Page.addScriptToEvaluateOnNewDocument for the first paint.
// The full-size poster (a 4K PNG is about 13 MB) still takes a few hundred milliseconds to
// read and decode in a new document. Until it is there, a small copy of the same picture
// (the library's scene cover or thumbnail, inlined), blurred, fills the window instead of
// the skin's flat base colour. The renderer takes over once the poster is decoded
// (renderer.mjs), and the registration ends with the connection that made it.
export function installEarlySkin(config) {
  if (window.top !== window || window.__zlPreludeWindowsExtension || window.__zlPreludeWindowsEarlySkin) return false;
  try {
    if (location.protocol !== config.protocol || location.hostname !== config.host || location.pathname !== config.path)
      return false;
  } catch {
    return false;
  }
  const keys = ['--zl-prelude-windows-wallpaper', '--zl-prelude-windows-wash', '--zl-prelude-windows-fit'];
  const values = [
    `url(${JSON.stringify(config.image)})`,
    String(config.wash),
    config.fit === 'contain' ? 'contain' : 'cover'
  ];
  const style = document.createElement('style');
  style.id = 'zl-prelude-windows-early-skin';
  const hasPlaceholder =
    typeof config.placeholder === 'string' &&
    /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(config.placeholder);
  const fadeMs = hasPlaceholder ? 150 : 0;
  const early = 'html[data-zl-prelude-windows-skin][data-zl-prelude-windows-early]';
  const wash =
    'linear-gradient(rgb(var(--zl-prelude-windows-base) / var(--zl-prelude-windows-wash, 0.58)),rgb(var(--zl-prelude-windows-base) / var(--zl-prelude-windows-wash, 0.58)))';
  // Keep both background images below the real app controls. Only the full
  // poster's opacity moves, so the blurred placeholder need not be repainted.
  style.textContent =
    config.css +
    (hasPlaceholder
      ? `
${early} body{background-color:transparent!important;background-image:none!important}` +
        `
${early}::before,${early}::after{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none;background-repeat:no-repeat;background-position:center;background-size:100% 100%,var(--zl-prelude-windows-fit,cover)}` +
        `
${early}::before{background-image:${wash},url(${JSON.stringify(config.placeholder)});filter:blur(6px);transform:scale(1.02)}` +
        `
${early}::after{background-color:rgb(var(--zl-prelude-windows-base));background-image:${wash},var(--zl-prelude-windows-wallpaper);opacity:0;transition:opacity ${fadeMs}ms ease-out}` +
        `
${early}[data-zl-prelude-windows-early-ready]::after{opacity:1}` +
        `
@media(prefers-reduced-motion:reduce){${early}::after{transition:none}}`
      : '');
  // original: what the document had before this skin, for the renderer to restore on dispose.
  const skin = { applied: false, cancelled: false, original: null, style, fadeMs };
  let observer = null;
  function apply() {
    const root = document.documentElement;
    if (!root || skin.applied || skin.cancelled) return;
    observer?.disconnect();
    observer = null;
    skin.original = {
      attribute: root.getAttribute('data-zl-prelude-windows-skin'),
      properties: keys.map(key => [key, root.style.getPropertyValue(key), root.style.getPropertyPriority(key)])
    };
    keys.forEach((key, index) => root.style.setProperty(key, values[index]));
    root.setAttribute('data-zl-prelude-windows-skin', '');
    root.setAttribute('data-zl-prelude-windows-early', '');
    root.append(style);
    skin.applied = true;
  }
  window.__zlPreludeWindowsEarlySkin = skin;
  if (document.documentElement) apply();
  else {
    observer = new MutationObserver(apply);
    observer.observe(document, { childList: true });
  }
  return true;
}

// config: { image, wash, fit, css, placeholder, protocol, host, path } (see library-runtime.mjs).
export function earlySkinSource(config) {
  return `(${installEarlySkin.toString()})(${JSON.stringify(config)})`;
}
