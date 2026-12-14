// 线稿：轮廓路径、线稿线程（创建、恢复、停用）、描线和整幅重绘
function createContours(services) {
  const {
    duration,
    reduced,
    clamp,
    fragmentSpan,
    splitPath,
    sortFragments,
    strokeMoving,
    style,
    canvas,
    ctx,
    contourLayers,
    workerPending,
    contourAnimations,
    workerStatus
  } = services.setup;
  const { sizeMotionLayer } = services.layout;
  async function preparePaths(raw, weights, count, yieldWork) {
    const paths = [];
    // One normalized Path2D per pen, not thousands of individual paths. A resize
    // transforms the pens once; it does not loop over the source contours again.
    const outlines = Array.from({ length: count }, () => new Path2D());
    for (let index = 0; index < raw.length; index++) {
      const points = raw[index];
      const weightClass = weights ? classOf(weights[index]) : 0;
      const outline = outlines[weightClass];
      for (let i = 0; i < points.length; i++) {
        const [x, y] = points[i];
        if (i) outline.lineTo(x, y);
        else outline.moveTo(x, y);
        if ((i & 255) === 255) {
          const pause = yieldWork();
          if (pause) await pause;
        }
      }
      paths.push({ points, weightClass });
      const pause = yieldWork();
      if (pause) await pause;
    }
    return { paths, outlines };
  }
  // Fragments for the main-thread fallback, cut exactly as the worker cuts them
  // (contour-geometry.js). Yields between contours when the small CPU budget is used.
  async function prepareFragments(paths, yieldWork) {
    const result = [],
      span = fragmentSpan(paths);
    for (const path of paths) {
      splitPath(path, span, result);
      const pause = yieldWork();
      if (pause) await pause;
    }
    return sortFragments(result);
  }
  // Each saved weight (a line's rank by importance, see image-settings.js) picks one of
  // four strokes, so a frame still issues only a few stroke calls. Tones are pre-blended
  // over the scene background: where the finished and moving copies of a line overlap
  // during hand-off, they never brighten. Contours saved without weights keep a
  // single stroke.
  // The four pen weights preserve fine details while the lines assemble.
  // Widths and tones are paired so a change of weight remains legible
  // even where several fragments overlap. Assembly opacity is shared
  // by the moving fragments and the outline revealed underneath.
  const strokeClasses = [
    { width: 0.9, color: 'rgb(146,139,152)' },
    { width: 1.15, color: 'rgb(182,174,187)' },
    { width: 1.45, color: 'rgb(208,200,213)' },
    { width: 1.8, color: 'rgb(236,228,241)' }
  ];
  const uniformClass = [{ width: 1.55, color: '#dcd4e1' }];
  // Opacity of the whole line art until it is complete (then 1).
  const assemblyOpacity = 0.92;
  function classOf(weight) {
    return Number.isFinite(weight)
      ? Math.min(strokeClasses.length - 1, Math.max(0, Math.floor(weight * strokeClasses.length)))
      : 0;
  }
  // Contours load with the selected background; the bundled set is only parsed when used.
  let paths = [],
    fragments = [],
    fragmentsByClass = [[]],
    fragmentRadius = 0,
    classes = uniformClass,
    normalizedOutlines = [],
    fullPaths = [],
    drawnPaths = null;
  const workerSize = () => ({
    width: services.setup.motionWidth,
    height: services.setup.motionHeight,
    outputWidth: canvas.width,
    outputHeight: canvas.height,
    scaleX: services.layout.motionScaleX,
    scaleY: services.layout.motionScaleY,
    pixel: services.layout.motionPixel
  });
  const motionContext = () =>
    services.setup.motionCtx || (services.setup.motionCtx = services.setup.motionCanvas.getContext('2d'));
  function requestWorker(type, details = {}, transfer = []) {
    if (!services.setup.contourWorker) return Promise.reject(new Error('Contour worker unavailable'));
    const id = ++services.setup.workerRequest;
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(
        () => {
          workerPending.delete(id);
          reject(new Error('Contour worker ' + type + ' timed out'));
        },
        type === 'capabilities' ? 1500 : 5000
      );
      workerPending.set(id, { resolve, reject, timer });
      try {
        services.setup.contourWorker.postMessage({ type, id, ...details }, transfer);
      } catch (error) {
        window.clearTimeout(timer);
        workerPending.delete(id);
        reject(error);
      }
    });
  }
  let workerRecovery = null,
    workerOutline = Promise.resolve(),
    workerDispatch = Promise.resolve(),
    outlineRevision = 0;
  function disableContourWorker(error) {
    if (services.setup.workerDisposed) return Promise.resolve();
    if (services.setup.workerDisabled) return workerRecovery || Promise.resolve();
    services.setup.workerDisabled = true;
    services.setup.workerPrepared = false;
    services.setup.workerRunning = false;
    outlineRevision++;
    workerStatus.active = false;
    workerStatus.reason = error?.message || 'unavailable';
    window.ZL_PRELUDE_WINDOWS_CONTOUR_WORKER_ACTIVE = false;
    services.setup.contourWorker?.terminate();
    services.setup.contourWorker = null;
    for (const pending of workerPending.values()) {
      window.clearTimeout(pending.timer);
      pending.reject(error || new Error('Contour worker stopped'));
    }
    workerPending.clear();
    for (const animation of contourAnimations) animation.cancel();
    contourAnimations.length = 0;
    style(canvas, 'visibility', 'visible');
    if (services.setup.workerTransferred) {
      // A transferred canvas cannot regain a main-thread context. Replace only
      // that layer, retaining its exact dimensions, inline styles and stacking.
      const replacement = services.setup.motionCanvas.cloneNode(false);
      // The main thread redraws this layer every frame: return to its smaller budget.
      if (canvas.width > 1 && canvas.height > 1)
        sizeMotionLayer(canvas.width, canvas.height, Math.max(1, canvas.width / services.layout.linePixel));
      replacement.width = services.setup.motionWidth;
      replacement.height = services.setup.motionHeight;
      services.setup.motionCanvas.replaceWith(replacement);
      services.setup.motionCanvas = replacement;
      services.setup.workerTransferred = false;
      services.setup.motionCtx = null;
    } else if (canvas.width > 1 && canvas.height > 1) {
      sizeMotionLayer(canvas.width, canvas.height, Math.max(1, canvas.width / services.layout.linePixel));
      if (
        services.setup.motionCanvas.width !== services.setup.motionWidth ||
        services.setup.motionCanvas.height !== services.setup.motionHeight
      ) {
        services.setup.motionCanvas.width = services.setup.motionWidth;
        services.setup.motionCanvas.height = services.setup.motionHeight;
        services.setup.motionCtx = null;
      }
    }
    motionContext();
    // Paths can already have been published while the image decode / initial
    // render is still pending. Recovery must also cover that pre-ready window.
    if (paths.length) {
      workerRecovery = (async () => {
        fragments = await prepareFragments(paths, () => null);
        if (services.setup.workerDisposed) return;
        fragmentsByClass = classes.map(() => []);
        for (const fragment of fragments) fragmentsByClass[fragment.weightClass].push(fragment);
        fragmentRadius = fragments.reduce((value, fragment) => Math.max(value, fragment.radius), 0);
        services.setup.motionCtx.lineCap = 'round';
        services.setup.motionCtx.lineJoin = 'round';
        lastTrace = -1;
        // Paused scrubbing has no subsequent tick to restore opacity after the
        // worker's compositor animations are cancelled (notably at 3.1–3.34s).
        if (services.setup.loaded && !services.setup.introActive) services.drawing.render(services.setup.elapsed);
        else trace(lastProgress < 0 ? 0 : lastProgress, lastDrift);
      })();
      window.ZL_PRELUDE_WINDOWS_RENDER_SETTLED = workerRecovery;
      return workerRecovery;
    }
    return Promise.resolve();
  }
  function updateWorkerOutline() {
    const revision = ++outlineRevision;
    // Snapshot once per artwork/resize, never once per frame. First-frame
    // readiness includes this transfer, so playback cannot outrun its outline.
    let snapshot;
    try {
      snapshot = window.createImageBitmap(canvas);
    } catch (error) {
      snapshot = Promise.reject(error);
    }
    workerOutline = snapshot
      .then(bitmap => {
        if (services.setup.workerDisposed || !services.setup.workerPrepared || revision !== outlineRevision) {
          bitmap.close();
          return;
        }
        return requestWorker('outline', { bitmap }, [bitmap]);
      })
      .catch(disableContourWorker);
    window.ZL_PRELUDE_WINDOWS_RENDER_SETTLED = workerOutline;
  }
  function queueWorker(type, details = {}) {
    const timeline = type === 'render' || type === 'clock';
    const sent = (timeline ? workerDispatch : Promise.resolve()).then(async () => {
      if (timeline) {
        // Snapshot completion order is not guaranteed during resize/seek.
        // Send every clock/render in order (including pause), using the latest
        // outline. Wait only for dispatch here, not for a main-thread reply.
        let ready;
        do {
          ready = workerOutline;
          await ready;
        } while (ready !== workerOutline);
      }
      if (services.setup.workerDisposed || services.setup.workerDisabled) return;
      return { response: requestWorker(type, details) };
    });
    if (timeline)
      workerDispatch = sent.then(
        () => undefined,
        () => undefined
      );
    const task = sent
      .then(packet => packet?.response)
      .then(result => {
        if (
          !services.setup.workerDisposed &&
          (type === 'render' || type === 'clock') &&
          services.setup.workerPrepared
        ) {
          workerStatus.active = true;
          workerStatus.reason = 'ready';
          window.ZL_PRELUDE_WINDOWS_CONTOUR_WORKER_ACTIVE = true;
        }
        return result;
      })
      .catch(disableContourWorker);
    window.ZL_PRELUDE_WINDOWS_RENDER_SETTLED = task;
    return task;
  }
  function createContourAnimations() {
    if (contourAnimations.length || typeof canvas.animate !== 'function') return;
    const seconds = duration / 1000,
      options = { duration, fill: 'both' };
    // Reveal and fragment retirement now share the worker's one output frame.
    // Opacity remains compositor driven with the original timing and curve.
    contourAnimations.push(
      contourLayers.animate(
        [
          { offset: 0, opacity: assemblyOpacity },
          { offset: 3.02 / seconds, opacity: assemblyOpacity },
          { offset: 3.02 / seconds, opacity: 1 },
          { offset: 1, opacity: 1 }
        ],
        options
      )
    );
    const fade = [
      { offset: 0, opacity: 1 },
      { offset: 3.1 / seconds, opacity: 1, easing: 'cubic-bezier(0.3333333333333333,0,0.6666666666666666,1)' },
      { offset: 3.34 / seconds, opacity: 0 },
      { offset: 1, opacity: 0 }
    ];
    contourAnimations.push(services.setup.motionCanvas.animate(fade, options));
    for (const animation of contourAnimations) {
      animation.pause();
      animation.currentTime = 0;
    }
  }
  async function prepareContourWorker(contours, weights) {
    if (services.setup.workerDisabled || services.setup.workerDisposed) return null;
    if (!services.setup.workerAttempt)
      services.setup.workerAttempt = (async () => {
        if (
          window.ZL_PRELUDE_WINDOWS_DISABLE_CONTOUR_WORKER ||
          reduced ||
          typeof services.setup.motionCanvas.transferControlToOffscreen !== 'function' ||
          typeof window.createImageBitmap !== 'function' ||
          typeof window.Worker !== 'function' ||
          [canvas, services.setup.motionCanvas, contourLayers].some(node => typeof node.animate !== 'function')
        )
          throw new Error('main-thread fallback');
        services.setup.contourWorker = window.ZL_PRELUDE_WINDOWS_CREATE_CONTOUR_WORKER
          ? window.ZL_PRELUDE_WINDOWS_CREATE_CONTOUR_WORKER()
          : !window.ZL_PRELUDE_WINDOWS_EXTERNAL
            ? new window.Worker('animation-worker.js')
            : null;
        if (!services.setup.contourWorker) throw new Error('worker source unavailable');
        services.setup.contourWorker.onmessage = event => {
          const data = event.data;
          if (data.type === 'metrics') {
            Object.assign(workerStatus, data.summary);
            // Per-frame log of the run (timeline ms, gap ms, draw ms), for diagnostics.
            if (data.frames) window.ZL_PRELUDE_WINDOWS_WORKER_METRICS = data.frames;
            return;
          }
          const pending = workerPending.get(data.id);
          if (!pending) return;
          workerPending.delete(data.id);
          window.clearTimeout(pending.timer);
          if (data.error) pending.reject(new Error(data.error));
          else pending.resolve(data);
        };
        services.setup.contourWorker.onerror = event => {
          event.preventDefault();
          disableContourWorker(new Error(event.message || 'Contour worker failed'));
        };
        services.setup.contourWorker.onmessageerror = () =>
          disableContourWorker(new Error('Contour worker message failed'));
        const capabilities = await requestWorker('capabilities');
        if (services.setup.workerDisposed) return false;
        if (!capabilities.supported) throw new Error('worker rendering unsupported');
        const offscreen = services.setup.motionCanvas.transferControlToOffscreen();
        services.setup.workerTransferred = true;
        // renderer '2d' keeps the worker on its 2D strokes (ZL_PRELUDE_WINDOWS_CONTOUR_RENDERER, for
        // comparison and as a switch if a graphics driver misbehaves).
        await requestWorker(
          'canvas',
          {
            canvas: offscreen,
            ...workerSize(),
            renderer: window.ZL_PRELUDE_WINDOWS_CONTOUR_RENDERER === '2d' ? '2d' : 'auto'
          },
          [offscreen]
        );
        if (services.setup.workerDisposed) return false;
        createContourAnimations();
        return true;
      })().catch(async error => {
        await disableContourWorker(error);
        return false;
      });
    if (!(await services.setup.workerAttempt) || services.setup.workerDisposed) return null;
    try {
      const result = await requestWorker('prepare', {
        contours,
        weights,
        classes: weights ? strokeClasses : uniformClass
      });
      if (services.setup.workerDisposed) return null;
      services.setup.workerPrepared = true;
      workerStatus.preparationMs = result.preparationMs;
      return result;
    } catch (error) {
      await disableContourWorker(error);
      return null;
    }
  }
  function syncContourTimeline(t, running, clockTime) {
    if (!services.setup.workerPrepared || services.setup.workerDisposed) return;
    services.setup.workerRunning = running;
    queueWorker('clock', {
      elapsed: t,
      running,
      absoluteStart: performance.timeOrigin + clockTime - t / services.setup.timeScale,
      speed: services.setup.timeScale
    });
  }
  window.ZL_PRELUDE_WINDOWS_DISPOSE_CONTOUR_WORKER = () => {
    services.setup.workerDisposed = true;
    services.setup.workerDisabled = true;
    outlineRevision++;
    workerStatus.active = false;
    workerStatus.reason = 'disposed';
    window.ZL_PRELUDE_WINDOWS_CONTOUR_WORKER_ACTIVE = false;
    services.setup.contourWorker?.terminate();
    services.setup.contourWorker = null;
    services.setup.workerPrepared = false;
    services.setup.workerRunning = false;
    for (const pending of workerPending.values()) {
      window.clearTimeout(pending.timer);
      pending.resolve({ disposed: true });
    }
    workerPending.clear();
    for (const animation of contourAnimations) animation.cancel();
    contourAnimations.length = 0;
  };
  window.addEventListener('pagehide', window.ZL_PRELUDE_WINDOWS_DISPOSE_CONTOUR_WORKER, { once: true });
  async function loadContours(contours, weights) {
    const usable =
      Array.isArray(weights) && weights.length === contours.length && weights.every(Number.isFinite) ? weights : null;
    const nextClasses = usable ? strokeClasses : uniformClass;
    // Keep exact geometry and ordering while sharing the main thread with the
    // application. Yield only when preparation has used its small CPU budget.
    let checkpoint = performance.now();
    const yieldWork = () => {
      if (performance.now() - checkpoint < 5) return null;
      // Yield to rendering/input without putting every continuation behind the
      // application's queued timers. Older engines keep the original fallback.
      if (typeof window.scheduler?.yield === 'function')
        return window.scheduler.yield().then(() => {
          checkpoint = performance.now();
        });
      return new Promise(resolve =>
        window.setTimeout(() => {
          checkpoint = performance.now();
          resolve();
        }, 0)
      );
    };
    const [{ paths: nextPaths, outlines }, workerResult] = await Promise.all([
      preparePaths(contours, usable, nextClasses.length, yieldWork),
      prepareContourWorker(contours, usable)
    ]);
    if (services.setup.workerDisposed) return;
    // A worker can fail after its prepare reply while main-thread Path2D work
    // is still yielding. Do not publish empty fallback groups in that race.
    const useWorker = !!workerResult && services.setup.workerPrepared && !services.setup.workerDisabled;
    const nextFragments = useWorker ? [] : await prepareFragments(nextPaths, yieldWork);
    if (services.setup.workerDisposed) return;
    const nextGroups = nextClasses.map(() => []);
    for (const fragment of nextFragments) nextGroups[fragment.weightClass].push(fragment);
    // ResizeObserver can run during a yield. Publish all related data together
    // so it never draws old paths with the new image's pen classes.
    classes = nextClasses;
    paths = nextPaths;
    normalizedOutlines = outlines;
    fragments = nextFragments;
    fragmentsByClass = nextGroups;
    fragmentRadius = nextFragments.reduce((value, fragment) => Math.max(value, fragment.radius), 0);
    canvas.dataset.fragments = String(useWorker ? workerResult.fragments : fragments.length);
  }
  let lastTrace = -1,
    fullAlpha = -1,
    lastProgress = -1,
    lastDrift = 0;
  function paintFull(alpha) {
    if (fullAlpha === alpha) return;
    fullAlpha = alpha;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = alpha;
    classes.forEach((item, index) => {
      ctx.strokeStyle = item.color;
      ctx.lineWidth = item.width * services.layout.linePixel;
      ctx.stroke(fullPaths[index]);
    });
    ctx.globalAlpha = 1;
  }
  function resetTrace() {
    lastTrace = -1;
    fullAlpha = -1;
    drawnPaths = paths;
    // Device-space paths keep a round pen even where the 3:2 contour space is
    // stretched non-uniformly over a 16:9 or other image.
    const matrix = { a: services.layout.lineScaleX, b: 0, c: 0, d: services.layout.lineScaleY, e: 0, f: 0 };
    fullPaths = classes.map(() => new Path2D());
    normalizedOutlines.forEach((outline, index) => fullPaths[index].addPath(outline, matrix));
    paintFull(1);
    if (services.setup.workerPrepared) {
      style(canvas, 'visibility', 'hidden');
      updateWorkerOutline();
    } else {
      motionContext().lineCap = 'round';
      services.setup.motionCtx.lineJoin = 'round';
    }
  }
  function redrawLines() {
    // Resizing a canvas clears it; repaint both layers at the new resolution.
    if (!paths.length) return;
    resetTrace();
    if (lastProgress >= 0) trace(lastProgress, lastDrift);
  }
  function trace(p, drift = 0) {
    const stamp = p === 1 ? 1 : p + drift * 0.00001;
    if (stamp === lastTrace) return;
    lastTrace = stamp;
    lastProgress = p;
    lastDrift = drift;
    // One group opacity applies after combining the original two line layers.
    if (services.setup.workerPrepared) {
      // The worker owns both sides of the reveal boundary in one canvas frame.
      // A running worker owns its own rAF clock. Main-thread frame delays must
      // never enqueue stale positions behind it and drag playback backwards.
      if (!services.setup.workerRunning || !services.setup.playing || services.setup.introActive)
        queueWorker('render', { progress: p, drift });
      canvas.dataset.progress = p.toFixed(3);
      return;
    }
    style(contourLayers, 'opacity', p === 1 ? 1 : assemblyOpacity);
    motionContext();
    services.setup.motionCtx.clearRect(0, 0, services.setup.motionCanvas.width, services.setup.motionCanvas.height);
    if (p === 1) {
      style(canvas, 'clipPath', 'none');
    } else {
      services.setup.motionCtx.globalAlpha = 1;
      // The reveal boundary of the finished outline; the moving fragments are stroked by the
      // same code as in the worker's 2D path (contour-geometry.js).
      const edge = clamp(p * 1.5 - 0.41);
      style(canvas, 'clipPath', `inset(0 ${(1 - edge) * 100}% 0 0)`);
      strokeMoving(services.setup.motionCtx, fragmentsByClass, classes, p, drift, {
        kx: services.layout.motionScaleX,
        ky: services.layout.motionScaleY,
        pixel: services.layout.motionPixel,
        radius: fragmentRadius
      });
    }
    canvas.dataset.progress = p.toFixed(3);
  }
  return {
    get paths() {
      return paths;
    },
    get drawnPaths() {
      return drawnPaths;
    },
    workerSize,
    motionContext,
    queueWorker,
    syncContourTimeline,
    loadContours,
    resetTrace,
    redrawLines,
    trace
  };
}
