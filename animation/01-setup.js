// 常量与开场状态：时长、开场标志、页面元素、粒子、启动里程碑、线稿画布和线稿线程的状态
function createSetup() {
  const $ = selector => document.querySelector(selector);
  // Start at the fully scattered background contours.
  const duration = 6920;
  // The half-second mark before the lines (timeline ms). On a launch whose native cover
  // already showed the same mark, the beat after the reveal is shortened (see ready()).
  const standardIntro = 500;
  let introDuration = standardIntro;
  // The mark does not cut to the first lines. Its layer (opaque black with the mark, the
  // same picture as the launcher cover) fades out over the line art that starts moving
  // underneath: a dissolve of this length (timeline ms), counted from the line start.
  const introDissolve = 280;
  const introDissolveEasing = 'cubic-bezier(0.4, 0, 0.2, 1)';
  // Real-time lead between scheduling the line start and the start itself: enough for the
  // worker clock and the compositor animations to be committed before they begin.
  const scheduleLeadMs = 100;
  // Opening speed (1 = standard, 1.6 = quick). Every clock below advances the same
  // 6.92 s choreography at this rate, so a quick opening keeps its exact timing shape.
  const introScale = value => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(1, Math.min(2, n)) : 1;
  };
  let timeScale = introScale(window.ZL_PRELUDE_WINDOWS_SETTINGS?.images?.introSpeed);
  const query = new URLSearchParams(location.search);
  const settingsOnly = query.has('settings-only');
  const settingsRequested = settingsOnly || window.ZL_PRELUDE_WINDOWS_OPEN_SETTINGS || query.has('settings');
  const intro = $('.brand-intro');
  let introActive = !settingsRequested && !window.ZL_PRELUDE_WINDOWS_APPLY_ONLY,
    introElapsed = 0,
    introOrigin = 0;
  let initialAutoPlay = true;
  const externalIntroStarted = Number.isFinite(window.ZL_PRELUDE_WINDOWS_INTRO_STARTED);
  let introStarted = externalIntroStarted ? window.ZL_PRELUDE_WINDOWS_INTRO_STARTED : null,
    introStartupToken = 0;
  // Planned start of the line art (performance time). On the launch path with the
  // contour worker, the line art and every compositor animation are scheduled for this
  // moment when the half-second intro starts, and the mark's dissolve is a compositor
  // animation that starts at the same moment. A busy app main thread then cannot hold
  // the mark on screen longer than the intro; the main thread only catches up its own state.
  // introFade: the dissolve while it is still planned; introLeaving: once it belongs to
  // an intro that has ended (the layer is hidden when it has run).
  let plannedStart = null,
    introFade = null,
    introLeaving = null;
  if (!introActive) {
    document.body.classList.remove('intro-active');
    intro.hidden = true;
  }
  if (introActive && !externalIntroStarted) {
    const startupToken = introStartupToken;
    // Initial path preparation can block the first paint. Count the visible
    // standalone logo from its first frame, rather than from script execution.
    requestAnimationFrame(now => {
      if (startupToken !== introStartupToken || !introActive || !initialAutoPlay) return;
      introStarted = now;
      introElapsed = 0;
      if (loaded && playing) introOrigin = now;
    });
  }
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const embedded = window.parent !== window && (window.ZL_PRELUDE_WINDOWS_EXTERNAL || query.has('embedded'));
  const previewControls = !embedded && !settingsOnly;
  function artworkSource(images) {
    if (images.artworkUrl !== undefined) {
      // Only the parent renderer can grant the current managed poster URL.
      // User settings and messages cannot turn this into an arbitrary URL loader.
      if (
        !images._libraryManaged ||
        !window.ZL_PRELUDE_WINDOWS_EXTERNAL ||
        !window.ZL_PRELUDE_WINDOWS_ARTWORK_URL ||
        images.artworkUrl !== window.ZL_PRELUDE_WINDOWS_ARTWORK_URL
      )
        throw new Error('背景素材地址未经授权。');
      return window.ZL_PRELUDE_WINDOWS_ARTWORK_URL;
    }
    return images.artwork;
  }
  if (embedded) document.body.classList.add('embedded');
  // Prepare transparent outer surfaces while the opaque logo/scene covers them.
  // Closing must not trigger the first full-window background paint.
  document.body.classList.add('transition-ready');
  if (settingsOnly) {
    document.body.classList.add('settings-only');
    document.title = 'ChatGPT 启动动画设置';
  }
  const root = $('.window'),
    art = $('.artwork'),
    scene = $('.scene');
  const hud = $('.hud'),
    sweep = $('.light-sweep');
  const slider = $('#timeline'),
    pause = $('#pause'),
    subtitle = $('.subtitle');
  const shutter = $('.shutter-line'),
    shade = $('.shade');
  const syncFill = $('.sync-fill'),
    syncPhase = $('.sync-phase'),
    ratio = $('#ratio');
  const timecode = $('#timecode'),
    elapsedLabel = $('#elapsed');
  slider.max = String(duration / 1000);
  root.dataset.settingsOnly = String(settingsOnly);
  root.dataset.duration = String(duration / 1000);
  root.dataset.introDuration = String(introDuration / 1000);
  root.dataset.totalDuration = String((duration + introDuration) / 1000);
  if (introActive) {
    root.dataset.stage = 'intro';
    root.dataset.elapsed = '0.00';
  }
  let playing = false,
    elapsed = 0,
    origin = 0,
    frame = 0,
    lastUI = -Infinity;
  let completed = false,
    hiddenPause = false,
    mode = 'preview',
    loaded = false,
    settingsPending = false;
  // Shared with the line worker (contour-geometry.js, loaded before this script).
  const { clamp, smooth, fragmentSpan, splitPath, sortFragments, strokeMoving } = ZLPreludeWindowsContourGeometry;
  // Avoid invalidating a composited layer when its value has already reached its endpoint.
  const style = (node, property, value) => {
    const text = String(value);
    if (node.style[property] !== text) node.style[property] = text;
  };
  const send = (action, details = {}) => {
    if (embedded) {
      const data = { type: 'zl-prelude-windows-boot', action, ...details };
      if (window.ZL_PRELUDE_WINDOWS_EXTERNAL) window.ZL_PRELUDE_WINDOWS_SEND(data);
      else window.parent.postMessage(data, '*');
    }
  };
  const particles = Array.from({ length: reduced ? 0 : 14 }, (_, i) => {
    const node = document.createElement('i');
    node.className = 'particle';
    const size = i % 4 === 0 ? 3 : 1.5;
    Object.assign(node.style, {
      width: `${size}px`,
      height: `${size}px`,
      left: `${(i * 37 + 7) % 100}%`,
      top: `${(i * 23 + 17) % 100}%`
    });
    $('.particles').appendChild(node);
    return node;
  });
  const milestones = [
    [0, 0],
    [0.3, 0.48],
    [0.4, 0.72],
    [0.6, 0.97],
    [0.68, 1],
    [1, 1]
  ];
  function progress(t) {
    const p = t / duration;
    for (let i = 1; i < milestones.length; i++) {
      if (p <= milestones[i][0]) {
        const [a, x] = milestones[i - 1],
          [b, y] = milestones[i];
        return x + (y - x) * smooth((p - a) / (b - a));
      }
    }
    return 1;
  }
  // Split the selected image's own contours once; no particles are allocated per frame.
  const canvas = $('.line-art'),
    ctx = canvas.getContext('2d');
  // Cache the completed outline once. The worker presents it together with
  // moving fragments; the fallback retains the original two DOM canvases.
  let motionCanvas = document.createElement('canvas');
  motionCanvas.className = 'contour-motion';
  motionCanvas.width = canvas.width;
  motionCanvas.height = canvas.height;
  const contourLayers = document.createElement('div');
  contourLayers.className = 'contour-layers';
  canvas.before(contourLayers);
  contourLayers.append(canvas, motionCanvas);
  // Do not acquire a context before the worker capability check: transferring
  // a canvas after getContext() is forbidden, even if it has never been drawn.
  let motionCtx = null,
    motionWidth = motionCanvas.width,
    motionHeight = motionCanvas.height;
  let contourWorker = null,
    workerAttempt = null,
    workerPrepared = false,
    workerRunning = false,
    workerTransferred = false,
    workerDisabled = false,
    workerDisposed = false,
    workerRequest = 0;
  const workerPending = new Map(),
    contourAnimations = [];
  const workerStatus = (window.ZL_PRELUDE_WINDOWS_CONTOUR_WORKER_STATUS = {
    active: false,
    reason: 'pending',
    frames: 0
  });
  window.ZL_PRELUDE_WINDOWS_CONTOUR_WORKER_ACTIVE = false;
  window.ZL_PRELUDE_WINDOWS_RENDER_SETTLED = Promise.resolve();
  return {
    $,
    duration,
    standardIntro,
    get introDuration() {
      return introDuration;
    },
    set introDuration(value) {
      introDuration = value;
    },
    introDissolve,
    introDissolveEasing,
    scheduleLeadMs,
    introScale,
    get timeScale() {
      return timeScale;
    },
    set timeScale(value) {
      timeScale = value;
    },
    query,
    settingsOnly,
    settingsRequested,
    intro,
    get introActive() {
      return introActive;
    },
    set introActive(value) {
      introActive = value;
    },
    get introElapsed() {
      return introElapsed;
    },
    set introElapsed(value) {
      introElapsed = value;
    },
    get introOrigin() {
      return introOrigin;
    },
    set introOrigin(value) {
      introOrigin = value;
    },
    get initialAutoPlay() {
      return initialAutoPlay;
    },
    set initialAutoPlay(value) {
      initialAutoPlay = value;
    },
    externalIntroStarted,
    get introStarted() {
      return introStarted;
    },
    set introStarted(value) {
      introStarted = value;
    },
    get introStartupToken() {
      return introStartupToken;
    },
    set introStartupToken(value) {
      introStartupToken = value;
    },
    get plannedStart() {
      return plannedStart;
    },
    set plannedStart(value) {
      plannedStart = value;
    },
    get introFade() {
      return introFade;
    },
    set introFade(value) {
      introFade = value;
    },
    get introLeaving() {
      return introLeaving;
    },
    set introLeaving(value) {
      introLeaving = value;
    },
    reduced,
    previewControls,
    artworkSource,
    root,
    art,
    scene,
    hud,
    sweep,
    slider,
    pause,
    subtitle,
    shutter,
    shade,
    syncFill,
    syncPhase,
    ratio,
    timecode,
    elapsedLabel,
    get playing() {
      return playing;
    },
    set playing(value) {
      playing = value;
    },
    get elapsed() {
      return elapsed;
    },
    set elapsed(value) {
      elapsed = value;
    },
    get origin() {
      return origin;
    },
    set origin(value) {
      origin = value;
    },
    get frame() {
      return frame;
    },
    set frame(value) {
      frame = value;
    },
    get lastUI() {
      return lastUI;
    },
    set lastUI(value) {
      lastUI = value;
    },
    get completed() {
      return completed;
    },
    set completed(value) {
      completed = value;
    },
    get hiddenPause() {
      return hiddenPause;
    },
    set hiddenPause(value) {
      hiddenPause = value;
    },
    get mode() {
      return mode;
    },
    get loaded() {
      return loaded;
    },
    set loaded(value) {
      loaded = value;
    },
    get settingsPending() {
      return settingsPending;
    },
    set settingsPending(value) {
      settingsPending = value;
    },
    clamp,
    smooth,
    fragmentSpan,
    splitPath,
    sortFragments,
    strokeMoving,
    style,
    send,
    particles,
    milestones,
    progress,
    canvas,
    ctx,
    get motionCanvas() {
      return motionCanvas;
    },
    set motionCanvas(value) {
      motionCanvas = value;
    },
    contourLayers,
    get motionCtx() {
      return motionCtx;
    },
    set motionCtx(value) {
      motionCtx = value;
    },
    get motionWidth() {
      return motionWidth;
    },
    set motionWidth(value) {
      motionWidth = value;
    },
    get motionHeight() {
      return motionHeight;
    },
    set motionHeight(value) {
      motionHeight = value;
    },
    get contourWorker() {
      return contourWorker;
    },
    set contourWorker(value) {
      contourWorker = value;
    },
    get workerAttempt() {
      return workerAttempt;
    },
    set workerAttempt(value) {
      workerAttempt = value;
    },
    get workerPrepared() {
      return workerPrepared;
    },
    set workerPrepared(value) {
      workerPrepared = value;
    },
    get workerRunning() {
      return workerRunning;
    },
    set workerRunning(value) {
      workerRunning = value;
    },
    get workerTransferred() {
      return workerTransferred;
    },
    set workerTransferred(value) {
      workerTransferred = value;
    },
    get workerDisabled() {
      return workerDisabled;
    },
    set workerDisabled(value) {
      workerDisabled = value;
    },
    get workerDisposed() {
      return workerDisposed;
    },
    set workerDisposed(value) {
      workerDisposed = value;
    },
    get workerRequest() {
      return workerRequest;
    },
    set workerRequest(value) {
      workerRequest = value;
    },
    workerPending,
    contourAnimations,
    workerStatus
  };
}
