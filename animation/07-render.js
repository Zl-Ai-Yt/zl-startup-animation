// 逐帧渲染：各阶段的合成层动画和每帧的 render()
function createDrawing(services) {
  const {
    duration,
    settingsRequested,
    externalIntroStarted,
    reduced,
    previewControls,
    root,
    art,
    scene,
    hud,
    sweep,
    slider,
    subtitle,
    shutter,
    shade,
    syncFill,
    syncPhase,
    ratio,
    timecode,
    elapsedLabel,
    clamp,
    smooth,
    style,
    particles,
    milestones,
    progress,
    canvas,
    contourAnimations
  } = services.setup;
  const { mediaHost, collapseStart, playMotion } = services.motion;
  const { syncContourTimeline, trace } = services.contours;
  const { transitionEase, closingAnimations, phaseAnimations } = services.closing;
  const { hudText, createHudAnimations } = services.hud;
  const { motionStart } = services.motion;
  function createPhaseAnimations() {
    if (phaseAnimations.length || typeof shade.animate !== 'function') return;
    const seconds = duration / 1000,
      at = s => Math.min(1, Math.max(0, s / seconds)),
      options = { duration, fill: 'both' };
    // Fractional iterations stop at 5919 ms without rescaling keyframes. Unlike
    // negative endDelay this remains eligible for Chromium compositor playback.
    if (closingLocked) options.iterations = (collapseStart * 1000 - 1) / duration;
    const ramp = (start, length) => [
      { offset: 0, opacity: 0 },
      { offset: at(start), opacity: 0, easing: transitionEase },
      { offset: at(start + length), opacity: 1 },
      { offset: 1, opacity: 1 }
    ];
    // Fade the poster and contours on one compositor timeline so main-thread
    // activity cannot leave a partially coloured frame on screen.
    phaseAnimations.push(
      shade.animate(ramp(3.1, 0.24), options),
      hud.animate(ramp(3.16, 0.45), options),
      art.animate(ramp(3.1, 0.24), options)
    );
    services.closing.artComposited = true;
    phaseAnimations.push(
      subtitle.animate(
        [
          { offset: 0, opacity: 0 },
          { offset: at(3.52), opacity: 0, easing: transitionEase },
          { offset: at(3.92), opacity: 1 },
          { offset: at(5.57), opacity: 1, easing: transitionEase },
          { offset: at(5.82), opacity: 0 },
          { offset: 1, opacity: 0 }
        ],
        options
      )
    );
    phaseAnimations.push(
      syncFill.animate(
        milestones.map(([offset, value], index) =>
          index < milestones.length - 1
            ? { offset, transform: `scaleX(${value})`, easing: transitionEase }
            : { offset, transform: `scaleX(${value})` }
        ),
        options
      )
    );
    if (!reduced) {
      const glow = [
        { offset: 0, opacity: 0 },
        { offset: at(3.1), opacity: 0 }
      ];
      for (let k = 1; k <= 32; k++)
        glow.push({ offset: at(3.1 + (0.8 * k) / 32), opacity: k === 32 ? 0 : Math.sin((k / 32) * Math.PI) * 0.1 });
      glow.push({ offset: 1, opacity: 0 });
      phaseAnimations.push(
        sweep.animate(glow, options),
        sweep.animate(
          [
            { offset: 0, transform: 'translateX(-60%)' },
            { offset: at(3.1), transform: 'translateX(-60%)' },
            { offset: at(3.9), transform: 'translateX(60%)' },
            { offset: 1, transform: 'translateX(60%)' }
          ],
          options
        )
      );
    }
    const times = [];
    for (let k = 0; k < 12; k++) times.push(3.1 + (0.24 * k) / 12);
    for (let k = 0; 3.34 + 0.08 * k < seconds; k++) times.push(3.34 + 0.08 * k);
    times.push(seconds);
    particles.forEach((node, i) => {
      const sample = s => {
        const color = smooth((s - 3.1) / 0.24);
        return {
          opacity: color > 0 ? color * (0.12 + 0.28 * (0.5 + 0.5 * Math.sin(s * 0.9 + i))) : 0,
          transform: `translate(${Math.sin(s * 0.4 + i) * 8}px,${-s * (2 + (i % 3))}px)`
        };
      };
      phaseAnimations.push(
        node.animate([{ offset: 0, ...sample(3.1) }, ...times.map(s => ({ offset: at(s), ...sample(s) }))], options)
      );
    });
    createHudAnimations(options);
    for (const animation of phaseAnimations) {
      animation.pause();
      animation.currentTime = services.setup.elapsed;
    }
    services.closing.phaseComposited = true;
  }
  // A compositor animation continues even when JS is stalled. Keep the three
  // shutter tracks paused from the first schedule, including the planned worker start.
  let closingLocked = typeof window.ZL_PRELUDE_WINDOWS_TRY_CLOSE === 'function';
  function syncClosingAnimations(t, running, clockTime = performance.now(), release = false) {
    if (release) closingLocked = false;
    const tracks = [...closingAnimations, ...contourAnimations, ...phaseAnimations];
    for (const animation of tracks) {
      if (release && animation.effect?.getTiming?.().iterations < 1)
        animation.effect.updateTiming({ iterations: 1 });
      animation.pause();
      if (animation.playbackRate !== services.setup.timeScale) animation.playbackRate = services.setup.timeScale;
      animation.currentTime = t;
      if (running && !(closingLocked && closingAnimations.includes(animation))) {
        animation.play();
        if (!release) animation.startTime = clockTime - t / services.setup.timeScale;
      }
    }
    if (release) {
      // Layout checks, prompt removal and track preparation may all cost time.
      // Anchor every clock together NOW, never backdate to the incoming rAF timestamp.
      clockTime = performance.now();
      const origin = clockTime - t / services.setup.timeScale;
      for (const animation of tracks) animation.startTime = origin;
    }
    syncContourTimeline(t, running, clockTime);
    if (services.motion.mediaNode && !services.motion.mediaHandedOff && !services.setup.completed) {
      // Arm the soundtrack on the same clock as the compositor, including quick
      // mode. The player can open its volume even if the opening misses this tick.
      const cue = performance.timeOrigin + clockTime + (collapseStart * 1000 - t) / services.setup.timeScale;
      mediaHost.audible(services.motion.mediaNode, running && !closingLocked ? cue : false);
    }
    return clockTime;
  }
  // The compositor rasterizes an animated layer once its animation runs there, not before.
  // Started by play(), the opening's ~90 animations (HUD glyphs, shade, HUD, subtitle,
  // particles, poster, collapse) had about 80 layers rasterized in one burst in the very
  // frames the lines began, and that GPU work held the first moving line frame back by
  // about 80 ms (measured with a trace). On a launch they now go to the compositor as soon
  // as the assets are ready, parked at their first keyframe (a start an hour ahead: the
  // fill shows exactly what the paused animations showed), so the window's first frames
  // rasterize them while the launcher's black cover is still up. play() then gives them
  // their real start.
  let layersStaged = false;
  function stageCompositorLayers() {
    if (
      layersStaged ||
      services.setup.playing ||
      services.setup.completed ||
      !services.setup.introActive ||
      !externalIntroStarted
    )
      return;
    if (window.ZL_PRELUDE_WINDOWS_APPLY_ONLY || settingsRequested || services.startup.settings.open) return;
    layersStaged = true;
    const parked = performance.now() + 3600000;
    for (const animation of [...closingAnimations, ...contourAnimations, ...phaseAnimations]) {
      if (closingLocked && closingAnimations.includes(animation)) continue;
      if (animation.playbackRate !== services.setup.timeScale) animation.playbackRate = services.setup.timeScale;
      animation.play();
      animation.startTime = parked;
    }
  }
  let wasClosing = false;
  function render(t) {
    if (!services.setup.playing) syncClosingAnimations(t, false);
    const s = t / 1000,
      p = progress(t),
      color = smooth((s - 3.1) / 0.24),
      collapse = smooth((s - collapseStart) / 0.3),
      pinch = smooth((s - 6.57) / 0.35);
    const closing = s >= collapseStart;
    if (closing !== wasClosing) {
      wasClosing = closing;
      root.classList.toggle('closing', closing);
      document.body.classList.toggle('closing', closing);
    }
    // The collapse and the shutter line run on the compositor (closingAnimations), which
    // follows this same timeline even when this thread misses frames. Writing the same
    // values here every frame only made this thread restyle the scene for nothing, so
    // the inline values are now just the fallback where element.animate is missing.
    if (!closingAnimations.length) {
      style(scene, 'opacity', collapse >= 1 ? 0 : 1);
      style(scene, 'transform', `scaleY(${Math.max(0.001, 1 - collapse)})`);
      style(shutter, 'opacity', smooth((s - 6.07) / 0.15) * (1 - smooth((s - 6.88) / 0.04)));
      style(shutter, 'transform', `scaleX(${1 - pinch})`);
    }
    style(scene, 'visibility', collapse >= 1 ? 'hidden' : 'visible');
    if (s >= services.motion.motionPlayAt && services.setup.playing) playMotion();

    if (collapse < 1) {
      const assembling = clamp(s / 3.02);
      if (s < motionStart) trace(reduced ? 1 : assembling, s);
      if (!services.setup.workerPrepared) style(canvas, 'opacity', 1 - color);
      style(canvas, 'visibility', services.setup.workerPrepared || color >= 1 ? 'hidden' : 'visible');
      if (!services.setup.workerPrepared) style(services.setup.motionCanvas, 'opacity', 1 - color);
      style(
        services.setup.motionCanvas,
        'visibility',
        color >= 1 || (!services.setup.workerPrepared && assembling >= 1) ? 'hidden' : 'visible'
      );
      if (!services.closing.artComposited) style(art, 'opacity', color);
      // Keep the selected proportional fit throughout the color transition.
      style(art, 'transform', 'none');
      if (!services.closing.phaseComposited) {
        style(shade, 'opacity', color);
        style(hud, 'opacity', smooth((s - 3.16) / 0.45));
        style(syncFill, 'transform', `scaleX(${p})`);
        style(sweep, 'opacity', reduced ? 0 : Math.sin(clamp((s - 3.1) / 0.8) * Math.PI) * 0.1);
        style(sweep, 'transform', `translateX(${-60 + clamp((s - 3.1) / 0.8) * 120}%)`);
        if (color > 0)
          particles.forEach((node, i) => {
            style(node, 'opacity', color * (0.12 + 0.28 * (0.5 + 0.5 * Math.sin(s * 0.9 + i))));
            style(node, 'transform', `translate(${Math.sin(s * 0.4 + i) * 8}px,${-s * (2 + (i % 3))}px)`);
          });
        else particles.forEach(node => style(node, 'opacity', 0));
        style(subtitle, 'opacity', smooth((s - 3.52) / 0.4) * (1 - smooth((s - 5.57) / 0.25)));
      }
    }
    if (Math.abs(t - services.setup.lastUI) > 60 || t === 0 || t >= duration) {
      services.setup.lastUI = t;
      if (!services.closing.hudComposited) {
        const text = hudText(t);
        ratio.textContent = text.ratio;
        syncPhase.textContent = text.phase;
        timecode.textContent = text.timecode;
      }
      if (previewControls) {
        slider.value = String(s);
        elapsedLabel.innerHTML = `${s.toFixed(1).padStart(4, '0')} <span>/ ${(duration / 1000).toFixed(1)}s</span>`;
      }
      root.dataset.elapsed = s.toFixed(2);
      root.dataset.stage =
        s >= collapseStart
          ? 'shutter'
          : s === 0
            ? 'scattered'
            : s < 3.1
              ? 'drawing'
              : s < motionStart
                ? 'colorize'
                : 'portrait';
    }
  }
  return {
    get closingLocked() {
      return closingLocked;
    },
    createPhaseAnimations,
    syncClosingAnimations,
    stageCompositorLayers,
    get wasClosing() {
      return wasClosing;
    },
    set wasClosing(value) {
      wasClosing = value;
    },
    render
  };
}
