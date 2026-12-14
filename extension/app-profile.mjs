// Everything specific to the target desktop app lives in app-profile.json: package identity,
// signer, main page address, the "shell is ready" selector and the local file protocol.
// The native launcher (extension/host/AppProfile.cs) and PowerShell helpers read the same file.
import { readFileSync } from 'node:fs';

const fail = message => {
  throw new Error(`app-profile.json: ${message}`);
};
const text = value => (typeof value === 'string' && value.length > 0 && value.length < 512 ? value : null);

export function validateAppProfile(value) {
  if (!value || value.version !== 1) fail('unsupported version');
  const { package: pkg, page } = value;
  for (const key of ['name', 'family', 'executable', 'productName', 'signer', 'node'])
    if (!text(pkg?.[key])) fail(`package.${key} is required`);
  for (const key of ['protocol', 'host', 'path', 'shellReadySelector'])
    if (!text(page?.[key])) fail(`page.${key} is required`);
  // Same rules as extension/host/AppProfile.cs.
  if (/[\\/:]/.test(pkg.executable)) fail('package.executable must be a file name');
  if (/^([a-z]:|[\\/])/i.test(pkg.node) || pkg.node.split(/[\\/]/).includes('..'))
    fail('package.node must stay inside the app package');
  if (!/^[a-z][a-z0-9+.-]*:$/i.test(page.protocol)) fail('page.protocol must look like "app:"');
  if (!page.path.startsWith('/')) fail('page.path must start with "/"');
  if (typeof page.excludeRoutes !== 'string') fail('page.excludeRoutes must be a string');
  // Whether this app replaces its main page shortly after it starts (run-windows.mjs
  // firstPageHold). Optional: what the last launches showed is remembered and wins.
  if (page.startupSwap !== undefined && typeof page.startupSwap !== 'boolean')
    fail('page.startupSwap must be true or false');
  try {
    new RegExp(page.excludeRoutes, 'i');
  } catch {
    fail('page.excludeRoutes is not a valid regular expression');
  }
  // App elements extension/wallpaper.css styles; tools/compat-check.mjs verifies them.
  if (!Array.isArray(page.skinHooks) || !page.skinHooks.every(text)) fail('page.skinHooks must list selectors');
  if (!text(value.displayName) || !text(value.mediaUrlPrefix)) fail('displayName and mediaUrlPrefix are required');
  if (!URL.canParse(value.mediaUrlPrefix) || !value.mediaUrlPrefix.endsWith('/'))
    fail('mediaUrlPrefix must be an absolute URL ending in "/"');
  return Object.freeze({
    ...value,
    package: Object.freeze({ ...pkg }),
    page: Object.freeze({ ...page, skinHooks: Object.freeze([...page.skinHooks]) })
  });
}

export const appProfile = validateAppProfile(
  JSON.parse(readFileSync(new URL('./app-profile.json', import.meta.url), 'utf8'))
);
