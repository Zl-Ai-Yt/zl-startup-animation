// Runtime-only appearance layer. No writes to the installed application.
export function installRenderer(payload, mount, createMediaHost, sceneDependencies = {}, createStartupGate, createClosingGate) {
  if (window.top !== window) return { installed: false, reason: 'child-frame' };
  if (window.__zlPreludeWindowsExtension) return { installed: true, alreadyActive: true };
  let frame = null,
    startupCover = null,
    settingsNotice = null,
    watchdog = 0,
    observer = null,
    priorFocus = null,
    disposed = false;
  let ready = false,
    completed = false,
    phase = 'loading',
    wallpaperURL = null,
    lastImage = null;
  let cancelStartupWait = null,
    probeStartupWait = null,
    startupWaitMs = 0,
    startupWaitReason = 'not-needed';
  let startupWaitDiagnostics = null;
  let closingGate = null, closingWait = null, closingReleased = false;
  function clearClosingWait() {
    closingWait?.remove();
    closingWait = null;
  }
  function skipOpening() {
    const skip = frame?.contentWindow?.ZL_PRELUDE_WINDOWS_SKIP_OPENING;
    if (phase !== 'playing' || !closingGate || typeof skip !== 'function') return false;
    skip();
    return true;
  }
  function showClosingWait() {
    if (closingWait) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'zl-prelude-windows-closing-wait';
    button.textContent = '正在等待 ChatGPT · Esc 跳过';
    button.title = '点击或按 Esc 跳过本次动画';
    Object.assign(button.style, {
      position: 'fixed', zIndex: '2147483647', bottom: '9%', left: '50%', transform: 'translateX(-50%)',
      padding: '9px 16px', borderRadius: '24px', border: '1px solid #ffffff40',
      background: '#111622db', color: 'white', font: '13px/1.5 system-ui', cursor: 'pointer',
      whiteSpace: 'nowrap'
    });
    button.style.setProperty('-webkit-app-region', 'no-drag');
    button.addEventListener('click', skipOpening);
    document.body.appendChild(keepPainted(button));
    closingWait = button;
  }
  // The native launcher reports when the ChatGPT window is really on screen (its page
  // reports "visible" while the window is still hidden). Without that signal the
  // original shell-ready gate applies.
  const startupSignal = payload.startupSignal === true;
  const revealLimitMs = 25000;
  function needsScene() {
    return (
      !!selectedScene &&
      mediaHost.allowsMotion(
        payload.sharedSettings.images,
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      )
    );
  }
  function completeWithoutReveal() {
    ready = completed = true;
    phase = 'complete';
  }
  // 只在揭幕超时且动态画面尚未就绪时验证封面。正常开场不额外解码。
  async function settlePoster() {
    let timer;
    try {
      const images = payload.sharedSettings.images;
      const image = images.artworkUrl === undefined ? images.artwork : selectedArtworkURL;
      if (!image || images._libraryBlank) throw new Error('没有可用的场景封面。');
      if (lastImage !== image)
        background({
          image,
          strength: images.wallpaperStrength ?? 42,
          fit: images.backgroundFit,
          motion: selectedScene.identity
        });
      if (lastImage !== image || !root.hasAttribute('data-zl-prelude-windows-skin'))
        throw new Error('场景封面未应用。');
      const poster = new Image();
      poster.src = wallpaperURL || image;
      await Promise.race([
        poster.decode(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('场景封面解码超时。')), 2000);
        })
      ]);
      if (disposed || phase !== 'checking-poster') return;
      if (lastImage !== image || !root.hasAttribute('data-zl-prelude-windows-skin'))
        throw new Error('场景封面已变化。');
      if (!mediaHost.status(backgroundPlayer)?.ready) {
        posterFallback = true;
        sceneFailure ||= { code: 'SCENE_REVEAL_TIMEOUT', message: '动态场景尚未就绪，已显示封面。' };
      }
      completeWithoutReveal();
    } catch (error) {
      if (disposed || phase !== 'checking-poster') return;
      if (mediaHost.status(backgroundPlayer)?.ready) return completeWithoutReveal();
      sceneFailure = { code: 'SCENE_POSTER_UNAVAILABLE', message: error.message };
      phase = 'failed';
    } finally {
      clearTimeout(timer);
    }
  }
  function finishWithoutReveal() {
    if (!skipStartupWait || windowRevealed || !startupSignal) return false;
    skipStartupWait();
    startupWaitReason = 'reveal-timeout';
    ready = false;
    try {
      if (openingPlayer) mediaHost.handoff(openingPlayer);
    } catch (error) {
      console.warn('ZL-Prelude-Windows background motion:', error.message);
      if (!selectedScene) {
        phase = 'failed';
        return true;
      }
    } finally {
      removeOverlay();
    }
    if (needsScene() && !mediaHost.status(backgroundPlayer)?.ready) {
      phase = 'checking-poster';
      void settlePoster();
    } else completeWithoutReveal();
    return true;
  }
  function stopWatchdog() {
    clearTimeout(watchdog);
    watchdog = 0;
  }
  function armWatchdog(limit = revealLimitMs) {
    stopWatchdog();
    const timer = setTimeout(() => {
      if (watchdog !== timer || !frame || disposed) return;
      if (finishWithoutReveal()) return;
      phase = 'timeout';
      removeOverlay();
    }, limit);
    watchdog = timer;
  }
  let windowRevealed = !startupSignal;
  const contourWorkers = new Set(),
    contourWorkerURLs = new Set();
  const selectedScene = payload.sharedSettings?.images?.scene;
  let sceneFailure = null,
    posterFallback = false;
  // The channel to the original engine's frames (scene-resource-bridge.mjs).
  const sceneLoader =
    selectedScene && typeof sceneDependencies.createAssetLoader === 'function'
      ? sceneDependencies.createAssetLoader(window, payload.sharedSettings.images._sceneBridge)
      : null;
  let skipStartupWait = null,
    cleanupStartupUI = null;
  let backgroundPlayer = null,
    backgroundLayer = null,
    openingPlayer = null,
    openingLayer = null,
    lastMotion = null,
    pausedByVisibility = false;
  let selectedMotionURL = payload.sharedSettings?.images?.motionUrl || null;
  const managed = !!payload.sharedSettings?.images?._libraryManaged;
  // The app's own local-file protocol (app-profile.json mediaUrlPrefix, e.g. app://fs/@fs/).
  const mediaPrefix = typeof payload.app?.mediaUrlPrefix === 'string' ? payload.app.mediaUrlPrefix : 'app://fs/@fs/';
  const selectedArtworkURL = (() => {
    const images = payload.sharedSettings?.images,
      url = images?.artworkUrl;
    if (
      !managed ||
      images._libraryBlank ||
      typeof url !== 'string' ||
      !url.startsWith(mediaPrefix) ||
      !/^[A-Za-z]:\//.test(url.slice(mediaPrefix.length)) ||
      !/^[a-f0-9-]{36}$/.test(images._librarySelectionId || '')
    )
      return null;
    try {
      const parsed = new URL(url),
        expected = new URL(mediaPrefix),
        path = decodeURIComponent(parsed.pathname);
      if (
        parsed.protocol !== expected.protocol ||
        parsed.hostname !== expected.hostname ||
        parsed.port ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash ||
        parsed.href !== url ||
        /[\\\u0000-\u001f\u007f]/.test(path)
      )
        return null;
      const filename = parsed.pathname.slice(parsed.pathname.lastIndexOf('/') + 1);
      if (
        !/^poster-native-[a-f0-9-]{36}\.(jpg|png|webp)$/.test(filename) ||
        !parsed.pathname.endsWith(`/Windows/media-library/items/${images._librarySelectionId}/${filename}`)
      )
        return null;
      return url;
    } catch {
      return null;
    }
  })();
  const root = document.documentElement;
  // A replacement document (signing out reloads the page) may already show the static
  // wallpaper from its first paint (extension/early-skin.mjs). Take over from it: keep
  // its blurred placeholder until the full poster is decoded, and restore what the
  // document had before it, not what it set.
  const earlySkin = window.__zlPreludeWindowsEarlySkin || null;
  delete window.__zlPreludeWindowsEarlySkin;
  if (earlySkin && !earlySkin.applied) earlySkin.cancelled = true;
  const earlyOriginal = earlySkin?.applied ? earlySkin.original : null;
  let earlyFrame = 0,
    earlyTimer = 0;
  function dropEarlySkin() {
    if (!earlySkin) return;
    cancelAnimationFrame(earlyFrame);
    clearTimeout(earlyTimer);
    earlyFrame = earlyTimer = 0;
    earlySkin.style?.remove();
    root.removeAttribute('data-zl-prelude-windows-early');
    root.removeAttribute('data-zl-prelude-windows-early-ready');
  }
  function revealRestoredPoster() {
    if (!earlySkin?.applied) return;
    // Paint the decoded texture before the compositor begins to crossfade it.
    // Removing the extra layer then leaves the exact same CSS body background.
    earlyFrame = requestAnimationFrame(() => {
      earlyFrame = requestAnimationFrame(() => {
        earlyFrame = 0;
        if (disposed || !root.hasAttribute('data-zl-prelude-windows-early')) return;
        const fade = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : earlySkin.fadeMs;
        if (!fade) return dropEarlySkin();
        root.setAttribute('data-zl-prelude-windows-early-ready', '');
        earlyTimer = setTimeout(dropEarlySkin, fade + 34);
      });
    });
  }
  const before = new Map(
    ['--zl-prelude-windows-wallpaper', '--zl-prelude-windows-wash', '--zl-prelude-windows-fit'].map(key => [
      key,
      earlyOriginal
        ? (earlyOriginal.properties.find(entry => entry[0] === key) || [key, '', '']).slice(1)
        : [root.style.getPropertyValue(key), root.style.getPropertyPriority(key)]
    ])
  );
  const originalAttribute = earlyOriginal ? earlyOriginal.attribute : root.getAttribute('data-zl-prelude-windows-skin');
  // ChatGPT 26.1117 hides every direct child of <body> except its own startup loader
  // until its interface is ready (`body[data-desktop-starting] > :not(.startup-loader)
  // { opacity: 0; pointer-events: none }`), which is often seconds into the opening or
  // after it. The opening's own layers are body children too, so they set their own
  // paint and input here; ChatGPT's loader and #root keep their behaviour.
  function keepPainted(node) {
    node.style.setProperty('opacity', '1', 'important');
    node.style.setProperty('pointer-events', 'auto', 'important');
    return node;
  }
  const style = document.createElement('style');
  style.id = 'zl-prelude-windows-extension-style';
  style.textContent = payload.skin;
  function clearMotion() {
    if (backgroundPlayer) mediaHost.release(backgroundPlayer);
    backgroundPlayer = null;
    lastMotion = null;
    pausedByVisibility = false;
    backgroundLayer?.remove();
    backgroundLayer = null;
  }
  function playBackground() {
    if (backgroundPlayer && !document.hidden) mediaHost.play(backgroundPlayer, 'visibility').catch(() => {});
  }
  const mediaHost = createMediaHost(window, {
    allowURL: url => url === selectedMotionURL,
    scene: {
      ...sceneDependencies,
      windowCover: true,
      nativeFrame: sceneLoader?.nativeFrame,
      nativePointer: sceneLoader?.nativePointer
    },
    onReplace(next, previous) {
      if (openingPlayer === previous) openingPlayer = next;
      if (backgroundPlayer === previous) backgroundPlayer = next;
    },
    onMount(node) {
      // Apply-only launches may mount before the selected poster is confirmed.
      if (!style.isConnected) document.head.appendChild(style);
      if (openingPlayer && openingPlayer !== node) mediaHost.release(openingPlayer);
      openingPlayer = node;
      openingLayer = document.createElement('div');
      openingLayer.className = 'zl-prelude-windows-wallpaper-layer';
      openingLayer.setAttribute('aria-hidden', 'true');
      node.className = 'zl-prelude-windows-background-player';
      const wash = document.createElement('div');
      wash.className = 'zl-prelude-windows-background-wash';
      openingLayer.append(node, wash);
      document.body.prepend(openingLayer);
    },
    onHandoff(node, kind, identity) {
      if (!root.hasAttribute('data-zl-prelude-windows-skin') || (backgroundPlayer && lastMotion === identity)) {
        mediaHost.release(node);
        return;
      }
      clearMotion();
      lastMotion = identity;
      backgroundPlayer = node;
      backgroundLayer = openingLayer;
      openingPlayer = openingLayer = null;
      backgroundLayer.id = 'zl-prelude-windows-background-media';
      if (document.hidden) {
        pausedByVisibility = true;
        mediaHost.pause(node, 'visibility');
      } else if (kind === 'video' && node.paused) playBackground();
    },
    onRelease(node) {
      if (node === openingPlayer) {
        openingPlayer = null;
        openingLayer?.remove();
        openingLayer = null;
      }
      if (node === backgroundPlayer) {
        backgroundPlayer = null;
        backgroundLayer?.remove();
        backgroundLayer = null;
      }
    },
    onReady(node) {
      if (node === openingPlayer || node === backgroundPlayer) {
        sceneFailure = null;
        posterFallback = false;
        if (phase === 'checking-poster') completeWithoutReveal();
      }
    },
    onError(node, error) {
      if (node?.dataset.motionKind === 'scene')
        sceneFailure = {
          code: error?.code || 'SCENE_GPU_UNAVAILABLE',
          message: error?.message || '互动场景不可用，已保留封面。'
        };
    },
    onSourceChanged(node) {
      if (node === backgroundPlayer) playBackground();
      if (node === openingPlayer) frame?.contentWindow?.ZL_PRELUDE_WINDOWS_MOTION_SOURCE_CHANGED?.();
    }
  });
  function visibility() {
    closingGate?.reset();
    if (closingReleased && phase === 'playing') {
      if (document.hidden) stopWatchdog();
      else armWatchdog(5000);
    }
    if (backgroundPlayer?.dataset.motionKind === 'scene') {
      if (document.hidden) mediaHost.pause(backgroundPlayer, 'visibility');
      else mediaHost.play(backgroundPlayer, 'visibility');
      return;
    }
    if (backgroundPlayer?.tagName !== 'VIDEO') return;
    if (document.hidden) {
      pausedByVisibility = !backgroundPlayer.paused;
      backgroundPlayer.pause();
    } else if (pausedByVisibility) {
      pausedByVisibility = false;
      playBackground();
    }
  }
  document.addEventListener('visibilitychange', visibility);
  function removeOverlay() {
    clearClosingWait();
    closingGate = null;
    closingReleased = false;
    skipStartupWait = null;
    cleanupStartupUI?.();
    cleanupStartupUI = null;
    cancelStartupWait?.();
    cancelStartupWait = null;
    stopWatchdog();
    observer?.disconnect();
    observer = null;
    startupCover?.remove();
    startupCover = null;
    frame?.contentWindow?.ZL_PRELUDE_WINDOWS_DISPOSE_CONTOUR_WORKER?.();
    for (const worker of contourWorkers) worker.terminate();
    contourWorkers.clear();
    for (const url of contourWorkerURLs) URL.revokeObjectURL(url);
    contourWorkerURLs.clear();
    frame?.remove();
    frame = null;
    mediaHost.releaseUnclaimed();
    if (priorFocus?.isConnected) priorFocus.focus();
    priorFocus = null;
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    removeOverlay();
    clearMotion();
    mediaHost.dispose();
    sceneLoader?.dispose();
    style.remove();
    dropEarlySkin();
    settingsNotice?.remove();
    settingsNotice = null;
    if (wallpaperURL) URL.revokeObjectURL(wallpaperURL);
    wallpaperURL = null;
    lastImage = null;
    originalAttribute === null
      ? root.removeAttribute('data-zl-prelude-windows-skin')
      : root.setAttribute('data-zl-prelude-windows-skin', originalAttribute);
    for (const [key, [value, priority]] of before)
      value ? root.style.setProperty(key, value, priority) : root.style.removeProperty(key);
    window.removeEventListener('message', message);
    window.removeEventListener('keydown', keyboard, true);
    document.removeEventListener('visibilitychange', visibility);
    delete window.__zlPreludeWindowsExtension;
    try { window.dispatchEvent(new Event('zl-prelude-windows-appearance-disposed')); } catch {}
  }
  function background(data) {
    if (data.clear && managed) {
      clearMotion();
      mediaHost.releaseUnclaimed();
      dropEarlySkin();
      root.removeAttribute('data-zl-prelude-windows-skin');
      root.style.removeProperty('--zl-prelude-windows-wallpaper');
      if (wallpaperURL) URL.revokeObjectURL(wallpaperURL);
      wallpaperURL = null;
      lastImage = null;
      return;
    }
    const nativeArtwork = !!selectedArtworkURL && data.image === selectedArtworkURL;
    if (typeof data.image !== 'string' || (!nativeArtwork && !/^data:image\/(png|jpeg|webp);base64,/.test(data.image)))
      return false;
    if (!style.isConnected) document.head.appendChild(style);
    const strength = Number.isFinite(data.strength) ? Math.max(0, Math.min(75, data.strength)) : 42;
    if (strength === 0 || !data.motion || data.motion !== lastMotion) clearMotion();
    // The selected native poster is shared with the opening image and video poster.
    // Inline data URLs use a short Blob URL to avoid CSS token-size limits.
    if (strength > 0 && data.image !== lastImage) {
      const previous = wallpaperURL;
      let source = data.image,
        nextOwnedURL = null;
      if (!nativeArtwork) {
        const comma = data.image.indexOf(','),
          mime = data.image.slice(5, data.image.indexOf(';'));
        const binary = atob(data.image.slice(comma + 1)),
          bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        source = nextOwnedURL = URL.createObjectURL(new Blob([bytes], { type: mime }));
      }
      wallpaperURL = nextOwnedURL;
      lastImage = data.image;
      root.style.setProperty('--zl-prelude-windows-wallpaper', `url(${JSON.stringify(source)})`);
      if (previous) URL.revokeObjectURL(previous);
    }
    if (strength === 0) {
      root.style.removeProperty('--zl-prelude-windows-wallpaper');
      if (wallpaperURL) URL.revokeObjectURL(wallpaperURL);
      wallpaperURL = null;
      lastImage = null;
    }
    root.style.setProperty('--zl-prelude-windows-wash', String(1 - strength / 100));
    root.style.setProperty('--zl-prelude-windows-fit', data.fit === 'contain' ? 'contain' : 'cover');
    root.toggleAttribute('data-zl-prelude-windows-skin', strength > 0);
    return true;
  }
  async function restoreBackground() {
    const images = payload.sharedSettings.images;
    try {
      if (images._libraryBlank) background({ clear: true });
      else {
        const image = images.artworkUrl === undefined ? images.artwork : selectedArtworkURL;
        if (!image) throw new Error('背景封面无效。');
        const applied = background({
          image,
          strength: images.wallpaperStrength ?? 42,
          fit: images.backgroundFit,
          motion: images.scene?.identity || images.motionUrl || images.motion
        });
        if (!applied) throw new Error('背景封面无效。');
        if (root.hasAttribute('data-zl-prelude-windows-skin')) {
          const poster = new Image();
          poster.src = wallpaperURL || image;
          const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
          await poster.decode();
          if (disposed) return;
          revealRestoredPoster();
          if (mediaHost.allowsMotion(images, reduced) && (images.scene || images.motionUrl || images.motion)) {
            let node;
            try {
              node = mediaHost.create({ ...images, artwork: poster.src });
              mediaHost.mount(node);
              mediaHost.handoff(node);
            } catch (error) {
              if (node) mediaHost.release(node);
              if (images.scene) sceneFailure ||= { code: 'SCENE_PLAYER_UNAVAILABLE', message: error.message };
              // The selected poster is already visible and must survive a motion failure.
              console.warn('ZL-Prelude-Windows background motion:', error.message);
            }
          }
        }
      }
      if (disposed) return;
      ready = completed = true;
      phase = 'complete';
    } catch (error) {
      if (disposed) return;
      // When a replacement page has an inline preview, a failed poster
      // should not make the login page flash or block its controls.
      if (!earlySkin?.applied || !earlySkin.fadeMs) background({ clear: true });
      phase = 'failed';
      console.error('ZL-Prelude-Windows background:', error.message);
    }
  }
  function show(settings = false) {
    if (disposed || frame) return;
    // Login and other replacement documents keep their own first paint and focus.
    if (payload.applyOnly && !settings) return restoreBackground();
    // The opening (or the settings panel) covers the window itself.
    dropEarlySkin();
    priorFocus = document.activeElement;
    phase = settings ? 'settings' : 'loading';
    let startupSkipped = !settings && !!window.__zlPreludeWindowsStartupSkipped;
    if (startupSkipped) {
      delete window.__zlPreludeWindowsStartupSkipped;
      window.__zlPreludeWindowsStartupCurtain?.release();
    }
    const waiting = !settings && !payload.applyOnly && !startupSkipped;
    if (waiting) {
      startupCover = document.createElement('div');
      startupCover.id = 'zl-prelude-windows-startup-cover';
      Object.assign(startupCover.style, { position: 'fixed', inset: '0', zIndex: '2147483646', background: '#000' });
      startupCover.style.setProperty('-webkit-app-region', 'drag');
      // Same mark, size and place as the launcher cover and the opening's first beat.
      if (typeof payload.brandMark === 'string' && /^[MmLlHhVvCcZz0-9.,\s+-]{16,16384}$/.test(payload.brandMark)) {
        const ns = 'http://www.w3.org/2000/svg',
          svg = document.createElementNS(ns, 'svg'),
          path = document.createElementNS(ns, 'path');
        svg.setAttribute('viewBox', '0 0 21 21');
        svg.setAttribute('aria-hidden', 'true');
        Object.assign(svg.style, {
          position: 'absolute',
          left: '50%',
          top: '50%',
          width: '56px',
          height: '56px',
          margin: '-28px 0 0 -28px',
          display: 'block',
          pointerEvents: 'none'
        });
        path.setAttribute('fill', '#ffffff');
        path.setAttribute('d', payload.brandMark);
        svg.append(path);
        startupCover.append(svg);
      }
      document.body.appendChild(keepPainted(startupCover));
      // The launcher curtain can hand over only after this opaque cover exists.
      window.__zlPreludeWindowsStartupCurtain?.release();
    }
    frame = document.createElement('iframe');
    frame.id = 'zl-prelude-windows-extension-overlay';
    frame.title = '启动动画';
    Object.assign(frame.style, {
      position: 'fixed',
      inset: '0',
      width: '100%',
      height: '100%',
      border: '0',
      zIndex: '2147483646',
      background: '#000',
      colorScheme: 'dark',
      visibility: 'hidden'
    });
    const current = frame;
    // Register this before load, so Escape also works while the frame is being prepared.
    skipStartupWait = waiting
      ? () => {
          if (frame !== current || disposed) return;
          startupSkipped = true;
          closingGate = null;
          phase = 'skipping';
          if (current.contentWindow) current.contentWindow.ZL_PRELUDE_WINDOWS_APPLY_ONLY = true;
          cancelStartupWait?.();
        }
      : null;
    const startupGate = waiting
      ? createStartupGate({
          startupSignal,
          revealLimitMs,
          shellReadySelector: payload.app?.shellReadySelector,
          revealed: () => windowRevealed,
          workerReady: () => frame?.contentWindow?.ZL_PRELUDE_WINDOWS_CONTOUR_WORKER_ACTIVE === true,
          observe: value => {
            startupWaitDiagnostics = value;
          },
          finishedGate: (ms, reason) => {
            startupWaitMs = ms;
            startupWaitReason = reason;
            if (reason === 'reveal-timeout') finishWithoutReveal();
          },
          bind: (cancel, probe) => {
            cancelStartupWait = cancel;
            probeStartupWait = probe;
          }
        })
      : null;
    const startupQuiet = startupGate?.promise || Promise.resolve();
    if (
      waiting &&
      selectedScene &&
      selectedArtworkURL &&
      sceneLoader &&
      mediaHost.allowsMotion(
        payload.sharedSettings.images,
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      )
    ) {
      try {
        mediaHost.preloadScene?.(payload.sharedSettings.images);
      } catch {
        // Optional prefetch. setupMotion still owns the normal fallback and error UI.
      }
    }
    current.addEventListener(
      'load',
      async () => {
        if (frame !== current || disposed) return;
        try {
          const win = current.contentWindow,
            doc = win.document;
          // No inline script, eval, network server, or CSP change is needed.
          doc.documentElement.innerHTML = payload.html;
          const css = doc.createElement('style');
          css.textContent = payload.css;
          doc.head.appendChild(css);
          doc.body.classList.add('embedded');
          // The same mark covers initialization and the short opening beat, so a
          // slow launch does not add another half second after initialization.
          win.ZL_PRELUDE_WINDOWS_INTRO_STARTED = win.performance.now();
          win.ZL_PRELUDE_WINDOWS_COVER_MARK = payload.coverMark === true;
          win.ZL_PRELUDE_WINDOWS_EXTERNAL = true;
          win.ZL_PRELUDE_WINDOWS_ASSETS = payload.assets;
          win.ZL_PRELUDE_WINDOWS_OPEN_SETTINGS = settings;
          win.ZL_PRELUDE_WINDOWS_ARTWORK_URL = selectedArtworkURL;
          win.ZL_PRELUDE_WINDOWS_SETTINGS = payload.sharedSettings;
          win.ZL_PRELUDE_WINDOWS_APPLY_ONLY = !!(payload.applyOnly || startupSkipped) && !settings;
          win.ZL_PRELUDE_WINDOWS_MEDIA_HOST = mediaHost;
          if (waiting && !startupSkipped) {
            // Only the installed opening gets this bridge. Observe the parent document
            // synchronously, never an iframe, a media-ready event or the worker clock.
            const gate = createClosingGate({ shellReadySelector: payload.app?.shellReadySelector });
            closingGate = gate;
            win.ZL_PRELUDE_WINDOWS_TRY_CLOSE = boundary => {
              if (disposed || frame !== current || closingGate !== gate || phase !== 'playing') return false;
              const stable = gate.sample(boundary);
              if (!boundary) return false;
              if (!stable) {
                showClosingWait();
                return false;
              }
              clearClosingWait();
              closingGate = null;
              closingReleased = true;
              armWatchdog(5000);
              return true;
            };
          }
          if (payload.workerSource && typeof window.Worker === 'function') {
            win.ZL_PRELUDE_WINDOWS_CREATE_CONTOUR_WORKER = () => {
              if (frame !== current || disposed) throw new Error('The animation frame has closed.');
              // This obeys the host's existing CSP. Unsupported/blocked workers
              // fall back to the original renderer without weakening that policy.
              const url = URL.createObjectURL(new Blob([payload.workerSource], { type: 'text/javascript' }));
              contourWorkerURLs.add(url);
              try {
                const worker = new window.Worker(url, { name: 'startup-contours' });
                contourWorkers.add(worker);
                return worker;
              } catch (error) {
                URL.revokeObjectURL(url);
                contourWorkerURLs.delete(url);
                throw error;
              }
            };
          }
          win.ZL_PRELUDE_WINDOWS_ASSETS_PREPARED = () => startupGate?.prepared();
          // The function is compiled in the parent realm. A closure-bound bridge
          // preserves frame identity without weakening postMessage source checks.
          win.ZL_PRELUDE_WINDOWS_SEND = data => message({ source: win, data });
          if (waiting) {
            const skip = doc.querySelector('.skip'),
              imageSettings = doc.querySelector('#image-settings');
            const oldDisabled = imageSettings?.disabled;
            // The fixed opaque logo already covers the scene. Keep its canvas
            // layers renderable so the opening draw is prepared during this gate.
            if (imageSettings) imageSettings.disabled = true;
            const skipClick = event => {
              event.preventDefault();
              event.stopImmediatePropagation();
              skipStartupWait?.();
            };
            const skipKey = event => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopImmediatePropagation();
                skipStartupWait?.();
              }
            };
            skip?.addEventListener('click', skipClick);
            doc.addEventListener('keydown', skipKey, true);
            cleanupStartupUI = () => {
              skip?.removeEventListener('click', skipClick);
              doc.removeEventListener('keydown', skipKey, true);
              if (imageSettings) imageSettings.disabled = oldDisabled;
            };
            current.focus();
          }
          // Decode the original image and prepare the exact paths while the app
          // settles. Playback itself remains gated by the frame/long-task probe.
          win.ZL_PRELUDE_WINDOWS_STARTUP_READY = startupQuiet.then(() => {
            if (frame !== current || disposed) return false;
            win.ZL_PRELUDE_WINDOWS_APPLY_ONLY = !!(payload.applyOnly || startupSkipped) && !settings;
            cleanupStartupUI?.();
            cleanupStartupUI = null;
            skipStartupWait = null;
            return true;
          });
          // Only a visible opaque opening may cover unconfirmed wallpaper work.
          // A hidden apply-only frame must wait for applyImages to confirm success.
          const selected = payload.sharedSettings?.images;
          if (waiting && !selected?._libraryBlank && (selectedArtworkURL || selected?.artwork)) {
            background({
              image: selectedArtworkURL || selected.artwork,
              strength: selected.wallpaperStrength ?? 42,
              fit: selected.backgroundFit,
              motion: selected.scene?.identity || selected.motionUrl || selected.motion || null
            });
          }
          mount(win);
          if (!win.ZL_PRELUDE_WINDOWS_APPLY_ONLY || settings)
            requestAnimationFrame(() => {
              if (frame !== current || disposed || (win.ZL_PRELUDE_WINDOWS_APPLY_ONLY && !settings)) return;
              // about:blank never becomes visible. Inline HTML/CSS and the black
              // opening have been mounted before their first visible frame.
              current.style.visibility = 'visible';
              startupCover?.remove();
              startupCover = null;
              current.focus();
            });
        } catch (error) {
          phase = 'failed';
          console.error('ZL-Prelude-Windows extension:', error.message);
          removeOverlay();
        }
      },
      { once: true }
    );
    current.src = 'about:blank';
    document.body.appendChild(keepPainted(current));
    armWatchdog();
  }
  // revealedAt: the launcher's reveal time in Unix ms, when it reports one. The half-second
  // intro counts from that moment rather than from when this call got through, so a
  // late signal (a busy page) does not keep the mark on screen longer.
  function windowShown(revealedAt) {
    if (windowRevealed || startupWaitReason === 'reveal-timeout') return false;
    windowRevealed = true;
    if (skipStartupWait) armWatchdog();
    queueMicrotask(() => probeStartupWait?.());
    const win = frame?.contentWindow;
    // Only while the opening still waits, and only once the frame's own document is set up.
    if (cancelStartupWait && win && Number.isFinite(win.ZL_PRELUDE_WINDOWS_INTRO_STARTED)) {
      const now = win.performance.now();
      let at = now;
      if (typeof revealedAt === 'number' && Number.isFinite(revealedAt)) {
        const local = revealedAt - win.performance.timeOrigin;
        // Bounded: a clock disagreement can neither shorten the intro by more than a
        // second nor schedule it in the future.
        if (local <= now) at = Math.max(local, now - 1000);
      }
      win.ZL_PRELUDE_WINDOWS_INTRO_RESTARTED = at;
    }
    return true;
  }
  function message(event) {
    if (!frame || event.source !== frame.contentWindow || event.data?.type !== 'zl-prelude-windows-boot') return;
    const data = event.data;
    if (data.action === 'background') {
      // Prepare and paint the selected original beneath the opaque opening.
      // The startup quiet gate absorbs this work before playback. Deferring it
      // to reveal blocks the 300 ms collapse with base64 decoding and the first
      // full-resolution wallpaper paint, skipping most of its intermediate frames.
      background(data);
    }
    if (data.action === 'ready') {
      ready = true;
      phase = 'playing';
      // Asset readiness is not UI readiness. Retire the load watchdog immediately,
      // before even the first animation frame can be delayed by a busy application.
      if (closingGate) stopWatchdog();
      else if (startupSignal) armWatchdog();
      frame.style.background = 'transparent';
    }
    if (data.action === 'complete') {
      completed = true;
      phase = 'complete';
      removeOverlay();
    }
    if (data.action === 'assetError') {
      phase = 'failed';
      if (managed) background({ clear: true });
      removeOverlay();
    }
    if (data.action === 'settings-open') {
      phase = 'settings';
      clearClosingWait();
      closingGate = null;
      stopWatchdog();
    }
    if (data.action === 'settings-close') {
      phase = 'playing';
      watchdog = setTimeout(removeOverlay, revealLimitMs);
    }
    if (data.action === 'restore') dispose();
  }
  function keyboard(event) {
    if (event.key === 'Escape' && !skipStartupWait && skipOpening()) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key === 'Escape' && skipStartupWait) {
      event.preventDefault();
      event.stopPropagation();
      skipStartupWait();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.altKey && event.code === 'KeyB') {
      event.preventDefault();
      openSettings();
    }
  }
  function openSettings() {
    if (disposed) return;
    if (frame?.contentWindow?.launcherUI) {
      frame.contentWindow.launcherUI.openSettings();
      return;
    }
    if (settingsNotice?.open) return;
    // Opening a help panel must not decode the background or rebuild its contours.
    const dialog = document.createElement('dialog');
    settingsNotice = dialog;
    Object.assign(dialog.style, {
      background: '#12151c',
      color: '#f3f4f7',
      border: '1px solid #535866',
      borderRadius: '16px',
      padding: '28px',
      maxWidth: '460px',
      font: '15px/1.7 system-ui',
      zIndex: '2147483647'
    });
    const heading = document.createElement('h2');
    heading.textContent = '图片配置';
    const description = document.createElement('p');
    description.textContent =
      '请打开“修改图片配置.bat”上传图片、视频或互动场景 .pkg，管理字幕、固定选择和轮换模式。所有设置统一保存在本机素材库。';
    const close = document.createElement('button');
    close.textContent = '关闭';
    close.addEventListener('click', () => dialog.close());
    const restore = document.createElement('button');
    restore.textContent = '关闭美化，恢复 ChatGPT 外观';
    restore.addEventListener('click', dispose);
    for (const button of [close, restore])
      Object.assign(button.style, {
        margin: '12px 12px 0 0',
        padding: '8px 12px',
        borderRadius: '8px',
        cursor: 'pointer',
        background: '#272d39',
        color: '#fff',
        border: '1px solid #667083'
      });
    dialog.append(heading, description, close, restore);
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (settingsNotice === dialog) settingsNotice = null;
    });
    document.body.append(keepPainted(dialog));
    dialog.showModal();
  }
  window.addEventListener('message', message);
  window.addEventListener('keydown', keyboard, true);
  function setMotionSource(url, kind) {
    if (
      disposed ||
      !['video', 'image'].includes(kind) ||
      typeof url !== 'string' ||
      (!url.startsWith('blob:') && url !== selectedMotionURL)
    )
      return false;
    const node = backgroundPlayer || openingPlayer;
    if (!node) return false;
    return mediaHost.replaceSource(node, url, kind);
  }
  function status() {
    const scene = mediaHost.status(backgroundPlayer || openingPlayer);
    const sceneSettled = !needsScene() || !!scene?.ready || !!sceneFailure || scene?.state === 'poster';
    return {
      ready: ready && sceneSettled,
      animationReady: ready,
      completed,
      phase,
      overlay: !!frame,
      wallpaper: root.hasAttribute('data-zl-prelude-windows-skin'),
      motion: !!backgroundPlayer,
      motionKind: backgroundPlayer?.dataset.motionKind || openingPlayer?.dataset.motionKind || null,
      scene: selectedScene
        ? {
            ...(scene || {}),
            ...(posterFallback ? { state: 'poster' } : {}),
            error: sceneFailure || scene?.error || null
          }
        : null,
      libraryRevision: payload.sharedSettings?.images?._libraryRevision ?? null,
      librarySelectionId: payload.sharedSettings?.images?._librarySelectionId ?? null,
      librarySessionId: payload.sharedSettings?.images?._librarySessionId ?? null,
      imageBytes: root.style.getPropertyValue('--zl-prelude-windows-wallpaper').length,
      startupWaitMs,
      startupWaitReason,
      startupWaitDiagnostics,
      windowRevealed,
      contourWorker: frame?.contentWindow?.ZL_PRELUDE_WINDOWS_CONTOUR_WORKER_STATUS ?? null
    };
  }
  // Keep the proof inside this document. No URL, text, identity or geometry
  // leaves the page. A navigation or a remount invalidates the gesture.
  let dragAnchor = null;
  async function confirmChatPlacement(stage, serial) {
    if (disposed || phase !== 'complete' || !createClosingGate) return false;
    const probe = createClosingGate({ shellReadySelector: payload.app?.shellReadySelector });
    const anchor = probe.chatAnchor();
    if (stage === 'begin') {
      dragAnchor = anchor && { serial, anchor };
      return false;
    }
    if (stage === 'end') {
      const start = dragAnchor;
      dragAnchor = null;
      if (start?.serial !== serial || start.anchor !== anchor) return false;
    } else if (stage !== 'seed') return false;
    if (!anchor) return false;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return !disposed && phase === 'complete' && probe.chatAnchor() === anchor;
  }
  window.__zlPreludeWindowsExtension = {
    confirmChatPlacement,
    dispose,
    setMotionSource,
    openSettings,
    receiveSceneAsset: packet => sceneLoader?.receive(packet) === true,
    status,
    windowShown
  };
  if (document.body) show();
  else {
    observer = new MutationObserver(() => {
      if (document.body) {
        observer.disconnect();
        observer = null;
        show();
      }
    });
    observer.observe(document, { childList: true, subtree: true });
  }
  return { installed: true };
}
