// 启动与设置：就绪与失败处理、启动里程碑、图片设置面板、首次启动流程
function createStartup(services) {
  const {
    $,
    duration,
    standardIntro,
    scheduleLeadMs,
    introScale,
    query,
    settingsRequested,
    reduced,
    artworkSource,
    root,
    art,
    scene,
    send
  } = services.setup;
  const { mediaHost, setupMotion, finishMotion } = services.motion;
  const { fitBackground } = services.layout;
  const { motionContext, queueWorker, loadContours, resetTrace, trace } = services.contours;
  const { createPhaseAnimations, stageCompositorLayers, render } = services.drawing;
  const { stop, hideIntro, showIntro, finish, play } = services.transport;
  // The Windows renderer opens the settings panel through this (Ctrl+Alt+B).
  window.launcherUI = { openSettings };
  // Startup milestones on this frame's clock, read by the diagnostics (no other effect).
  const milestone = name => {
    try {
      performance.mark('ZL-Prelude-Windows:' + name);
    } catch {}
  };
  milestone('script');
  function ready() {
    milestone('ready');
    if (services.setup.loaded) return;
    services.setup.loaded = true;
    if (services.setup.completed) {
      finishMotion();
      return;
    }
    send('ready');
    if (window.ZL_PRELUDE_WINDOWS_APPLY_ONLY) {
      finish(true);
      return;
    }
    if (settingsRequested || settings.open || services.setup.settingsPending) {
      services.setup.settingsPending = false;
      hideIntro();
      render(services.setup.elapsed);
      openSettings();
      return;
    }
    if (!services.setup.initialAutoPlay) {
      hideIntro();
      render(services.setup.elapsed);
      return;
    }
    // When the launcher reports the moment the window is actually revealed, the
    // half-second intro starts there, so it is never spent behind a hidden window.
    const revealed = window.ZL_PRELUDE_WINDOWS_INTRO_RESTARTED;
    if (Number.isFinite(revealed)) {
      services.setup.introStarted = revealed;
      // The native cover showed this mark until the reveal, so the user has seen it for
      // seconds already: start the lines as soon as they can be scheduled safely, never
      // later than the standard beat.
      if (window.ZL_PRELUDE_WINDOWS_COVER_MARK === true && services.setup.introActive) {
        const lead = (performance.now() + scheduleLeadMs - revealed) * services.setup.timeScale;
        services.setup.introDuration = Math.max(0, Math.min(standardIntro, lead));
        root.dataset.introDuration = String(services.setup.introDuration / 1000);
        root.dataset.totalDuration = String((duration + services.setup.introDuration) / 1000);
      }
    }
    showIntro(services.setup.introStarted ?? performance.now());
    if (!services.setup.introActive) render(0);
    play();
  }
  function failed(error) {
    services.setup.initialAutoPlay = false;
    hideIntro();
    stop();
    root.dataset.stage = 'failed';
    $('#asset-error').textContent = '素材加载失败：' + (error?.message || '请在素材库中检查当前选择，保存后重新预览。');
    $('#asset-error').hidden = false;
    send('assetError');
  }
  const settings = $('#settings-dialog'),
    status = $('#settings-status');
  const textFields = [{ key: 'artworkSubtitle', target: '#subtitle', fallback: '欢迎你的到来', limit: 60 }];
  const textValue = (images, field) =>
    typeof images[field.key] === 'string' ? images[field.key].slice(0, field.limit) : field.fallback;
  function openSettings() {
    if (!services.setup.loaded) {
      services.setup.settingsPending = true;
      return;
    }
    if (services.setup.mode === 'launch' || settings.open) return;
    services.setup.initialAutoPlay = false;
    services.setup.hiddenPause = false;
    hideIntro();
    stop();
    if (services.setup.loaded) render(services.setup.elapsed);
    status.textContent = '保存后，预览会自动刷新。原有素材仍保存在本机。';
    settings.returnValue = '';
    settings.showModal();
    send('settings-open');
  }
  // Resolves once the artwork's natural size is known (its header has been read), or
  // rejects when the image fails first. The decoded picture may still be on its way.
  function artworkSized(decoded) {
    if (services.layout.artworkSize) {
      milestone('art-sized');
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      decoded.then(
        () => {
          settled = true;
          resolve();
        },
        error => {
          settled = true;
          reject(error);
        }
      );
      const check = () => {
        if (settled) return;
        if (art.naturalWidth > 0 && art.naturalHeight > 0) {
          settled = true;
          milestone('art-sized');
          resolve();
        } else setTimeout(check, 8);
      };
      check();
    });
  }
  async function applyImages(images) {
    services.setup.timeScale = introScale(images.introSpeed);
    services.layout.artworkSize = null;
    if (images._libraryManaged && images._libraryBlank) {
      const blank = document.createElement('canvas');
      blank.width = blank.height = 1;
      const fill = blank.getContext('2d');
      fill.fillStyle = '#000';
      fill.fillRect(0, 0, 1, 1);
      art.src = blank.toDataURL('image/png');
      await art.decode();
      setupMotion({});
      await loadContours([]);
      if (services.setup.workerDisposed) return;
      scene.style.background = '#000';
      services.layout.backgroundFit = 'cover';
      fitBackground();
      resetTrace();
      if (services.setup.workerPrepared) await queueWorker('render', { progress: 1, drift: 0 });
      else motionContext().clearRect(0, 0, services.setup.motionCanvas.width, services.setup.motionCanvas.height);
      for (const field of textFields) $(field.target).textContent = '';
      send('background', { image: '', clear: true, strength: 0 });
      return;
    }
    if (images._libraryManaged && !images.artwork && !images.artworkUrl) throw new Error('选定素材未准备好。');
    art.src = artworkSource(images);
    const hint = images.artworkSize;
    if (
      window.ZL_PRELUDE_WINDOWS_EXTERNAL &&
      images._libraryManaged &&
      images.artworkUrl &&
      [hint?.width, hint?.height].every(n => Number.isInteger(n) && n >= 1 && n <= 16384)
    )
      services.layout.artworkSize = hint;
    // Layout needs only the artwork size. Decode the full poster during the drawing,
    // before the colour reveal at 3.1 s. Scene preparation needs only the poster URL.
    let artPrepared = false;
    const decoded = art.decode().then(() => {
      milestone('art-decoded');
      if (
        !services.setup.workerDisposed &&
        artPrepared &&
        services.layout.artworkSize &&
        (art.naturalWidth !== services.layout.artworkSize.width ||
          art.naturalHeight !== services.layout.artworkSize.height)
      )
        fitBackground();
    });
    decoded.catch(() => {
      // A poster that fails after the lines started: keep playing without it.
      if ((!artPrepared && !services.layout.artworkSize) || services.setup.workerDisposed) return;
      art.style.visibility = 'hidden';
      root.dataset.artworkError = 'decode';
    });
    setupMotion(images);
    const preparation = await Promise.allSettled([
      artworkSized(decoded),
      (async () => {
        if (images.contours) await loadContours(images.contours, images.contourWeights);
        else throw new Error('选定素材没有已准备的线稿。');
        milestone('contours-loaded');
      })()
    ]);
    const failure = preparation.find(result => result.status === 'rejected');
    if (services.setup.workerDisposed) return;
    if (failure) throw failure.reason;
    artPrepared = true;
    createPhaseAnimations();
    // Sizing the line layers may already repaint them; paint once otherwise.
    services.layout.backgroundFit = images.backgroundFit === 'contain' ? 'contain' : 'cover';
    fitBackground();
    if (services.contours.drawnPaths !== services.contours.paths) resetTrace();
    if (!services.contours.paths.length) throw new Error('图片轮廓数据缺失');
    // Prepare the real opening frame while the opaque logo is still covering
    // the scene. The host's existing startup gate now includes the first moving
    // canvas draw instead of discovering that work after playback has begun.
    if (services.setup.introActive && !window.ZL_PRELUDE_WINDOWS_APPLY_ONLY && !settingsRequested)
      trace(reduced ? 1 : 0, 0);
    // The first real worker draw belongs to asset readiness too. The host may
    // shorten its quiet gate only after this promise has actually completed.
    await window.ZL_PRELUDE_WINDOWS_RENDER_SETTLED;
    milestone('first-draw');
    // Once the poster is decoded (its layer is among them), so its raster never waits on it.
    decoded.then(stageCompositorLayers, () => {});
    for (const field of textFields) $(field.target).textContent = textValue(images, field);
    send('background', {
      image: art.src,
      strength: images.wallpaperStrength ?? 42,
      fit: services.layout.backgroundFit,
      motion: images.scene?.identity || images.motionUrl || images.motion || null
    });
  }
  $('#image-settings').addEventListener('click', openSettings);
  if (window.ZL_PRELUDE_WINDOWS_EXTERNAL) {
    $('#restore-appearance').hidden = false;
    $('#restore-appearance').addEventListener('click', () => send('restore'));
  }
  const libraryButton = $('#open-library');
  if (location.protocol === 'http:' && location.hostname === '127.0.0.1' && query.get('token')) {
    libraryButton.hidden = false;
    libraryButton.addEventListener('click', () => {
      const url = new URL(location.href);
      url.pathname = '/library';
      url.search = '';
      url.searchParams.set('token', query.get('token'));
      window.open(url.href, '_blank', 'noopener');
    });
  }
  $('.settings-close').addEventListener('click', () => settings.close());
  settings.addEventListener('close', () => {
    send('settings-close');
    if (services.setup.loaded) finish(true);
  });
  window.imageSettings
    .load()
    .then(async images => {
      try {
        await applyImages(images);
      } catch (error) {
        if (services.setup.workerDisposed) return;
        // A missing/damaged selection stays black; no old image can become a fallback.
        if (services.motion.mediaNode) mediaHost.release(services.motion.mediaNode);
        services.motion.mediaNode = null;
        art.removeAttribute('src');
        art.style.visibility = 'hidden';
        await loadContours([]);
        resetTrace();
        if (services.setup.workerPrepared) await queueWorker('render', { progress: 1, drift: 0 });
        else motionContext().clearRect(0, 0, services.setup.motionCanvas.width, services.setup.motionCanvas.height);
        scene.style.background = '#000';
        window.ZL_PRELUDE_WINDOWS_ASSETS_PREPARED?.();
        if ((await window.ZL_PRELUDE_WINDOWS_STARTUP_READY) === false) return;
        send('background', { image: '', strength: 0, clear: true });
        throw error;
      }
      if (services.setup.workerDisposed) return;
      milestone('assets-prepared');
      window.ZL_PRELUDE_WINDOWS_ASSETS_PREPARED?.();
      if ((await window.ZL_PRELUDE_WINDOWS_STARTUP_READY) === false) return;
      ready();
    })
    .catch(failed);
  return { settings, openSettings };
}
