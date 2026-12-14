import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const css = await readFile(new URL('../extension/wallpaper.css', import.meta.url), 'utf8');
const block = selector => {
  const at = css.indexOf(selector + ' {');
  assert.ok(at >= 0, 'missing rule: ' + selector);
  return css.slice(at, css.indexOf('}', at));
};

// ChatGPT 26.1201: the assistant's messaging page sets its own data-theme inside the main
// panel and declares the surface tokens again there, opaque, which hid the wallpaper behind
// the whole chat. The skin gives themed components in the main panel the root's surfaces.
test('themed components inside the main panel get the transparent surfaces, menus do not', () => {
  const themed = block('html[data-zl-prelude-windows-skin] [data-app-shell-main-surface] [data-theme]');
  for (const token of ['--app-color-background-surface', '--color-surface', '--color-token-main-surface-primary', '--chat-background-color'])
    assert.match(themed, new RegExp(token + ':\\s*transparent !important'), token);
  assert.doesNotMatch(themed, /--zl-prelude-windows-base\s*:/, 'the light/dark base stays on the root');
  assert.doesNotMatch(themed, /(^|[\s;{])background\s*:/, 'no opaque fill on themed elements');
  assert.match(css, /\[data-app-shell-main-surface\] \.messaging-root:not\(\[data-floating\]\)/);
  assert.match(css, /:where\(\.messaging-root:not\(\[data-floating\]\)\) \.thread-pane/);
  // Only inside the main panel: menus and dialogs are portaled elsewhere and stay opaque.
  assert.doesNotMatch(css, /^html\[data-zl-prelude-windows-skin\] \[data-theme\] \{/m);
});
