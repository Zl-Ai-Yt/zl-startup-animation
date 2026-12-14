import test from 'node:test';
import { testOutput } from './test-output.mjs';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const source = dirname(dirname(fileURLToPath(import.meta.url)));
const compiler = join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const holder = `using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
class Holder {
    static void Main(string[] args) {
        string child = Environment.GetEnvironmentVariable("FIXTURE_CHILD");
        if (!String.IsNullOrEmpty(child)) {
            var info = new ProcessStartInfo(child, Environment.GetEnvironmentVariable("FIXTURE_ARGS")) { UseShellExecute = false, CreateNoWindow = true };
            info.EnvironmentVariables.Remove("FIXTURE_CHILD");
            info.EnvironmentVariables.Remove("FIXTURE_LOCK");
            using (var proc = Process.Start(info)) File.WriteAllText(Environment.GetEnvironmentVariable("FIXTURE_PID"), proc.Id.ToString());
        }
        var name = Environment.GetEnvironmentVariable("FIXTURE_LOCK");
        using (var file = String.IsNullOrEmpty(name) ? null : new FileStream(name, FileMode.Create, FileAccess.Write, FileShare.None))
            for (int i = 0; i < 2400 && !File.Exists(Environment.GetEnvironmentVariable("FIXTURE_DONE")); i++) Thread.Sleep(50);
    }
}`;

