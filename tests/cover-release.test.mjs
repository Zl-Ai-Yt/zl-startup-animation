import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { attachAnimation, coverRetryWindowMs } from '../extension/attach.mjs';
import { startupCoverReadySource } from '../extension/startup-curtain.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const port = 9333;

// A covered first page whose cover probe answers from `probes` in turn. `states` are the
// launcher's window states (target-state), one per request; the last one repeats.
async function launch({ probes, states, windowState = true }) {
  const probeTimeouts = [],
    released = [],
    order = [];
  let stateCalls = 0;
  const result = await attachAnimation({
    root,
    port,
    timeoutMs: 5000,
    startupCover: true,
    verifyListener() {},
    fetchPages: async () => ({
      ok: true,
      json: async () => [
        { type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/test' }
      ]
    }),
    install: async () => ({ result: { value: { installed: true } } }),
    onStartupCoverReady: value => {
      order.push('release');
      released.push(value);
    },
    windowState: windowState
      ? async () => {
          order.push('state');
          return states[Math.min(stateCalls++, states.length - 1)];
        }
      : null,
    // The reveal is pushed by the launcher; none comes in these launches.
    whenRevealed: async () => null,
    connectPage: async () => {
      let closed = false;
      return {
        get closed() {
          return closed;
        },
        close() {
          closed = true;
        },
        async call(method, params, timeout) {
          if (params?.awaitPromise && params.expression.includes('paint-timeout')) {
            order.push('probe');
            probeTimeouts.push([Number(/,(\d+)\)$/.exec(params.expression)?.[1]), timeout]);
            return { result: { value: probes.shift() ?? { ready: false, reason: 'paint-timeout' } } };
          }
          if (params?.expression === 'globalThis.__zlPreludeWindowsExtension?.status()') return { result: { value: { ready: true } } };
          return { identifier: 'cover', result: {} };
        }
      };
    },
    wait: async () => {}
  });
  return { result, probeTimeouts, released, order };
}

const timedOut = { ready: false, reason: 'paint-timeout' },
  painted = { ready: true, reason: 'opaque-dom-two-frames' },
  hidden = { shown: false, revealed: false, visibleMs: 0 };

test('a cover probe that timed out behind the hidden window runs again and releases the cover', async () => {
  const { result, probeTimeouts, released, order } = await launch({
    probes: [timedOut, timedOut, painted],
    states: [hidden, { shown: true, revealed: false, visibleMs: 40 }, { shown: true, revealed: false, visibleMs: 75 }]
  });
  assert.deepEqual(result, { ready: true });
  assert.deepEqual(released, [painted], 'one release, from the probe that saw the cover painted');
  // Each retry asks the launcher first; a release from a retry checks the bound again.
  assert.deepEqual(order, ['probe', 'state', 'probe', 'state', 'probe', 'state', 'release']);
  // A shown window leaves only what is left of the retry window, so a late release can
  // never hold the cover past the launcher's own fail-safe.
  assert.deepEqual(probeTimeouts, [
    [2000, 2500],
    [2000, 2500],
    [coverRetryWindowMs - 40, coverRetryWindowMs - 40 + 500]
  ]);
});

test('no retry once the window is revealed or has been shown too long for an early release', async () => {
  for (const state of [
    { shown: true, revealed: true, visibleMs: 2600 },
    { shown: true, revealed: false, visibleMs: coverRetryWindowMs },
    { shown: true, revealed: false }
  ]) {
    const { probeTimeouts, released } = await launch({ probes: [timedOut, painted], states: [state] });
    assert.equal(probeTimeouts.length, 1, JSON.stringify(state));
    assert.deepEqual(released, []);
  }
});

test('a retried probe that finishes after the retry window sends no late release', async () => {
  const { probeTimeouts, released } = await launch({
    probes: [timedOut, painted],
    states: [{ shown: true, revealed: false, visibleMs: 900 }, { shown: true, revealed: false, visibleMs: 1010 }]
  });
  assert.equal(probeTimeouts.length, 2);
  assert.deepEqual(released, []);
});

test('the first probe still releases at once, and without window state it is not repeated', async () => {
  const first = await launch({ probes: [painted], states: [hidden] });
  assert.deepEqual(first.order, ['probe', 'release'], 'no extra launcher round trip on the first probe');
  const older = await launch({ probes: [timedOut, painted], states: [hidden], windowState: false });
  assert.equal(older.probeTimeouts.length, 1);
  assert.deepEqual(older.released, []);
});

test('the in-page probe honours a shortened probe time', async () => {
  const started = Date.now();
  const answer = await runInNewContext(startupCoverReadySource('token', 60), {
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 1, // a hidden window: no frames
    cancelAnimationFrame() {}
  });
  assert.deepEqual({ ...answer }, timedOut); // copied out of the page's realm
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 50 && elapsed < 1000, `timed out after ${elapsed} ms`);
});
