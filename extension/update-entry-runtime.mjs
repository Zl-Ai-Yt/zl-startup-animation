// Optional update center entry for verified installed sessions only. No network,
// no page binding and no registration on new documents. Failure is local to
// this control: the configuration BAT and native notice remain independent.
import { appProfile } from './app-profile.mjs';
import { pageTarget } from './cdp.mjs';
import { mountUpdateEntry } from './update-entry.mjs';

export function entryLevel(view) {
  if (view?.level === 'mandatory') return 'mandatory';
  if (!view || view.skipped || view.snoozeUntil) return 'none';
  return ['normal', 'important'].includes(view.level) ? view.level : 'none';
}

export function entryReady(state, id, restored) {
  return state?.librarySessionId === id && state.ready === true && state.completed === true &&
    state.phase === 'complete' && state.overlay === false &&
    (state.windowRevealed === true || restored === true);
}

const page = appProfile.page;
function mainFrame(frame) {
  if (!frame || frame.parentId || !frame.id || !pageTarget({ type: 'page', url: frame.url })) return false;
  const url = new URL(frame.url);
  return !url.port && !url.username && !url.password;
}

// The owner supplies a fixed zero-argument function backed by the authenticated
// launcher pipe, never a command line, shell, arbitrary URL or network endpoint.
export async function attachUpdateEntry({ client, active, id, restored, level, open }) {
  if (!active() || typeof open !== 'function') return null;
  const tree = await client.call('Page.getFrameTree', {}, 2000);
  const frame = tree.frameTree?.frame;
  if (!active() || !mainFrame(frame)) return null;
  const world = await client.call('Page.createIsolatedWorld', {
    frameId: frame.id, worldName: 'ZL-Prelude.UpdateCenter'
  }, 2000);
  if (!active() || !Number.isSafeInteger(world?.executionContextId) || world.executionContextId <= 0) return null;
  const facts = { protocol: page.protocol, host: page.host, path: page.path,
    shellReadySelector: page.shellReadySelector, excludeRoutes: page.excludeRoutes };
  const received = await client.call('Runtime.evaluate', {
    contextId: world.executionContextId,
    expression: '(' + mountUpdateEntry.toString() + ')(' + JSON.stringify(facts) + ',' +
      JSON.stringify(entryLevel({ level })) + ')',
    returnByValue: false
  }, 3000);
  const objectId = received?.result?.objectId;
  if (received?.exceptionDetails || !objectId) return null;

  let closed = false, last = -Infinity;
  const current = () => !closed && active() && !client.closed;
  async function invoke(fn, args = [], timeout = 2500) {
    const reply = await client.call('Runtime.callFunctionOn', {
      objectId, functionDeclaration: fn.toString(), arguments: args.map(value => ({ value })),
      returnByValue: true, awaitPromise: true
    }, timeout);
    if (reply.exceptionDetails) throw new Error('Entry unavailable');
    return reply.result?.value;
  }
  function dispose() {
    if (closed) return;
    closed = true;
    if (!client.closed) {
      void invoke(function () { this.dispose(); }).catch(() => {}).finally(() => {
        if (!client.closed) void client.call('Runtime.releaseObject', { objectId }, 1500).catch(() => {});
      });
    }
  }
  async function authorized() {
    const result = await client.call('Runtime.evaluate', {
      expression: 'globalThis.__zlPreludeWindowsExtension?.status()', returnByValue: true
    }, 2500);
    return current() && !result.exceptionDetails && entryReady(result.result?.value, id, restored);
  }
  async function listen() {
    while (current()) {
      const flag = await invoke(function () { return this.wait(); }, [], 75000);
      if (!current() || flag === -1) break;
      if (flag === 0) continue;
      if (flag !== 1 || !await authorized() || !current()) break;
      let ok = false;
      if (performance.now() - last >= 3000) {
        last = performance.now();
        try { ok = (await open())?.accepted === true; } catch { /* show the BAT fallback */ }
      }
      if (current()) await invoke(function (value) { this.result(value); }, [ok]);
    }
  }
  if (!current()) { dispose(); return null; }
  void listen().catch(() => {}).finally(dispose);
  return {
    client, dispose,
    get closed() { return closed; },
    async refresh(next) {
      if (!current() || await invoke(function (value) { return this.pulse(value); },
        [entryLevel({ level: next })]) !== true) dispose();
    }
  };
}
