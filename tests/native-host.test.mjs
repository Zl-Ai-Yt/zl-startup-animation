import { test } from 'node:test';
import { testOutput } from './test-output.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Builds extension\host\*.cs into this run's scratch folder (tests/test-output.mjs; the
// installed extension\startup-host.exe is never touched) and runs its self-test there.
const root = fileURLToPath(new URL('..', import.meta.url));
const output = testOutput;
const exe = join(output, 'host', 'startup-host.exe');
const report = join(output, 'host-self-test.json');
const csc = join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');

test('the native launcher builds and passes its self-test', { skip: !existsSync(csc) && 'csc.exe not found' }, () => {
  mkdirSync(join(output, 'host'), { recursive: true });
  const build = spawnSync(
    'cmd.exe',
    ['/d', '/s', '/c', `""${join(root, 'extension', 'host', 'build.cmd')}" "${exe}""`],
    {
      windowsVerbatimArguments: true,
      encoding: 'utf8',
      timeout: 120000
    }
  );
  assert.equal(build.status, 0, build.stdout + build.stderr);
  const run = spawnSync(exe, ['--self-test', '--report', report], { timeout: 60000 });
  const result = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(run.status, 0, JSON.stringify(result));
  assert.equal(result.exitCode, 0);
  assert.equal(result.product, 'ZL-Prelude-Windows');
  assert.equal(result.productVersion, '1.0.0');
  assert.equal(result.schema, 1);
  assert.ok(result.selfTestPassedMs > 0, JSON.stringify(result));
});

test('the startup window follows the drag through a native window replacement and handoff', { skip: !existsSync(csc) }, () => {
  mkdirSync(output, { recursive: true });
  const dir = mkdtempSync(join(output, 'cover-drag-'));
  const harness = join(dir, 'cover-drag.exe');
  const build = spawnSync(csc, [
    '/nologo', '/optimize+', '/platform:x64', '/codepage:65001', '/main:ZLPreludeWindows.DragTests',
    '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.Xml.dll', `/out:${harness}`,
    join(root, 'extension', 'host', '*.cs'), join(root, 'tests', 'cover-drag.cs')
  ], { encoding: 'utf8', timeout: 60000 });
  assert.equal(build.status, 0, build.stdout + build.stderr);
  const run = spawnSync(harness, [dir], { encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 0, run.error?.message || run.stdout + run.stderr);
});
