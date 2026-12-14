import { execFile as rawExec } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachAnimation } from './attach.mjs';
import { buildInjection, readOpening } from './payload.mjs';
import { createLibraryRuntime } from './library-runtime.mjs';
import { appProfile } from './app-profile.mjs';

const exec = promisify(rawExec);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const powershell = join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe'
);
// A caller running PowerShell 7 may export incompatible module paths to PS 5.1.
const helperTemp = join(root, 'Windows/runtime-temp');
const powershellEnv = {
  ...process.env,
  TEMP: helperTemp,
  TMP: helperTemp,
  PSModulePath: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')
};
powershellEnv.PSModuleAnalysisCachePath = join(helperTemp, 'module-analysis.cache');

async function ensureHelperTemp() {
  for (const path of [root, join(root, 'Windows'), helperTemp]) {
    try {
      if ((await lstat(path)).isSymbolicLink()) throw new Error(`Linked helper directory: ${path}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  await mkdir(helperTemp, { recursive: true });
}

export function parseOptions(args) {
  const options = {
    checkOnly: false,
    attachPort: 0,
    settings: false,
    preview: false,
    installed: false,
    noAnimation: false,
    activateRunning: false
  };
  const switches = {
    '--check-only': 'checkOnly',
    '--settings': 'settings',
    '--preview': 'preview',
    '--installed': 'installed',
    '--no-animation': 'noAnimation',
    '--activate-running': 'activateRunning'
  };
  for (let i = 0; i < args.length; i++) {
    const name = args[i];
    if (Object.hasOwn(switches, name)) {
      options[switches[name]] = true;
      continue;
    }
    if (name !== '--attach-port' || !args[i + 1] || args[i + 1].startsWith('--'))
      throw new Error(`Invalid option: ${name}`);
    const value = args[++i];
    if (!/^\d+$/.test(value) || Number(value) < 1024 || Number(value) > 65535)
      throw new Error('Invalid debugging port.');
    options.attachPort = Number(value);
  }
  if (options.settings && options.preview) throw new Error('Settings and preview modes cannot be combined.');
  if (options.attachPort && (options.preview || options.settings))
    throw new Error('Editor modes cannot attach to an application.');
  if (options.noAnimation && (options.settings || options.preview || options.attachPort))
    throw new Error('No-animation mode cannot be combined with editor or attach options.');
  if (options.activateRunning && (options.settings || options.preview || options.attachPort))
    throw new Error('Activate-running mode cannot be combined with editor or attach options.');
  return options;
}

export function assertListener(records, port, executable) {
  if (!Array.isArray(records) || !records.length)
    throw new Error('Waiting for the selected ChatGPT debugging listener.');
  for (const record of records) {
    if (
      record.address !== '127.0.0.1' ||
      record.port !== port ||
      !Number.isInteger(record.pid) ||
      record.pid <= 0 ||
      !record.path ||
      resolve(record.path).toLowerCase() !== resolve(executable).toLowerCase()
    ) {
      throw new Error('The debugging listener is not owned exclusively by the selected ChatGPT on 127.0.0.1.');
    }
  }
}

// How long (ms of page age) the provisional first page is kept behind the cover while its
// replacement is awaited; 0 = start the opening at once.
//   hint: what earlier launches showed — { swap, exact } where exact means "this very app
//         version" — or undefined when nothing is remembered (first launch after an update
//         of the animation, whose runtime-temp is new).
//   profileSwaps: app-profile.json page.startupSwap.
// Session refresh can replace the first document several seconds after the window
// appears. Wait for a predicted swap so the opening plays once.
export function firstPageHold(hint, profileSwaps) {
  if (hint && hint.exact && hint.swap === false) return 0;
  const expected = hint ? hint.swap === true : profileSwaps === true;
  return expected ? 12000 : 4500;
}

// Host operations (discovery, signature checks, launch, debugging-listener ownership) are
// done only by the verified native launcher, extension\startup-host.exe, which passes them
// to this runner over its private pipe (installed-session.mjs). There is no second
// implementation to keep in step with it.
export async function installedHost() {
  throw new Error(
    '\u8BF7\u4ECE\u684C\u9762\u5FEB\u6377\u65B9\u5F0F\u6216 extension\\startup-host.exe \u542F\u52A8\u52A8\u753B\u3002'
  );
}

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(error => (error ? reject(error) : resolvePort(port)));
    });
  });
}

async function openEditor(url) {
  const { openSettingsBrowser } = await import('../tools/editor-launch.mjs');
  await openSettingsBrowser({ root, url });
}

// Injectable helpers let tests exercise launcher branches without opening a user's app.
export async function main(args = process.argv.slice(2), overrides = {}) {
  if (process.platform !== 'win32') throw new Error('This animation package requires Windows.');
  if (Number(process.versions.node.split('.')[0]) < 22 || typeof WebSocket === 'undefined')
    throw new Error('Node.js 22+ with built-in WebSocket is required.');
  const api = {
    installedHost,
    freePort,
    attachAnimation,
    buildInjection,
    createLibraryRuntime,
    openEditor,
    readFile,
    log: console.log,
    ...overrides
  };
  const options = parseOptions(args);
  let infoPromise;
  // Windows-only build: the registered ChatGPT desktop app, verified as signed by OpenAI.
  const getInfo = () =>
    (infoPromise ??= (async () => {
      const info = await api.installedHost('discover');
      if (!info) throw new Error('The Windows ChatGPT desktop app was not found. Install it first.');
      return { ...info, mode: 'installed' };
    })());
  const callTarget = async (action, port = 0) => {
    const info = await getInfo();
    return api.installedHost(action, info.executable, info.appId || '', port);
  };
  const verifyListener = async port => {
    const info = await getInfo();
    assertListener(await callTarget('listener', port), port, info.executable);
  };

  if (options.settings || options.preview) {
    if (options.checkOnly) {
      const result = {
        mode: options.settings ? 'settings' : 'preview',
        node: process.version,
        settings: join(root, 'Windows/media-library/library.json'),
        startsApp: false
      };
      api.log(JSON.stringify(result, null, 2));
      return result;
    }
    // Editor-only code is not on the desktop shortcut's activation path.
    api.createSettingsServer ??= (await import('../tools/settings-server.mjs')).createSettingsServer;
    const editor = await api.createSettingsServer({ root });
    const url = new URL(editor.url);
    if (options.preview) {
      url.pathname = '/index.html';
      url.searchParams.delete('settings-only');
      url.searchParams.delete('settings');
    }
    try {
      await api.openEditor(url.href);
    } catch (error) {
      await editor.close();
      throw error;
    }
    return editor;
  }

  const info = await getInfo();
  if (options.checkOnly) {
    api.log(JSON.stringify({ ...info, node: process.version }, null, 2));
    return info;
  }
  if (options.noAnimation) {
    await callTarget('launch', 0);
    api.log('ChatGPT was opened without the startup animation.');
    return { animated: false };
  }
  if (!options.attachPort && info.running?.length) {
    if (options.activateRunning) {
      await callTarget('launch', 0);
      api.log('The existing ChatGPT window was activated.');
      return { animated: false, restored: true };
    }
    throw new Error(
      'ChatGPT is already running. Exit it normally, including its tray process, then run this launcher again to play the animation.'
    );
  }
  // Start selection/payload preparation without holding up the first page
  // connection. The tiny startup cover must not wait behind image preparation.
  let runtime;
  // A launcher that reports the real window reveal lets the opening start at that moment.
  const windowState = options.attachPort ? null : api.windowState || null;
  // Pushed by the launcher (no polling) when it supports reveal events.
  const whenRevealed = windowState ? api.whenRevealed || null : null;
  // With the native cover, the launcher shows the opening's mark until the reveal.
  const coverMark = !!windowState && typeof api.onStartupCoverReady === 'function';
  // 与素材选择并行，首次组装后释放预读内容。测试替身和页面重载走原有路径。
  let opening = api.buildInjection === buildInjection ? readOpening(root) : null;
  opening?.catch(() => {}); // 首次组装会接收原异常，启动取消时无需另行报告。
  const build = (target, settings) => {
    const options = windowState ? { ...settings, startupSignal: true, coverMark } : { ...settings };
    if (opening && target === root && !options.applyOnly) options.opening = opening;
    opening = null;
    return api.buildInjection(target, options);
  };
  const runtimeReady = Promise.resolve()
    .then(() => api.createLibraryRuntime({ root, buildInjection: build }))
    .then(value => (runtime = value));
  runtimeReady.catch(() => {});
  const install = async (client, mode) => {
    let current;
    try {
      current = await runtimeReady;
    } catch (error) {
      error.animationFatal = true;
      throw error;
    }
    if (current.busy) {
      const error = new Error('Another startup already reserved the next library item.');
      error.animationBusy = true;
      error.animationFatal = true;
      throw error;
    }
    // Connection/navigation errors remain retryable by attachAnimation.
    return current.install(client, mode);
  };
  const onReady = async (...args) => (await runtimeReady).ready(...args);
  // Newer ChatGPT desktop builds swap the main window onto a new page target
  // shortly after launch ("Refreshing session…"). Re-attach this session to the
  // replacement page (same port, same listener and page checks) instead of
  // letting the background end with the discarded page.
  // Remember whether the provisional first page really gets replaced, so a build that
  // stops doing it does not keep paying the startup hold. The result of another app
  // version still counts as the best guess for this one (see firstPageHold).
  const swapHintPath = join(helperTemp, 'page-swap.json');
  const readSwapHint = async () => {
    try {
      const value = JSON.parse(await readFile(swapHintPath, 'utf8'));
      if (value?.version !== 1 || typeof value.swap !== 'boolean') return undefined;
      return { swap: value.swap, exact: value.app === (info.version || '') };
    } catch {
      return undefined;
    }
  };
  let swapHintWritten;
  const writeSwapHint = swap => {
    if (swapHintWritten === swap) return;
    swapHintWritten = swap;
    ensureHelperTemp()
      .then(() =>
        writeFile(swapHintPath, JSON.stringify({ version: 1, app: info.version || '', swap, updatedAt: Date.now() }))
      )
      .catch(() => {});
  };
  const swapHint = options.attachPort || !api.onStartupCoverHold ? Promise.resolve(false) : readSwapHint();
  async function followMainWindow(port) {
    while (await runtime.whenLost()) {
      api.log('The main page changed; restoring its background.');
      try {
        const next = await api.attachAnimation({
          root,
          port,
          verifyListener,
          install,
          onReady,
          applyOnly: true,
          timeoutMs: 30000
        });
        if (next?.librarySessionId !== runtime.id) {
          await runtime.close();
          return;
        }
      } catch (error) {
        api.log(error.message);
        await runtime.close();
        return;
      }
    }
  }
  try {
    const port = options.attachPort || (await api.freePort());
    if (!options.attachPort) {
      api.log('Starting the installed ChatGPT with this animation.');
      await callTarget('launch', port);
    }
    const hint = await swapHint,
      holdMs = hint === false ? 0 : firstPageHold(hint, appProfile.page.startupSwap);
    const holdFirstPage =
      holdMs <= 0
        ? null
        : {
            maxAgeMs: holdMs,
            onHold: api.onStartupCoverHold,
            onResult: outcome => {
              if (outcome === 'replaced') writeSwapHint(true);
              else if (outcome === 'expired') writeSwapHint(false);
            }
          };
    const state = await api.attachAnimation({
      root,
      port,
      verifyListener,
      install,
      onReady,
      startupCover: !options.attachPort,
      onStartupCoverReady: api.onStartupCoverReady,
      windowState,
      whenRevealed,
      holdFirstPage
    });
    if (state?.librarySessionId !== runtime.id) await runtime.close();
    else if (typeof runtime.whenLost === 'function') followMainWindow(port).catch(() => {});
    api.log('Startup animation is playing in ChatGPT. Use the image configuration launcher to edit the media library.');
    return state;
  } catch (error) {
    const current = await runtimeReady.catch(() => null);
    await current?.close();
    if (error.animationBusy) {
      api.log(error.message);
      return { animated: false, busy: true };
    }
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(async error => {
    console.error(error.message);
    process.exitCode = 1;
    if (process.argv.includes('--settings') || process.argv.includes('--preview')) {
      await ensureHelperTemp();
      await exec(
        powershell,
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          join(root, 'tools/show-error.ps1'),
          '-Message',
          error.message
        ],
        { env: powershellEnv, windowsHide: true, timeout: 15000 }
      ).catch(() => {});
    }
  });