test('double-click uninstall releases the package even without shortcuts and leaves other applications running', {
  skip: !existsSync(compiler), timeout: 60000
}, async () => {
  const output = testOutput;
  await mkdir(output, { recursive: true });
  const dir = await mkdtemp(join(output, 'uninstall processes-'));
  const pkg = join(dir, '带 空格的动画'), sibling = pkg + '-other';
  const profile = join(pkg, 'Windows', 'settings-browser-profile');
  const host = join(pkg, 'extension', 'startup-host.exe'), browser = join(dir, 'msedge.exe'), app = join(dir, 'ChatGPT.exe');
  const ownedScript = join(pkg, 'extension', 'installed-session.mjs');
  const otherScript = join(sibling, 'extension', 'installed-session.mjs');
  await Promise.all([dirname(host), dirname(otherScript), profile, join(pkg, 'tools'), join(pkg, 'Windows', 'runtime-temp')].map(p => mkdir(p, { recursive: true })));
  for (const file of ['删除动画.bat', 'tools/install-animation.ps1', 'tools/shortcut-installation.psm1', 'extension/app-profile.json']) {
    await copyFile(join(source, file), join(pkg, file));
  }
  await writeFile(join(dir, 'holder.cs'), holder);
  execFileSync(compiler, ['/nologo', '/target:winexe', '/out:' + host, join(dir, 'holder.cs')], { windowsHide: true });
  await Promise.all([app, browser].map(file => copyFile(host, file)));
  for (const script of [ownedScript, otherScript, join(pkg, 'extension', 'run-windows.mjs'), join(pkg, 'tools', 'compat-check.mjs')]) {
    await writeFile(script, 'setInterval(() => {}, 10000);');
  }
  const guard = join(profile, 'keep-settings.txt');
  await writeFile(guard, 'keep');
  const children = [], done = join(dir, 'finished');
  function start(exe, args, env = {}, options = {}) {
    const child = spawn(exe, args, { cwd: dir, env: { ...process.env, FIXTURE_DONE: done, ...env }, stdio: 'ignore', windowsHide: true, ...options });
    children.push(child);
    return child;
  }
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const waitFor = async predicate => {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await delay(40);
    }
    assert.fail('fixture did not reach expected state');
  };
  const batch = join(pkg, '删除动画.bat');
  const runBatch = flag => new Promise((resolve, reject) => {
    const cmd = start('cmd.exe', ['/d', '/s', '/c', `""${batch}"${flag ? ' ' + flag : ''}"`], {},
      { cwd: pkg, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    for (const s of [cmd.stdout, cmd.stderr]) { s.setEncoding('utf8'); s.on('data', part => log += part); }
    cmd.on('error', reject);
    cmd.on('close', code => code === 0 ? resolve() : reject(new Error(log || 'batch exited ' + code)));
  });
  try {
    const locked = join(pkg, 'Windows', 'held.bin');
    const appPidFile = join(dir, 'app.pid'), rendererPidFile = join(dir, 'renderer.pid');
    const launcher = start(host, [], { FIXTURE_LOCK: locked, FIXTURE_CHILD: app, FIXTURE_ARGS: '', FIXTURE_PID: appPidFile });
    const editor = start(browser, ['--user-data-dir=' + profile], { FIXTURE_CHILD: browser, FIXTURE_ARGS: '--type=renderer', FIXTURE_PID: rendererPidFile });
    const runner = start(process.execPath, [ownedScript]);
    const settings = start(process.execPath, [join(pkg, 'extension', 'run-windows.mjs'), '--settings']);
    const compat = start(process.execPath, [join(pkg, 'tools', 'compat-check.mjs')]);
    const orphan = start(browser, ['--type=crashpad-handler', '--database=' + join(profile, 'Crashpad')]);
    const other = start(process.execPath, [otherScript]);
    const unrelated = start(process.execPath, ['-e', 'setInterval(() => {}, 10000)', ownedScript]);
    const personal = start(browser, ['--user-data-dir=' + profile + '-other']);
    // Edge relaunches itself in the background (startup boost) when the settings window
    // closes. That browser names no folder; it runs on the redirected LOCALAPPDATA profile.
    const relaunchPidFile = join(dir, 'relaunch.pid'), backgroundChildPidFile = join(dir, 'background-child.pid');
    const relauncher = start(browser, ['--user-data-dir=' + profile], {
      FIXTURE_CHILD: browser, FIXTURE_ARGS: '--no-startup-window', FIXTURE_PID: relaunchPidFile
    });
    // One whose settings window closed long ago: only its crash handler names the package.
    const background = start(browser, ['--no-startup-window'], {
      FIXTURE_CHILD: browser,
      FIXTURE_ARGS: `--type=crashpad-handler "--database=${join(profile, 'local-appdata', 'Microsoft', 'Edge', 'User Data', 'Crashpad')}"`,
      FIXTURE_PID: backgroundChildPidFile
    });
    const personalBackground = start(browser, ['--no-startup-window'], {
      FIXTURE_CHILD: browser, FIXTURE_ARGS: `--type=crashpad-handler "--database=${profile}-other\\Crashpad"`,
      FIXTURE_PID: join(dir, 'personal-background-child.pid')
    });
    // Simulate an installer that stays in the package at its final console prompt.
    const oldBatch = join(pkg, '启动动画.bat');
    await writeFile(oldBatch, '@echo off\r\nset /p wait=\r\n');
    const paused = start('cmd.exe', ['/d', '/s', '/c', `""${oldBatch}""`], {}, {
      cwd: pkg, windowsVerbatimArguments: true, stdio: ['pipe', 'ignore', 'ignore']
    });
    const personalChildPidFile = join(dir, 'personal-background-child.pid');
    await waitFor(() =>
      [locked, appPidFile, rendererPidFile, relaunchPidFile, backgroundChildPidFile, personalChildPidFile].every(file => existsSync(file))
    );
    const personalChildPid = Number(await readFile(personalChildPidFile, 'utf8'));
    const appPid = Number(await readFile(appPidFile, 'utf8')), rendererPid = Number(await readFile(rendererPidFile, 'utf8'));
    const relaunchedPid = Number(await readFile(relaunchPidFile, 'utf8'));
    const backgroundChildPid = Number(await readFile(backgroundChildPidFile, 'utf8'));
    const ours = [launcher.pid, editor.pid, runner.pid, settings.pid, compat.pid, orphan.pid, paused.pid, rendererPid,
      relauncher.pid, relaunchedPid, background.pid, backgroundChildPid];
    const others = [appPid, other.pid, unrelated.pid, personal.pid, personalBackground.pid, personalChildPid];
    await runBatch('-CheckOnly');
    assert.ok([...ours, ...others].every(alive), 'check only leaves every process running');
    await runBatch('');
    assert.deepEqual(ours.filter(alive), [], 'all package-owned processes exited');
    assert.ok(others.every(alive), 'desktop app, other copy, ordinary Node and personal browser survive');
    assert.equal(await readFile(guard, 'utf8'), 'keep');
    await runBatch('');
    await rename(pkg, pkg + '-released');
  } finally {
    await writeFile(done, '');
    for (const child of children) if (child.exitCode === null) child.kill();
  }
});
