import { setTimeout as delay } from 'node:timers/promises';
import { buildInjection } from './payload.mjs';
import { connect, localSocket, pageTarget } from './cdp.mjs';
import { randomUUID } from 'node:crypto';
import {
  startupCurtainSource,
  releaseStartupCurtainSource,
  startupCoverReadySource,
  loadBrandMark
} from './startup-curtain.mjs';

// The launcher's dark confirmation may still run 1.5 s after a cover release
// (HostContext.Cover.cs StartDarkConfirmation), and a running confirmation holds off the
// launcher's 2.5 s "shown-timeout" fail-safe. A release asked for later than this after
// the window shows could therefore keep the cover longer than the fail-safe would.
export const coverRetryWindowMs = 1000;

// The caller supplies the Windows ownership checks (verified listener and page target).
export async function attachAnimation({
  root,
  port,
  verifyListener,
  timeoutMs = 45000,
  preparedSource,
  install,
  onReady,
  onStartupCoverReady,
  startupCover = false,
  applyOnly = false,
  windowState = null,
  whenRevealed = null,
  holdFirstPage = null,
  connectPage = connect,
  fetchPages = fetch,
  wait = delay
}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid debugging port.');
  const source = install ? null : Promise.resolve(preparedSource ?? buildInjection(root)),
    started = Date.now(),
    deadline = started + timeoutMs;
  source?.catch(() => {});
  let lastError = 'Waiting for the ChatGPT main window.',
    holdSettled = !holdFirstPage,
    replacements = 0,
    fastUntil = 0;
  const brandMark = startupCover ? await loadBrandMark(root) : '';
  // Newer ChatGPT builds load a provisional main page, then replace it with a new
  // page target about two seconds later. Starting the opening there means it is cut
  // off and replayed. On a fresh first page (history length 1) keep only the black
  // cover, renew the launcher's native cover, and wait for the replacement (or a
  // bounded page age) before the real opening starts, so the swap is never seen.
  async function holdProvisionalPage(client) {
    const page = (
      await client.call(
        'Runtime.evaluate',
        { expression: '({history:history.length,age:performance.now()})', returnByValue: true },
        1500
      )
    ).result?.value;
    if (!page || page.history !== 1 || !(page.age < holdFirstPage.maxAgeMs)) return 'stable';
    const until = Math.min(deadline, Date.now() + holdFirstPage.maxAgeMs - page.age);
    let renewed = 0;
    while (!client.closed && Date.now() < until) {
      if (Date.now() - renewed >= 400) {
        renewed = Date.now();
        Promise.resolve()
          .then(() => holdFirstPage.onHold?.())
          .catch(() => {});
      }
      await wait(20);
    }
    return client.closed ? 'replaced' : 'expired';
  }
  // Tell the page once the launcher reports the window really revealed (shown, and its
  // black native cover released), with the launcher's own reveal time. A launcher with
  // reveal events pushes it; an older one is polled over the private pipe.
  async function revealedState(client) {
    if (whenRevealed) {
      let stop;
      const ended = new Promise(resolve => {
        const timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
        const off = client.onClose?.(resolve) || (() => {});
        stop = () => {
          clearTimeout(timer);
          off();
        };
      });
      try {
        return await Promise.race([whenRevealed(), ended.then(() => null)]);
      } finally {
        stop();
      }
    }
    while (Date.now() < deadline && !client.closed) {
      const state = await windowState();
      if (state?.revealed) return state;
      await wait(state?.shown ? 4 : 12);
    }
    return null;
  }
  // The cover probe counts rendering frames, and a hidden window renders none. ChatGPT
  // 26.1117 shows its window about 2 s after the page connects, so the first 2 s probe
  // always ended with "paint-timeout", no release was sent, and the launcher kept its
  // black cover until its 2.5 s fail-safe. With the launcher's window state, a timed-out
  // probe runs again until the window is revealed; once the window is shown, only while
  // a release can still come before that fail-safe (coverRetryWindowMs).
  async function confirmStartupCover(client, token) {
    for (let attempt = 0; ; attempt++) {
      let probeMs = 2000;
      if (attempt > 0) {
        const state = await windowState();
        if (!state || state.revealed) return;
        if (state.shown) {
          const visible = Number(state.visibleMs);
          if (!Number.isFinite(visible) || visible >= coverRetryWindowMs) return;
          probeMs = Math.min(probeMs, coverRetryWindowMs - visible);
        }
      }
      const answer = await client.call(
        'Runtime.evaluate',
        { expression: startupCoverReadySource(token, probeMs), returnByValue: true, awaitPromise: true },
        probeMs + 500
      );
      const value = answer.result?.value;
      if (value?.ready === true) {
        if (attempt > 0) {
          // The probe may have needed most of its time; check the bound again.
          const state = await windowState();
          if (!state || state.revealed) return;
          if (state.shown && !(Number(state.visibleMs) < coverRetryWindowMs)) return;
        }
        return onStartupCoverReady(value);
      }
      if (value?.reason !== 'paint-timeout' || !windowState || client.closed || Date.now() >= deadline) return;
    }
  }
  function watchReveal(client) {
    return (async () => {
      let state;
      try {
        state = await revealedState(client);
      } catch {
        return;
      }
      if (!state?.revealed || client.closed || Date.now() >= deadline) return;
      const at = Number.isFinite(state.revealedAt) && state.revealedAt > 0 ? state.revealedAt : null;
      await client
        .call(
          'Runtime.evaluate',
          {
            expression: `globalThis.__zlPreludeWindowsExtension?.windowShown?.(${JSON.stringify(at)})`,
            returnByValue: true
          },
          2000
        )
        .catch(() => {});
    })();
  }
  while (Date.now() < deadline) {
    let client,
      retained = false,
      curtainScript,
      overrideCleanup,
      coverReadyTask;
    const coverThisPage = startupCover && !applyOnly,
      optionalCoverTasks = [],
      optionalTimeoutMs = 500;
    const curtainToken = randomUUID();
    function clearStartupOverrides() {
      if (!optionalCoverTasks.length) return Promise.resolve();
      // Optional browser settings never hold up the mandatory DOM cover or
      // payload. Settle them before undoing so late replies cannot escape cleanup.
      return (overrideCleanup ??= (async () => {
        await Promise.allSettled(optionalCoverTasks);
        const cleanup = [client.call('Emulation.setDefaultBackgroundColorOverride', {}, optionalTimeoutMs)];
        if (curtainScript)
          cleanup.push(
            client.call('Page.removeScriptToEvaluateOnNewDocument', { identifier: curtainScript }, optionalTimeoutMs)
          );
        await Promise.allSettled(cleanup);
        curtainScript = null;
      })());
    }
    async function clearStartupCover() {
      if (!client || !coverThisPage) return;
      await Promise.allSettled([
        clearStartupOverrides(),
        client.call('Runtime.evaluate', { expression: releaseStartupCurtainSource(curtainToken) }, optionalTimeoutMs)
      ]);
    }
    try {
      await verifyListener(port);
      const response = await fetchPages(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(1500),
        redirect: 'error'
      });
      if (!response.ok) throw new Error('The debugging endpoint is not ready.');
      const targets = await response.json();
      if (!Array.isArray(targets)) throw new Error('Invalid debugging page list.');
      const target = targets.find(pageTarget);
      if (!target) throw new Error('The ChatGPT main window is not ready.');
      client = await connectPage(localSocket(target.webSocketDebuggerUrl, port));
      if (coverThisPage) {
        // The browser may expose the page before its body or artwork is ready.
        // Prime its default surface, then install a tiny cover before awaiting
        // the much larger image/contour payload. Both changes are temporary.
        const coverSource = startupCurtainSource(curtainToken, undefined, brandMark);
        optionalCoverTasks.push(
          client
            .call(
              'Emulation.setDefaultBackgroundColorOverride',
              { color: { r: 0, g: 0, b: 0, a: 1 } },
              optionalTimeoutMs
            )
            .catch(() => {}),
          client
            .call('Page.addScriptToEvaluateOnNewDocument', { source: coverSource }, optionalTimeoutMs)
            .then(result => {
              curtainScript = result.identifier;
            })
            .catch(() => {})
        );
        // Wait only for the current document cover before sending the animation.
        const coverResult = await client.call('Runtime.evaluate', { expression: coverSource, returnByValue: true });
        if (coverResult.exceptionDetails) throw new Error('The startup cover could not be installed.');
        if (!holdSettled) {
          const outcome = await holdProvisionalPage(client);
          holdFirstPage.onResult?.(outcome);
          if (outcome === 'replaced' && ++replacements < 3) {
            fastUntil = Date.now() + 4000;
            throw new Error('The ChatGPT main window page was replaced during startup.');
          }
          holdSettled = true;
        }
        if (onStartupCoverReady) coverReadyTask = confirmStartupCover(client, curtainToken).catch(() => {});
      }
      const expression = install ? null : await source;
      if (!install && (typeof expression !== 'string' || !expression.length))
        throw new Error('The prepared animation source is invalid.');
      const result = install
        ? await install(client, { applyOnly })
        : await client.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails || result.result?.value?.installed !== true)
        throw new Error('The appearance layer could not be installed.');
      if (windowState && !applyOnly) watchReveal(client).catch(() => {});
      // A background may take longer to become ready than the opening takes to
      // play. If this document goes away in that interval, retry silently.
      if (install) applyOnly = true;
      // The renderer owns a black DOM cover now. Restore the browser default;
      // renderer handoff (or the ready fallback below) releases our DOM cover.
      clearStartupOverrides().catch(() => {});
      while (Date.now() < deadline) {
        const answer = await client.call('Runtime.evaluate', {
          expression: 'globalThis.__zlPreludeWindowsExtension?.status()',
          returnByValue: true
        });
        const state = answer.result?.value;
        if (!state) throw new Error('The installed page is no longer available.');
        if (state?.ready) {
          await clearStartupCover();
          const outcome = await onReady?.(state, client);
          retained = !!outcome?.retained;
          await coverReadyTask;
          return state;
        }
        if (state?.phase === 'failed' || state?.phase === 'timeout') {
          const error = new Error('Animation assets failed to load.');
          error.animationFatal = true;
          throw error;
        }
        await wait(100);
      }
    } catch (error) {
      if (error.animationFatal) throw error;
      lastError = error.message;
    } finally {
      if (!retained) {
        await clearStartupCover();
        client?.close();
      }
    }
    // The native listener check is cheap. Catch the first page while Windows
    // is still showing it, then back off for genuinely slow launches.
    const elapsed = Date.now() - started;
    await wait(elapsed < 2000 || Date.now() < fastUntil ? 25 : elapsed < 6000 ? 75 : 200);
  }
  throw new Error(
    `Animation connection timed out: ${lastError} Exit ChatGPT normally and use its usual shortcut to leave debugging mode.`
  );
}
