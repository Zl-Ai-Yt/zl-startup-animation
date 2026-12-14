/* Scene frame pacing and output sizing, shared by the scene worker, the main-thread
   player and the compatibility player. sceneTiming() is serialized with toString()
   into the page and the worker, so it must stay self-contained. */
(function (scope) {
  'use strict';
  function sceneTiming() {
    'use strict';
    const MAX_EDGE = 3840;
    // fps 0 follows the display refresh rate; 30 and 60 are targets.
    const sceneFps = value => (value === 0 || value === 60 ? value : 30);

    // Draw on a whole number of display refreshes so frame spacing stays even: a
    // 60 fps target on a 165 Hz panel runs at a steady 55 fps (every 3rd refresh)
    // instead of alternating 12 ms and 18 ms frames. The refresh interval is the
    // 25th percentile of 30 rAF gaps, which ignores dropped and late frames.
    function createFramePacer(fps) {
      const samples = [];
      let target = sceneFps(fps),
        vsync = 0,
        lastRefresh = 0,
        lastDraw = 0,
        skipped = Infinity,
        every = 1;
      function sample(now) {
        if (lastRefresh) {
          const gap = now - lastRefresh;
          if (gap > 2 && gap < 50) {
            samples.push(gap);
            if (samples.length >= 30) {
              samples.sort((a, b) => a - b);
              vsync = samples[7];
              samples.length = 0;
            }
          }
        }
        lastRefresh = now;
      }
      return {
        get fps() {
          return target;
        },
        setFps(value) {
          target = sceneFps(value);
          return target;
        },
        // Call when playback stops; the next refresh draws immediately.
        reset() {
          lastRefresh = 0;
          lastDraw = 0;
          skipped = Infinity;
        },
        // Call once per display refresh. Returns the seconds since the previous drawn
        // frame (0 for the first) when this refresh should draw, otherwise -1.
        step(now) {
          sample(now);
          every = target === 0 ? 1 : Math.max(1, Math.round(1000 / target / (vsync || 1000 / 60)));
          if (++skipped < every) return -1;
          skipped = 0;
          const delta = lastDraw ? (now - lastDraw) / 1000 : 0;
          lastDraw = now;
          return delta;
        },
        // Call once per display refresh while nothing is drawn yet: it only watches the
        // refresh interval. Returns true once the interval is known, so playback is
        // paced from its first frame (until then a 60 fps target would draw on every
        // refresh of a faster display).
        observe(now) {
          sample(now);
          return vsync > 0;
        },
        stats() {
          return { displayIntervalMs: vsync || null, refreshesPerFrame: every };
        }
      };
    }

    // "auto" renders at the window's real device-pixel size as fitted (cover crops,
    // contain letterboxes), so the scene is shown 1:1 instead of rescaled by the
    // browser. The presets keep a fixed height. Every result fits within 3840 px.
    function sceneOutputSize({ quality, ratio, fit, viewWidth, viewHeight, dpr }) {
      if (quality === 'auto') {
        const scale = Math.max(1, dpr || 1),
          w = Math.max(1, (viewWidth || 1920) * scale),
          h = Math.max(1, (viewHeight || 1080) * scale);
        let width = Math.ceil((fit === 'contain' ? Math.min(w, h * ratio) : Math.max(w, h * ratio)) / 16) * 16,
          height = Math.round(width / ratio);
        if (width > MAX_EDGE) {
          width = MAX_EDGE;
          height = Math.round(MAX_EDGE / ratio);
        }
        if (height > MAX_EDGE) {
          height = MAX_EDGE;
          width = Math.round(MAX_EDGE * ratio);
        }
        return { width: Math.max(16, width), height: Math.max(16, height) };
      }
      const base = quality === '4k' ? 2160 : quality === '720p' ? 720 : 1080;
      let width = Math.round(base * ratio),
        height = base;
      if (width > MAX_EDGE) {
        height = Math.round((height * MAX_EDGE) / width);
        width = MAX_EDGE;
      }
      return { width, height };
    }

    // Pixels actually moved into the page for a scene that the original engine renders at
    // `render` (its chosen quality, unchanged). The page shows it at the window's device-
    // pixel size, so sending more than that only made the browser shrink it again with a
    // plain bilinear filter. The frame is instead area-averaged to the shown size by the
    // capture program (never enlarged, same aspect ratio as the render), which keeps all
    // of the render's detail on screen and moves 3-4 times fewer bytes per frame in a
    // typical window. A window that shows the full render gets it unchanged.
    function sceneTransferSize({ render, fit, viewWidth, viewHeight, dpr }) {
      const ratio = render.width / render.height;
      const shown = sceneOutputSize({ quality: 'auto', ratio, fit, viewWidth, viewHeight, dpr });
      if (shown.width >= render.width || shown.height >= render.height)
        return { width: render.width, height: render.height };
      const width = Math.max(16, shown.width),
        height = Math.max(16, Math.min(render.height, Math.round(width / ratio)));
      return { width, height };
    }

    // Trim only the fully hidden sides of a centred cover. Keep the fitting axis
    // intact, a bilinear filter border, and matching parity for a pixel-exact centre.
    function visibleTransfer(full, viewWidth, viewHeight) {
      if (!(viewWidth > 0 && viewHeight > 0)) return full;
      const { width, height } = full;
      const trim = (extent, visible) => Math.max(0, Math.floor((extent - Math.max(16, visible + 4)) / 2));
      const x = trim(width, (height * viewWidth) / viewHeight);
      const y = trim(height, (width * viewHeight) / viewWidth);
      if (x + y < 16) return full;
      return { width: width - 2 * x, height: height - 2 * y, fullWidth: width, fullHeight: height };
    }

    return { sceneFps, createFramePacer, sceneOutputSize, sceneTransferSize, visibleTransfer };
  }
  const timing = sceneTiming();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { sceneTiming, ...timing };
    return;
  }
  scope.ZLPreludeWindowsSceneTiming = timing;
})(typeof self === 'undefined' ? {} : self);
