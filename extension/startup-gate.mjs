// 页面启动探测器，所有会话状态通过参数传递。
export function createStartupGate({
  startupSignal,
  revealLimitMs = 25000,
  shellReadySelector,
  revealed,
  workerReady,
  observe,
  finishedGate,
  bind
}) {
  const started = performance.now();
  let lastBusy = started,
    lastProbe = started,
    lastFrame = 0,
    timer,
    animationFrame = 0,
    finished = false,
    prepared = false,
    taskObserver;
  const diagnostics = {
    shellReady: false,
    longTasks: 0,
    slowFrames: 0,
    probeDelays: 0,
    frames: 0,
    assetPreparationMs: 0
  };
  observe(diagnostics);
  let probeStartupWait;
  const promise = new Promise(resolve => {
    function finish(reason) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      cancelAnimationFrame(animationFrame);
      taskObserver?.disconnect();
      bind(null, null);
      probeStartupWait = null;
      finishedGate(Math.round(performance.now() - started), reason);
      resolve();
    }
    function tasks(entries) {
      for (const entry of entries) {
        if (entry.startTime + entry.duration < started) continue;
        diagnostics.longTasks++;
        lastBusy = Math.max(lastBusy, entry.startTime + entry.duration);
      }
    }
    try {
      taskObserver = new PerformanceObserver(list => tasks(list.getEntries()));
      taskObserver.observe({ type: 'longtask', buffered: true });
    } catch {}
    function frameProbe(now) {
      if (finished) return;
      diagnostics.frames++;
      // Text updates and background activity are not a reason to hold the
      // animation. A missed frame, however, means rendering is still busy.
      if (lastFrame && now - lastFrame > 50) {
        diagnostics.slowFrames++;
        lastBusy = performance.now();
      }
      lastFrame = now;
      animationFrame = requestAnimationFrame(frameProbe);
    }
    animationFrame = requestAnimationFrame(frameProbe);
    const cancelStartupWait = () => finish('cancelled');
    // The reveal signal re-checks at once rather than on the next 50 ms probe.
    probeStartupWait = () => {
      if (finished) return;
      clearTimeout(timer);
      probe();
    };
    bind(cancelStartupWait, probeStartupWait);
    function probe() {
      const now = performance.now();
      tasks(taskObserver?.takeRecords() || []);
      // Timer drift also detects blocked initialization where Long Tasks is unavailable.
      if (now - lastProbe > 90) {
        diagnostics.probeDelays++;
        lastBusy = now;
      }
      lastProbe = now;
      const shellReady = document.readyState === 'complete' && document.querySelector(shellReadySelector || 'body > *');
      diagnostics.shellReady = !!shellReady;
      if (!shellReady) lastBusy = now;
      // Only the worker path with a confirmed first draw may use the shorter
      // settle interval. The original gate remains for blocked/unsupported
      // workers, so reducing launch delay cannot shift preparation into playback.
      const independent = workerReady();
      diagnostics.independentDrawing = independent;
      diagnostics.windowRevealed = revealed();
      // With the worker the lines no longer depend on the app's main thread, so the
      // opening plays while ChatGPT finishes loading instead of after it. The original
      // settle rules remain for the main-thread fallback and unsignalled launches.
      if (startupSignal && independent && prepared && revealed() && diagnostics.frames >= 3)
        return finish('window-revealed');
      if (
        prepared &&
        revealed() &&
        shellReady &&
        diagnostics.frames >= 3 &&
        now - started >= (independent ? 0 : 700) &&
        now - lastBusy >= (independent ? 120 : 450)
      )
        return finish(independent ? 'worker-ready' : 'quiet');
      // 15 秒只放宽资源等待。没有揭幕信号时由渲染层在截止点跳过开场。
      if (startupSignal && !diagnostics.windowRevealed) {
        if (now - started >= revealLimitMs) return finish('reveal-timeout');
      } else if (now - started >= (startupSignal ? 15000 : 7000)) return finish('maximum-wait');
      timer = setTimeout(probe, 50);
    }
    probe();
  });
  return {
    promise,
    prepared() {
      if (prepared) return;
      prepared = true;
      diagnostics.assetPreparationMs = Math.round(performance.now() - started);
      // Observe actual frame cadence after the last preparation work as well.
      lastBusy = performance.now();
      // Re-check now rather than on the next 50 ms probe (the worker path may finish).
      queueMicrotask(() => probeStartupWait?.());
    }
  };
}
