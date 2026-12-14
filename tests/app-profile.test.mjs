import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { appProfile, validateAppProfile } from '../extension/app-profile.mjs';

const shipped = JSON.parse(readFileSync(new URL('../extension/app-profile.json', import.meta.url), 'utf8'));
const variant = change => {
  const copy = structuredClone(shipped);
  change(copy);
  return copy;
};

test('the shipped profile describes the signed ChatGPT desktop package', () => {
  assert.equal(appProfile.displayName, 'ChatGPT');
  assert.equal(appProfile.package.executable, 'ChatGPT.exe');
  assert.equal(appProfile.package.signer, 'OpenAI');
  assert.match(appProfile.package.family, /^OpenAI\.Codex_/);
  assert.equal(appProfile.page.protocol, 'app:');
  assert.ok(Object.isFrozen(appProfile) && Object.isFrozen(appProfile.package) && Object.isFrozen(appProfile.page));
});

test('unsafe or incomplete profiles are rejected', () => {
  const cases = {
    'unsupported version': p => (p.version = 2),
    'missing signer': p => delete p.package.signer,
    'executable with a directory': p => (p.package.executable = '..\\ChatGPT.exe'),
    'executable with a drive': p => (p.package.executable = 'C:ChatGPT.exe'),
    'absolute Node path': p => (p.package.node = 'C:\\node.exe'),
    'Node path leaving the package': p => (p.package.node = 'resources\\..\\..\\node.exe'),
    'protocol without colon': p => (p.page.protocol = 'app'),
    'relative page path': p => (p.page.path = 'index.html'),
    'invalid route expression': p => (p.page.excludeRoutes = '('),
    'media prefix without trailing slash': p => (p.mediaUrlPrefix = 'app://fs/@fs'),
    'media prefix that is not a URL': p => (p.mediaUrlPrefix = 'fs/@fs/'),
    'missing skin hooks': p => delete p.page.skinHooks,
    'empty skin hook': p => (p.page.skinHooks = ['#root', ''])
  };
  for (const [name, change] of Object.entries(cases))
    assert.throws(() => validateAppProfile(variant(change)), /app-profile\.json/, name);
});

test('the skin hooks are the app elements wallpaper.css styles', () => {
  const css = readFileSync(new URL('../extension/wallpaper.css', import.meta.url), 'utf8');
  for (const hook of appProfile.page.skinHooks) assert.ok(css.includes(hook), `${hook} is not used by wallpaper.css`);
  assert.ok(appProfile.page.skinHooks.includes(appProfile.page.shellReadySelector));
});

test('a Node path inside the package is accepted', () => {
  assert.equal(
    validateAppProfile(variant(p => (p.package.node = 'resources/node/node.exe'))).package.node,
    'resources/node/node.exe'
  );
});
