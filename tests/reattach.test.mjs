import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { attachAnimation } from '../extension/attach.mjs';
import { main } from '../extension/run-windows.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const port = 9333;

test('losing the document after installation but before readiness retries without a curtain or a second opening', async () => {
  const calls = [[], []], modes = [];
  let page = 0;
  const ready = { ready: true };
  const result = await attachAnimation({
    root, port, timeoutMs: 2000, startupCover: true, verifyListener() {},
    fetchPages: async () => ({
      ok: true, json: async () => [{
        type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/test'
      }]
    }),
    install: async (_, { applyOnly }) => {
      modes.push(applyOnly);
      return { result: { value: { installed: true } } };
    },
    connectPage: async () => {
      const attempt = page++;
      return {
        close() {},
        async call(method, params) {
          calls[attempt].push(method);
          if (params?.expression === 'globalThis.__zlPreludeWindowsExtension?.status()')
            return { result: { value: attempt ? ready : undefined } };
          return { identifier: 'cover', result: {} };
        }
      };
    },
    wait: async () => {}
  });
  assert.deepEqual(result, ready);
  assert.deepEqual(modes, [false, true]);
  assert.ok(calls[0].includes('Page.addScriptToEvaluateOnNewDocument'));
  assert.deepEqual(calls[1], ['Runtime.evaluate']);
});

test('a running session restores only its background across successive main window replacements', async () => {
  const modes = [], attaches = [], state = { librarySessionId: 'session' };
  let followed = 0, done;
  const finished = new Promise(resolve => (done = resolve));
  await main([], {
    installedHost: async action => action === 'discover' ? { executable: 'ChatGPT.exe', running: [] } : {},
    freePort: async () => port,
    createLibraryRuntime: async () => ({
      id: 'session',
      install(client, { applyOnly }) { modes.push(applyOnly); },
      whenLost() {
        if (followed++ < 2) return true;
        done();
        return false;
      }
    }),
    attachAnimation: async options => {
      attaches.push(options);
      await options.install({}, { applyOnly: options.applyOnly ?? false });
      return state;
    },
    log() {}
  });
  await finished;
  assert.deepEqual(modes, [false, true, true]);
  assert.deepEqual(attaches.map(o => !!o.startupCover), [true, false, false]);
  assert.ok(attaches.slice(1).every(o => !o.holdFirstPage && !o.onStartupCoverReady && !o.windowState));
});
