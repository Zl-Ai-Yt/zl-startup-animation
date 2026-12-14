// 尺寸与适配：线稿画布和动态层的尺寸、背景图的铺放方式
function createLayout(services) {
  const { art, scene, canvas } = services.setup;
  let backgroundFit = 'cover';
  // Contours stay in a normalized 1536 x 1024 space. The finished outline draws
  // at the displayed size in device pixels, so lines are not stretched by the browser.
  let lineScaleX = 1,
    lineScaleY = 1,
    linePixel = 1,
    motionScaleX = 1,
    motionScaleY = 1,
    motionPixel = 1;
  // Budgets of the 2D moving layer. The worker's GPU renderer draws the fragments at the
  // output resolution and does not use them; its 2D fallback keeps 4.2 MP (a maximized
  // 2560 x 1600 window at full resolution) and the main-thread fallback 2.1 MP.
  const lineLimit = 4096 * 2304,
    motionLimitMain = 2.1e6,
    motionLimitWorker = 4.2e6;
  const motionLimit = () => (services.setup.workerDisabled ? motionLimitMain : motionLimitWorker);
  function sizeMotionLayer(bw, bh, w) {
    const k = Math.min(1, Math.sqrt(motionLimit() / (bw * bh)));
    services.setup.motionWidth = Math.max(1, Math.round(bw * k));
    services.setup.motionHeight = Math.max(1, Math.round(bh * k));
    motionScaleX = services.setup.motionWidth / 1536;
    motionScaleY = services.setup.motionHeight / 1024;
    motionPixel = services.setup.motionWidth / Math.max(1, w);
  }
  function sizeLineCanvases(w, h) {
    const ratio = Math.max(1, window.devicePixelRatio || 1);
    let bw = Math.max(1, Math.round(w * ratio)),
      bh = Math.max(1, Math.round(h * ratio));
    // Bound memory and fill cost on very large or zoomed displays.
    if (bw * bh > lineLimit) {
      const k = Math.sqrt(lineLimit / (bw * bh));
      bw = Math.max(1, Math.floor(bw * k));
      bh = Math.max(1, Math.floor(bh * k));
    }
    if (canvas.width === bw && canvas.height === bh) return false;
    canvas.width = bw;
    canvas.height = bh;
    lineScaleX = bw / 1536;
    lineScaleY = bh / 1024;
    linePixel = bw / Math.max(1, w);
    // The moving layer is redrawn every frame and its fill cost rises steeply
    // with area. Moving lines do not need device sharpness, so it stays smaller.
    sizeMotionLayer(bw, bh, w);
    if (services.setup.workerTransferred)
      services.contours.queueWorker('resize', { ...services.contours.workerSize() });
    else {
      services.setup.motionCanvas.width = services.setup.motionWidth;
      services.setup.motionCanvas.height = services.setup.motionHeight;
    }
    return true;
  }
  let fittedRect = null,
    artworkSize = null;
  function fitBackground() {
    const width = scene.clientWidth,
      height = scene.clientHeight;
    const naturalWidth = art.naturalWidth || artworkSize?.width,
      naturalHeight = art.naturalHeight || artworkSize?.height;
    if (!width || !height || !naturalWidth || !naturalHeight) return;
    const choose = backgroundFit === 'contain' ? Math.min : Math.max;
    const scale = choose(width / naturalWidth, height / naturalHeight);
    const w = naturalWidth * scale,
      h = naturalHeight * scale;
    // Image and normalized contours share one proportional, centered rectangle.
    const previous = fittedRect;
    if (
      !previous ||
      previous.width !== width ||
      previous.height !== height ||
      previous.w !== w ||
      previous.h !== h ||
      previous.motion !== services.setup.motionCanvas
    ) {
      fittedRect = { width, height, w, h, motion: services.setup.motionCanvas };
      for (const node of [art, canvas, services.setup.motionCanvas])
        Object.assign(node.style, {
          inset: 'auto',
          left: `${(width - w) / 2}px`,
          top: `${(height - h) / 2}px`,
          width: `${w}px`,
          height: `${h}px`
        });
    }
    if (sizeLineCanvases(w, h)) services.contours.redrawLines();
  }
  if (window.ResizeObserver) new window.ResizeObserver(fitBackground).observe(scene);
  else window.addEventListener('resize', fitBackground);
  return {
    get backgroundFit() {
      return backgroundFit;
    },
    set backgroundFit(value) {
      backgroundFit = value;
    },
    get lineScaleX() {
      return lineScaleX;
    },
    get lineScaleY() {
      return lineScaleY;
    },
    get linePixel() {
      return linePixel;
    },
    get motionScaleX() {
      return motionScaleX;
    },
    get motionScaleY() {
      return motionScaleY;
    },
    get motionPixel() {
      return motionPixel;
    },
    sizeMotionLayer,
    get artworkSize() {
      return artworkSize;
    },
    set artworkSize(value) {
      artworkSize = value;
    },
    fitBackground
  };
}
