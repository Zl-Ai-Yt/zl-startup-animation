// Only the verified parent Windows launcher owns the target and performs host operations.
// The pipe carries requests, never a CLI flag declaring an arbitrary target trusted.
import { main } from './run-windows.mjs';
import { createLibraryRuntime } from './library-runtime.mjs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export function createParentHost(input = process.stdin, output = process.stdout) {
  let buffer = '',
    bootstrap,
    sequence = 0,
    closed = false;
  const pending = new Map(),
    lateNotices = new Set(),
    // Events the host pushes without a request (protocol flag revealEvents).
    eventNames = new Set(['revealed', 'bounds-probe', 'update-checked']),
    eventHandlers = new Map();
  let resolveReady, rejectReady;
  const ready = new Promise((resolvePromise, reject) => {
    resolveReady = resolvePromise;
    rejectReady = reject;
  });
  const timeout = setTimeout(() => fail(new Error('The verified animation host did not respond.')), 10000);
  function fail(error) {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    rejectReady(error);
    for (const request of pending.values()) {
      clearTimeout(request.timeout);
      request.reject(error);
    }
    pending.clear();
    input.unref?.();
  }
  function onData(chunk) {
    buffer += chunk;
    if (buffer.length > 131072) {
      fail(new Error('Oversized animation host message.'));
      return;
    }
    let end;
    while (!closed && (end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, '');
      buffer = buffer.slice(end + 1);
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        fail(new Error('Invalid animation host message.'));
        return;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        fail(new Error('Invalid animation host message.'));
        return;
      }
      if (!bootstrap) {
        if (
          message.protocol !== 1 ||
          !/^[a-f0-9]{64}$/.test(message.nonce) ||
          !Number.isInteger(message.port) ||
          message.port < 1024 ||
          message.port > 65535
        ) {
          fail(new Error('Invalid animation host handshake.'));
          return;
        }
        bootstrap = message;
        clearTimeout(timeout);
        resolveReady(message);
        input.unref?.();
        continue;
      }
      if (message.event !== undefined) {
        if (
          bootstrap.revealEvents !== true ||
          message.nonce !== bootstrap.nonce ||
          !eventNames.has(message.event) ||
          (message.event === 'bounds-probe' && bootstrap.placementEvents !== true) ||
          (message.event === 'update-checked' && (typeof message.result?.ok !== 'boolean' ||
            bootstrap.startupRefresh !== 'pending' && bootstrap.startupRefresh !== 'done' && bootstrap.startupRefresh !== 'fallback')) ||
          !message.result ||
          typeof message.result !== 'object'
        ) {
          fail(new Error('Unexpected animation host event.'));
          return;
        }
        for (const handler of eventHandlers.get(message.event) || []) {
          try {
            handler(message.result);
          } catch {}
        }
        continue;
      }
      // A late tray acknowledgement must not disconnect the animation host.
      if (message.nonce === bootstrap.nonce && lateNotices.delete(message.id)) continue;
      const request = pending.get(message.id);
      if (!request || message.nonce !== bootstrap.nonce || typeof message.ok !== 'boolean') {
        fail(new Error('Unexpected animation host response.'));
        return;
      }
      pending.delete(message.id);
      clearTimeout(request.timeout);
      if (message.ok) request.resolve(message.result);
      else request.reject(new Error(String(message.error || 'The animation host rejected the request.')));
      if (!pending.size) input.unref?.();
    }
  }
  input.setEncoding('utf8');
  input.on('data', onData);
  input.on('end', () => fail(new Error('The verified animation host closed its pipe.')));
  input.on('error', fail);
  output.on('error', fail);
  async function call(action, appPath = '', appId = '', port = 0, notice = null) {
    const context = await ready;
    if (closed) throw new Error('The verified animation host is disconnected.');
    const isNotice = action === 'update-notice';
    const isCenter = action === 'update-center';
    const placement = action === 'bounds-chat';
    if (placement) {
      if (context.placementEvents !== true || appPath !== '' || appId !== '' || port !== 0 ||
          !Number.isSafeInteger(notice) || notice <= 0 || notice > 2147483647)
        throw new Error('Invalid placement confirmation.');
    } else if (isCenter) {
      if (context.updateCenter !== true || appPath !== '' || appId !== '' || port !== 0 || notice !== null)
        throw new Error('Invalid update center request.');
    } else if (isNotice) {
      if (context.updateNotice !== true || appPath !== '' || appId !== '' || port !== 0 ||
          typeof notice?.version !== 'string' || !/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(notice.version) ||
          !['normal', 'important', 'mandatory'].includes(notice.level))
        throw new Error('Invalid update notice.');
    } else if (!['discover', 'inspect', 'launch', 'listener', 'cover-release', 'cover-hold', 'target-state'].includes(action))
      throw new Error('Unsupported animation host request.');
    if ((action === 'cover-release' || action === 'cover-hold') && context.nativeCover !== true)
      throw new Error('The animation host does not own a native cover.');
    const id = ++sequence;
    return new Promise((resolvePromise, reject) => {
      input.ref?.();
      const requestTimeout = setTimeout(() => {
        pending.delete(id);
        if (isNotice || isCenter) {
          if (lateNotices.size >= 8) lateNotices.delete(lateNotices.values().next().value);
          lateNotices.add(id);
        }
        reject(new Error('The verified animation host request timed out.'));
        if (!pending.size) input.unref?.();
      }, 15000);
      pending.set(id, { resolve: resolvePromise, reject, timeout: requestTimeout });
      const extra = placement ? { serial: notice } : isNotice ? { version: notice.version, level: notice.level } : {};
      output.write(JSON.stringify({ id, nonce: context.nonce, action, appPath, appId, port, ...extra }) + '\n');
    });
  }
  function on(name, handler) {
    if (!eventNames.has(name)) throw new Error('Unsupported animation host event.');
    if (!eventHandlers.has(name)) eventHandlers.set(name, new Set());
    eventHandlers.get(name).add(handler);
    return () => eventHandlers.get(name)?.delete(handler);
  }
  return { ready, call, on, close: () => fail(new Error('The animation host session has ended.')) };
}

