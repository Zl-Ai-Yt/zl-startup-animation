// Only the verified parent Windows launcher owns the target and performs host operations.
// The pipe carries requests, never a CLI flag declaring an arbitrary target trusted.
import { main } from './run-windows.mjs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export function createParentHost(input = process.stdin, output = process.stdout) {
  let buffer = '',
    bootstrap,
    sequence = 0,
    closed = false;
  const pending = new Map(),
    // Events the host pushes without a request (protocol flag revealEvents).
    eventNames = new Set(['revealed']),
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
  async function call(action, appPath = '', appId = '', port = 0) {
    const context = await ready;
    if (closed) throw new Error('The verified animation host is disconnected.');
    if (!['discover', 'inspect', 'launch', 'listener', 'cover-release', 'cover-hold', 'target-state'].includes(action))
      throw new Error('Unsupported animation host request.');
    if ((action === 'cover-release' || action === 'cover-hold') && context.nativeCover !== true)
      throw new Error('The animation host does not own a native cover.');
    const id = ++sequence;
    return new Promise((resolvePromise, reject) => {
      input.ref?.();
      const requestTimeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error('The verified animation host request timed out.'));
        if (!pending.size) input.unref?.();
      }, 15000);
      pending.set(id, { resolve: resolvePromise, reject, timeout: requestTimeout });
      output.write(JSON.stringify({ id, nonce: context.nonce, action, appPath, appId, port }) + '\n');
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
    const bootstrap = await transport.ready;
    // The host has already started ChatGPT on bootstrap.port; its "launch" reply reports that start.
    return await (overrides.main || main)(args, {
      installedHost: transport.call,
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
