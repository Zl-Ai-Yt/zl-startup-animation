// 背景动态素材：开场里挂上的视频或原版场景播放器（载入、播放、暂停、跳转、结束）
function createMotion(services) {
  const { reduced, root, art, style } = services.setup;
  // The opening owns the coloured poster. The live player is mounted once behind
  // that opaque scene, in the same place it will occupy after the shutter closes.
  const mediaHost =
    window.ZL_PRELUDE_WINDOWS_MEDIA_HOST ||
    window.createMediaHost(window, {
      allowURL: url => url === window.ZL_PRELUDE_WINDOWS_SETTINGS?.images?.motionUrl,
      onMount(node, record) {
        const layer = document.createElement('div');
        layer.className = 'preview-backdrop';
        layer.setAttribute('aria-hidden', 'true');
        const poster = document.createElement('img');
        poster.alt = '';
        poster.src = art.src;
        layer.style.setProperty('--backdrop-fit', record.fit);
        layer.append(poster, node);
        root.prepend(layer);
        root.classList.add('has-backdrop');
      },
      onRelease(node) {
        node.closest('.preview-backdrop')?.remove();
        root.classList.remove('has-backdrop');
      }
    });
  const motionStart = 3.35;
  const collapseStart = 5.92;
  // Native frames pass through the app file protocol. Start this pipeline just before
  // the opening reveals it to limit full-size reads behind an opaque surface.
  // Other media start at motionStart.
  const nativeSceneLead = 0.6;
  let motionPlayAt = motionStart;
  let mediaNode = null,
    mediaHandedOff = false,
    mediaFailed = false,
    mediaPlaying = false;

  function mediaError() {
    mediaFailed = true;
    mediaPlaying = false;
    root.dataset.motionState = 'fallback';
    root.dataset.motionError = '当前环境无法播放此素材，已显示首帧。';
  }
  function watchMotion(node) {
    mediaNode = node;
    node.addEventListener('error', mediaError);
    node.addEventListener('mediareplace', replaceMotion);
  }
  function unwatchMotion() {
    mediaNode?.removeEventListener('error', mediaError);
    mediaNode?.removeEventListener('mediareplace', replaceMotion);
  }
  function replaceMotion(event) {
    unwatchMotion();
    watchMotion(event.detail.node);
  }
  window.ZL_PRELUDE_WINDOWS_MOTION_SOURCE_CHANGED = () => {
    mediaFailed = false;
    mediaPlaying = false;
    delete root.dataset.motionError;
  };
  function setupMotion(images) {
    if (services.setup.workerDisposed) return;
    unwatchMotion();
    if (mediaNode && !mediaHandedOff) mediaHost.release(mediaNode);
    mediaNode = null;
    mediaFailed = mediaPlaying = mediaHandedOff = false;
    const allowed = mediaHost.allowsMotion(images, reduced);
    root.dataset.motionKind = images.scene ? 'scene' : images.motionKind || 'none';
    root.dataset.motionState = 'none';
    delete root.dataset.motionError;
    if (!allowed || (!images.scene && !images.motion && !images.motionUrl)) return;
    const manifest = images.scene?.manifest;
    motionPlayAt =
      manifest?.rendererProfile === 'wallpaper-engine-native-v1'
        ? collapseStart - nativeSceneLead * services.setup.timeScale
        : motionStart;
    try {
      watchMotion(mediaHost.create({ ...images, artwork: art.src }));
      root.dataset.motionState = 'loading';
      mediaHost.mount(mediaNode);
      mediaHost.start(mediaNode);
    } catch (error) {
      // The selected poster and contours are independent of optional motion.
      // Keep both if the player cannot even be created.
      unwatchMotion();
      if (mediaNode) mediaHost.release(mediaNode);
      mediaNode = null;
      mediaError();
      console.warn('ZL-Prelude-Windows motion:', error.message);
    }
  }
  function pauseMotion() {
    if (!mediaNode || mediaHandedOff) return;
    mediaPlaying = false;
    mediaHost.pause(mediaNode, 'opening');
    // Animated images have no pause control. The preview already has their
    // decoded still underneath, including when scrubbing the shutter.
    if (!window.ZL_PRELUDE_WINDOWS_MEDIA_HOST && mediaNode.tagName === 'IMG') style(mediaNode, 'visibility', 'hidden');
  }
  function playMotion() {
    if (!mediaNode || mediaHandedOff || mediaFailed || mediaPlaying) return;
    const node = mediaNode;
    if (!window.ZL_PRELUDE_WINDOWS_MEDIA_HOST && node.tagName === 'IMG') style(node, 'visibility', 'visible');
    mediaPlaying = true;
    mediaHost.play(node, 'opening').catch(error => {
      if (mediaNode !== node || mediaHandedOff) return;
      mediaPlaying = false;
      if (error.name === 'NotSupportedError') mediaError();
    });
  }
  function resetMotion() {
    if (!mediaNode || mediaHandedOff) return;
    mediaHost.audible(mediaNode, false);
    mediaPlaying = false;
    mediaHost.reset(mediaNode);
    mediaHost.start(mediaNode);
  }
  function seekMotion(s) {
    if (!mediaNode || mediaHandedOff || mediaFailed) return;
    mediaHost.audible(mediaNode, false);
    if (s < motionPlayAt) {
      resetMotion();
      return;
    }
    const node = mediaNode;
    if (node.tagName !== 'VIDEO') return;
    const seek = () => {
      if (mediaNode !== node || mediaHandedOff || !Number.isFinite(node.duration) || node.duration <= 0) return;
      node.currentTime = (s - motionStart) % node.duration;
    };
    if (node.readyState >= 1) seek();
    else node.addEventListener('loadedmetadata', seek, { once: true });
  }
  function finishMotion() {
    if (!mediaNode || mediaHandedOff || mediaFailed) return;
    if (window.ZL_PRELUDE_WINDOWS_MEDIA_HOST) {
      unwatchMotion();
      mediaHandedOff = true;
      mediaHost.handoff(mediaNode);
    } else {
      mediaHost.audible(mediaNode);
      if (!document.hidden) playMotion();
    }
    root.dataset.motionState = 'background';
  }
  if (!window.ZL_PRELUDE_WINDOWS_MEDIA_HOST)
    window.addEventListener('pagehide', () => mediaHost.dispose(), { once: true });

  return {
    mediaHost,
    collapseStart,
    get motionPlayAt() {
      return motionPlayAt;
    },
    get mediaNode() {
      return mediaNode;
    },
    set mediaNode(value) {
      mediaNode = value;
    },
    get mediaHandedOff() {
      return mediaHandedOff;
    },
    setupMotion,
    pauseMotion,
    playMotion,
    resetMotion,
    seekMotion,
    finishMotion,
    motionStart
  };
}
