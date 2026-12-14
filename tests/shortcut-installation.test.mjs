import { test } from 'node:test';
import { testOutput } from './test-output.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// Runs tests\shortcut-uninstall.ps1: the real uninstall code against throw-away folders under
// the tests' scratch folder (the real desktop and a real installation are never touched).
const root = dirname(dirname(fileURLToPath(import.meta.url)));

test('uninstalling removes its own shortcut even after Windows saved it again, and leaves a repointed one alone', async () => {
  const output = join(testOutput, 'uninstall');
  await mkdir(output, { recursive: true });
  const { stdout } = await promisify(execFile)(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'tests', 'shortcut-uninstall.ps1'), '-Package', root, '-Output', output],
    {
      timeout: 120000,
      windowsHide: true,
      // As 删除动画.bat does: a test run started from PowerShell 7 must not hand its
      // module path to Windows PowerShell (Get-FileHash would not load).
      env: {
        ...process.env,
        PSModulePath: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')
      }
    }
  );
  const cases = Object.fromEntries(
    stdout
      .split(/\r?\n/)
      .filter(line => line.startsWith('{'))
      .map(line => JSON.parse(line))
      .map(entry => [entry.name, entry])
  );
  assert.deepEqual(Object.keys(cases).sort(), ['created-removed', 'created-repointed', 'created-rewritten', 'replaced-rewritten']);
  // Windows saves a .lnk again on its own (it refreshes what it keeps about the target): the
  // bytes differ from the recorded hash, the shortcut is still the package's own.
  assert.deepEqual(cases['created-rewritten'], { name: 'created-rewritten', bytesChanged: true, uninstalled: true, conflicts: 0, starts: null, record: false });
  // The shortcut that had been there before the installation comes back.
  assert.deepEqual(cases['replaced-rewritten'], { name: 'replaced-rewritten', bytesChanged: true, uninstalled: true, conflicts: 0, starts: 'notepad.exe', record: false });
  // Somebody else's change is not undone, and the record stays so nothing is lost.
  assert.deepEqual(cases['created-repointed'], { name: 'created-repointed', bytesChanged: true, uninstalled: false, conflicts: 1, starts: 'notepad.exe', record: true });
  // A created shortcut the user already deleted is no obstacle.
  assert.deepEqual(cases['created-removed'], { name: 'created-removed', bytesChanged: false, uninstalled: true, conflicts: 0, starts: null, record: false });
});