// Resolves with the host's window state once the window has been revealed: at once if
// it already was, otherwise when the host pushes its "revealed" event.
export function revealWatcher(transport) {
  let revealed = null;
  const waiters = [];
  transport.on('revealed', state => {
    if (!state?.revealed || revealed) return;
    revealed = state;
    for (const resolve of waiters.splice(0)) resolve(state);
  });
  return async () => {
    if (revealed) return revealed;
    const state = await transport.call('target-state');
    if (revealed) return revealed;
    if (state?.revealed) return (revealed = state);
    return new Promise(resolve => waiters.push(resolve));
  };
}

export async function runInstalledSession(args = process.argv.slice(2), overrides = {}) {
  const transport = overrides.transport || createParentHost();
  try {
    // Subscribe before awaiting hello: a single pipe read can contain both.
    let resolveCheck;
    const startupRefresh = new Promise(resolve => { resolveCheck = resolve; });
    transport.on?.('update-checked', result => resolveCheck(result.ok));
    const bootstrap = await transport.ready;
    if (bootstrap.startupRefresh !== 'pending') resolveCheck(bootstrap.startupRefresh === 'done');
    let runtime;
    if (bootstrap.placementEvents === true && transport.on) {
      transport.on('bounds-probe', ({ stage, serial }) => {
        const client = runtime?.client;
        if (!client || client.closed || runtime.closed || !['seed', 'begin', 'end'].includes(stage) ||
            !Number.isSafeInteger(serial) || serial < 1 || serial > 2147483647) return;
        // The binding is installed only on the verified, retained main page.
        // Both gesture probes must reach the same live renderer instance.
        const expression = `globalThis.__zlPreludeWindowsExtension?.confirmChatPlacement?.(${JSON.stringify(stage)},${serial})`;
        client.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, 1500)
          .then(answer => {
            if (stage !== 'begin' && !runtime.closed && client === runtime.client && !client.closed &&
                !answer.exceptionDetails && answer.result?.value === true)
              return transport.call('bounds-chat', '', '', 0, serial);
          }).catch(() => {}); // Unavailable or replaced pages cannot grant a save.
      });
    }
    // The host has already started ChatGPT on bootstrap.port; its "launch" reply reports that start.
    return await (overrides.main || main)(args, {
      installedHost: transport.call,
      ...(args.includes('--installed') && !args.includes('--attach-port') ? {
        createLibraryRuntime: async options => (runtime = await createLibraryRuntime({
          ...options,
          updates: { startupRefresh, startupScene: bootstrap.startupScene, presented: bootstrap.presentedScene,
            notify: bootstrap.updateNotice === true
            ? notice => transport.call('update-notice', '', '', 0, notice)
            : null,
            openCenter: bootstrap.updateCenter === true ? () => transport.call('update-center') : null }
        }))
      } : {}),
      freePort: async () => bootstrap.port,
      log: console.error,
      ...(bootstrap.nativeCover === true
        ? {
            onStartupCoverReady: () => transport.call('cover-release'),
            onStartupCoverHold: () => transport.call('cover-hold')
          }
        : {}),
      ...(bootstrap.windowState === true ? { windowState: () => transport.call('target-state') } : {}),
      ...(bootstrap.windowState === true && bootstrap.revealEvents === true && transport.on
        ? { whenRevealed: revealWatcher(transport) }
        : {})
    });
  } catch (error) {
    transport.close();
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  runInstalledSession().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
