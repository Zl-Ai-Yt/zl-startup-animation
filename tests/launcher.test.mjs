import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertListener, firstPageHold, parseOptions } from '../extension/run-windows.mjs';
import { appProfile, validateAppProfile } from '../extension/app-profile.mjs';

test('launcher switches parse into options', () => {
  assert.deepEqual(parseOptions([]), {
    checkOnly: false,
    attachPort: 0,
    settings: false,
    preview: false,
    installed: false,
    noAnimation: false,
    activateRunning: false
  });
  const options = parseOptions(['--installed', '--attach-port', '9333', '--check-only']);
  assert.equal(options.installed && options.checkOnly, true);
  assert.equal(options.attachPort, 9333);
});

test('invalid or conflicting switches are rejected', () => {
  for (const args of [
    ['--unknown'],
    ['--attach-port'],
    ['--attach-port', '80'],
    ['--attach-port', '70000'],
    ['--attach-port', '9333x'],
    ['--settings', '--preview'],
    ['--settings', '--attach-port', '9333'],
    ['--no-animation', '--preview'],
    ['--activate-running', '--settings']
  ])
    assert.throws(() => parseOptions(args), undefined, args.join(' '));
});

test('the debugging listener must belong to the selected app on loopback', () => {
  const exe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex\\app\\ChatGPT.exe';
  const own = { address: '127.0.0.1', port: 9333, pid: 42, path: exe };
  assert.doesNotThrow(() => assertListener([own], 9333, exe));
  assert.doesNotThrow(() => assertListener([{ ...own, path: exe.toUpperCase() }], 9333, exe));
  for (const records of [
    [],
    null,
    [{ ...own, address: '0.0.0.0' }],
    [{ ...own, port: 9334 }],
    [{ ...own, pid: 0 }],
    [{ ...own, path: 'C:\\Temp\\ChatGPT.exe' }],
    [own, { ...own, path: 'C:\\Temp\\other.exe' }]
  ])
    assert.throws(() => assertListener(records, 9333, exe), undefined, JSON.stringify(records));
});

// The provisional first page is held behind the cover until ChatGPT replaces it.
test('the first page is held longer where a replacement is expected', () => {
  // Remembered for this very app version.
  assert.equal(firstPageHold({ swap: true, exact: true }, true), 12000);
  assert.equal(firstPageHold({ swap: false, exact: true }, true), 0, 'a build known not to replace its page is not held');
  // Remembered from another app version: the best guess, re-checked with the matching limit.
  assert.equal(firstPageHold({ swap: true, exact: false }, false), 12000);
  assert.equal(firstPageHold({ swap: false, exact: false }, true), 4500);
  // Nothing remembered (new runtime-temp): the app profile decides.
  assert.equal(firstPageHold(undefined, true), 12000);
  assert.equal(firstPageHold(undefined, false), 4500);
  assert.equal(firstPageHold(undefined, undefined), 4500);
  // The long hold stays inside the launcher's cover cap and the DOM curtain's lifetime.
  assert.ok(firstPageHold(undefined, true) < 15000);
});

test('the app profile says whether the app replaces its page at startup', () => {
  assert.equal(appProfile.page.startupSwap, true);
  const base = JSON.parse(JSON.stringify(appProfile));
  assert.doesNotThrow(() => validateAppProfile({ ...base, page: { ...base.page, startupSwap: false } }));
  const { startupSwap, ...page } = base.page;
  assert.doesNotThrow(() => validateAppProfile({ ...base, page }), 'optional');
  assert.throws(() => validateAppProfile({ ...base, page: { ...base.page, startupSwap: 'yes' } }));
});
