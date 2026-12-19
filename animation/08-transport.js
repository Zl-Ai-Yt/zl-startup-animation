// 播放控制：开始、停止、跳过、重播、开场标志、计时与键盘控制
function createTransport(services) {
  const {
    $,
    duration,
    standardIntro,
    introDissolve,
    introDissolveEasing,
    settingsOnly,
    intro,
    externalIntroStarted,
    root,
    slider,
    pause,
    send
  } = services.setup;
  const { pauseMotion, playMotion, resetMotion, seekMotion, finishMotion } = services.motion;
  const { syncClosingAnimations, render } = services.drawing;
  const installedOpening = services.drawing.closingLocked;
  const boundaryMs = services.motion.collapseStart * 1000, holdMs = boundaryMs - 1;
  let holding = false;
  // One clock for scheduled starts, ordinary frames and pause/visibility snapshots.
  // No wall-clock debt crosses this boundary, even after a long main-thread stall.
  function timeline(now, advance = true) {
    const raw = Math.min(duration, Math.max(0, (now - services.setup.origin) * services.setup.timeScale));
    if (!services.drawing.closingLocked) return raw;
    const boundary = raw >= boundaryMs;
    if (advance && raw >= services.motion.motionStart * 1000) {
      const allowed = window.ZL_PRELUDE_WINDOWS_TRY_CLOSE(boundary);
      if (boundary && allowed) {
        holding = false;
        const releaseAt = syncClosingAnimations(boundaryMs, true, now, true);
        services.setup.origin = releaseAt - boundaryMs / services.setup.timeScale;
        services.setup.lastUI = -Infinity;
        return boundaryMs;
      }
      if (boundary && !holding) {
        holding = true;
        services.setup.lastUI = -Infinity;
        syncClosingAnimations(holdMs, false, now);
      }
    }
    return Math.min(raw, holdMs);
  }
  function updateButton() {
    pause.textContent = services.setup.playing ? '暂停播放' : '继续播放';
    root.dataset.playing = String(services.setup.playing);
  }
  function cancelPlannedStart() {
    services.setup.plannedStart = null;
    services.setup.introFade?.cancel();
    services.setup.introFade = null;
  }
  // Only where the lines do not depend on this thread: a main-thread fallback would
  // otherwise skip frames after a stall instead of starting a little late.
  function independentStart() {
    return (
      externalIntroStarted &&
      services.setup.workerPrepared &&
      !services.setup.workerDisabled &&
      !services.setup.workerDisposed &&
      typeof intro.animate === 'function' &&
      !window.ZL_PRELUDE_WINDOWS_APPLY_ONLY
    );
  }
  function scheduleLineStart(now) {
    cancelPlannedStart();
    // Diagnostics only: which path started the line art, and when it was planned.
    root.dataset.lineStart = !services.setup.introActive ? 'none' : independentStart() ? 'planned' : 'tick';
    if (!services.setup.introActive || !independentStart()) return false;
    services.setup.plannedStart = services.setup.introOrigin + services.setup.introDuration / services.setup.timeScale;
    root.dataset.lineStartAt = services.setup.plannedStart.toFixed(1);
    // Everything on the shared timeline starts at plannedStart (a future start time).
    syncClosingAnimations(0, true, services.setup.plannedStart);
    services.setup.introFade = dissolveAnimation();
    services.setup.introFade.startTime = Math.max(now, services.setup.plannedStart);
    return true;
  }
  function dissolveAnimation() {
    // From 0.999, the layer's resting opacity (style.css says why it is not 1).
    return intro.animate([{ opacity: 0.999 }, { opacity: 0 }], {
      duration: Math.max(1, introDissolve / services.setup.timeScale),
      easing: introDissolveEasing,
      fill: 'both'
    });
  }
  function dropDissolve() {
    const fade = services.setup.introLeaving;
    services.setup.introLeaving = null;
    fade?.cancel();
  }
  function stop(pauseBackground = true) {
    services.setup.playing = false;
    cancelAnimationFrame(services.setup.frame);
    services.setup.frame = 0;
    cancelPlannedStart();
    syncClosingAnimations(services.setup.elapsed, false);
    if (pauseBackground) pauseMotion();
    updateButton();
  }
  // dissolve: the intro has run its course and the lines are starting, so the mark's
  // layer fades out over them (the planned fade if there is one, else one from now).
  // Otherwise the layer goes at once: skipping, settings, a finished or failed opening.
  function hideIntro(dissolve = false) {
    services.setup.introStartupToken++;
    services.setup.introActive = false;
    services.setup.introElapsed = services.setup.introDuration;
    root.dataset.introElapsed = String(services.setup.introDuration / 1000);
    dropDissolve();
    if (dissolve && !intro.hidden && typeof intro.animate === 'function') {
      // A planned dissolve is already running on the compositor. The page-wide style
      // changes that end the intro then wait until it has run: made in its first frames
      // they cost the compositor three frames, and the dissolve stood still for them.
      const planned = !!services.setup.introFade;
      const fade = services.setup.introFade || dissolveAnimation();
      services.setup.introFade = null;
      services.setup.plannedStart = null;
      services.setup.introLeaving = fade;
      if (!planned) document.body.classList.remove('intro-active');
      const done = () => {
        if (services.setup.introLeaving !== fade) return;
        document.body.classList.remove('intro-active');
        intro.hidden = true;
        // Hidden now, so dropping its fade changes nothing on screen.
        dropDissolve();
      };
      fade.finished.then(done, () => {});
      return;
    }
    document.body.classList.remove('intro-active');
    intro.hidden = true;
    // Hidden now, so dropping its fade changes nothing on screen.
    cancelPlannedStart();
  }
  function showIntro(started = performance.now()) {
    dropDissolve();
    services.setup.introElapsed = Math.min(
      services.setup.introDuration,
      Math.max(0, (performance.now() - started) * services.setup.timeScale)
    );
    if (services.setup.introElapsed >= services.setup.introDuration) {
      // 页面忙碌时标志的静止时间可能已经用完。直接开始线稿，保留正在显示的标志淡出。
      hideIntro(externalIntroStarted && services.setup.introActive);
      return;
    }
    services.setup.introActive = true;
    intro.hidden = false;
    document.body.classList.add('intro-active');
    root.dataset.stage = 'intro';
    root.dataset.elapsed = '0.00';
    root.dataset.introElapsed = (services.setup.introElapsed / 1000).toFixed(3);
  }
  function freezeClock(now) {
    // A delayed first rAF can leave the JS intro flag set although the planned
    // worker start has already reached the fully coloured frame on the compositor.
    const planned = services.setup.plannedStart;
    if (services.drawing.closingLocked && services.setup.introActive && planned !== null &&
        (now - planned) * services.setup.timeScale >= boundaryMs) {
      hideIntro();
      services.setup.origin = planned;
    }
    if (services.setup.introActive) {
      services.setup.introStartupToken++;
      services.setup.introElapsed = Math.min(
        services.setup.introDuration,
        Math.max(0, (now - services.setup.introOrigin) * services.setup.timeScale)
      );
      root.dataset.introElapsed = (services.setup.introElapsed / 1000).toFixed(3);
    } else services.setup.elapsed = timeline(now, false);
    stop();
    if (!services.setup.introActive) render(services.setup.elapsed);
  }
  function finish(skipped = false) {
    services.setup.initialAutoPlay = false;
    hideIntro();
    services.setup.completed = true;
    stop(false);
    services.setup.elapsed = duration;
    render(services.setup.elapsed);
    root.classList.add('finished');
    root.dataset.completed = 'true';
    pause.textContent = '播放结束';
    pause.disabled = true;
    $('.end-description').textContent =
      services.setup.mode === 'launch' ? '正在显示 ChatGPT…' : skipped ? '已跳至结尾' : '预览完成';
    try {
      finishMotion();
    } catch (error) {
      console.warn('ZL-Prelude-Windows background motion:', error?.message);
    } finally {
      send('complete');
    }
  }
  function tick(now) {
    if (!services.setup.playing) return;
    if (services.setup.introActive) {
      services.setup.introElapsed = Math.min(
        services.setup.introDuration,
        Math.max(0, (now - services.setup.introOrigin) * services.setup.timeScale)
      );
      root.dataset.introElapsed = (services.setup.introElapsed / 1000).toFixed(3);
      if (services.setup.introElapsed < services.setup.introDuration) {
        services.setup.frame = requestAnimationFrame(tick);
        return;
      }
      const planned = services.setup.plannedStart;
      hideIntro(true);
      services.setup.lastUI = -Infinity;
      if (planned !== null) {
        // Worker and compositor already started at the planned moment; catch up to them.
        services.setup.origin = planned;
        services.setup.elapsed = timeline(now);
      } else {
        services.setup.elapsed = 0;
        services.setup.origin = now;
        syncClosingAnimations(0, true, now);
      }
      render(services.setup.elapsed);
      services.setup.frame = requestAnimationFrame(tick);
      return;
    }
    const wasHolding = holding;
    services.setup.elapsed = timeline(now);
    if (!holding || !wasHolding) render(services.setup.elapsed);
    if (services.setup.elapsed >= duration) {
      finish();
      return;
    }
    services.setup.frame = requestAnimationFrame(tick);
  }
  function play() {
    if (!services.setup.loaded || settingsOnly) return;
    if (services.setup.elapsed >= duration) services.setup.elapsed = 0;
    services.setup.completed = false;
    root.classList.remove('finished');
    root.dataset.completed = 'false';
    pause.disabled = false;
    const now = performance.now();
    if (services.setup.introActive)
      services.setup.introOrigin = now - services.setup.introElapsed / services.setup.timeScale;
    else services.setup.origin = now - services.setup.elapsed / services.setup.timeScale;
    services.setup.playing = true;
    updateButton();
    if (!scheduleLineStart(now))
      syncClosingAnimations(services.setup.elapsed, !services.setup.introActive && !holding, now);
    if (holding) playMotion();
    cancelAnimationFrame(services.setup.frame);
    services.setup.frame = requestAnimationFrame(tick);
  }
  function replay() {
    if (installedOpening) return;
    services.setup.introStartupToken++;
    services.setup.introDuration = standardIntro;
    services.setup.initialAutoPlay = true;
    services.setup.hiddenPause = false;
    stop();
    resetMotion();
    services.setup.elapsed = 0;
    services.setup.lastUI = -Infinity;
    services.setup.completed = false;
    root.classList.remove('finished', 'closing');
    document.body.classList.remove('closing');
    services.drawing.wasClosing = false;
    root.dataset.completed = 'false';
    services.setup.introStarted = performance.now();
    showIntro(services.setup.introStarted);
    play();
  }
  if (services.drawing.closingLocked) window.ZL_PRELUDE_WINDOWS_SKIP_OPENING = () => finish(true);
  $('#replay').addEventListener('click', replay);
  $('.replay-end').addEventListener('click', replay);
  pause.addEventListener('click', () => {
    if (installedOpening) return;
    services.setup.hiddenPause = false;
    if (services.setup.playing) freezeClock(performance.now());
    else play();
  });
  $('.skip').addEventListener('click', () => finish(true));
  slider.addEventListener('input', () => {
    if (installedOpening) return;
    services.setup.initialAutoPlay = false;
    services.setup.hiddenPause = false;
    hideIntro();
    stop();
    services.setup.elapsed = Number(slider.value) * 1000;
    if (services.setup.elapsed >= duration) {
      finish();
      return;
    }
    services.setup.lastUI = -Infinity;
    services.setup.completed = false;
    root.classList.remove('finished');
    root.dataset.completed = 'false';
    pause.disabled = false;
    seekMotion(services.setup.elapsed / 1000);
    render(services.setup.elapsed);
  });
  window.addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && event.altKey && event.code === 'KeyB') {
      event.preventDefault();
      if (!$('#settings-dialog').open) services.startup.openSettings();
      return;
    }
    if ($('#settings-dialog').open || settingsOnly) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      finish(true);
    }
    if (!installedOpening && event.code === 'Space' && event.target.tagName !== 'INPUT' && event.target.tagName !== 'BUTTON') {
      event.preventDefault();
      pause.click();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (services.setup.completed && !services.motion.mediaHandedOff) {
      if (document.hidden) pauseMotion();
      else playMotion();
      return;
    }
    if (document.hidden && services.setup.playing) {
      services.setup.hiddenPause = true;
      freezeClock(performance.now());
    } else if (!document.hidden && services.setup.hiddenPause && !services.setup.completed) {
      services.setup.hiddenPause = false;
      play();
    }
  });
  return { stop, hideIntro, showIntro, finish, play };
}
