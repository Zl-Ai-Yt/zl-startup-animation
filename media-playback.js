/* Original-byte media players. A parent-owned player survives the opening frame. */
(function (scope) {
  'use strict';
  function createMediaHost(owner, callbacks = {}) {
    const records = new Map(),
      approved = new Set(),
      replacements = new WeakMap();
    let disposed = false,
      preloaded = null;
    function current(node) {
      while (replacements.has(node)) node = replacements.get(node);
      return node;
    }
    function approve(url) {
      if (typeof url !== 'string') return false;
      try {
        const parsed = new owner.URL(url);
        if (parsed.protocol === 'blob:') {
          approved.add(url);
          return true;
        }
        const loopback = parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && parsed.port;
        const native = parsed.protocol === 'app:' && parsed.hostname === 'fs' && parsed.pathname.startsWith('/@fs/');
        if ((loopback || native) && !parsed.username && !parsed.password && !parsed.hash && callbacks.allowURL?.(url)) {
          approved.add(url);
          return true;
        }
      } catch {}
      return false;
    }
    function source(images) {
      if (images.motionUrl) {
        if (!approved.has(images.motionUrl) && !approve(images.motionUrl)) throw new Error('动态素材地址未经授权。');
        return { url: images.motionUrl, owned: false, blob: null };
      }
      const match = /^data:(image\/(?:gif|png|webp)|video\/(?:mp4|webm|quicktime|ogg));base64,([A-Za-z0-9+/=]+)$/.exec(
        images.motion || ''
      );
      if (!match || !match[1].startsWith(images.motionKind === 'video' ? 'video/' : 'image/'))
        throw new Error('动态素材格式无效。');
      const binary = owner.atob(match[2]),
        bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const blob = new owner.Blob([bytes], { type: match[1] });
      return { url: owner.URL.createObjectURL(blob), owned: true, blob };
    }
    function create(images) {
      if (preloaded) {
        const saved = preloaded;
        preloaded = null;
        if (saved.scene === images.scene && records.has(saved.node) && !disposed) return saved.node;
        release(saved.node);
      }
      if (images.scene && !disposed) return createScene(images);
      if (disposed || (!images.motion && !images.motionUrl)) return null;
      if (!['video', 'image'].includes(images.motionKind)) throw new Error('动态素材类型无效。');
      const record = {
        ...source(images),
        started: false,
        handedOff: false,
        kind: images.motionKind,
        identity: images.motionUrl || images.motion,
        fit: images.backgroundFit === 'contain' ? 'contain' : 'cover'
      };
      const node = owner.document.createElement(record.kind === 'video' ? 'video' : 'img');
      node.className = 'motion-art';
      node.dataset.motionKind = record.kind;
      if (record.kind === 'video') {
        node.muted = true;
        node.defaultMuted = true;
        node.loop = true;
        node.playsInline = true;
        node.preload = 'auto';
        node.disablePictureInPicture = true;
        node.disableRemotePlayback = true;
        node.setAttribute('muted', '');
        node.setAttribute('playsinline', '');
        node.poster = images.artwork;
      } else {
        node.alt = '';
        node.decoding = 'async';
      }
      records.set(node, record);
      node.addEventListener(record.kind === 'video' ? 'loadeddata' : 'load', () => confirmFrame(node, record));
      node.addEventListener('error', () => {
        hideFrame(node, record);
        callbacks.onError?.(node);
      });
      return node;
    }
    function createScene(images) {
      // Scenes are drawn by the original engine; this canvas only shows its frames.
      const dependencies = callbacks.scene || {},
        factory =
          images.scene.manifest.rendererProfile === 'wallpaper-engine-native-v1'
            ? dependencies.createNativePlayer || owner.ZLPreludeWindowsNativeScene?.createNativeScenePlayer
            : null;
      const node = owner.document.createElement('canvas');
      node.className = 'motion-art';
      node.dataset.motionKind = 'scene';
      const record = {
        node,
        started: false,
        handedOff: false,
        kind: 'scene',
        identity: images.scene.identity || 'scene:' + images._librarySelectionId,
        fit: images.backgroundFit === 'contain' ? 'contain' : 'cover',
        player: null
      };
      records.set(node, record);
      try {
        if (typeof factory !== 'function') throw new Error('互动场景播放器未加载。');
        record.player = factory({
          nativeFrame: dependencies.nativeFrame || images.scene.nativeFrame,
          nativePointer: dependencies.nativePointer,
          nativeEndpoint: images.scene.nativeEndpoint,
          ownerDocument: owner.document,
          canvas: node,
          manifest: images.scene.manifest,
          properties: images.scene.properties || null,
          options: {
            ...images.scenePlayback,
            fit: record.fit,
            opening: true,
            windowCover: dependencies.windowCover === true
          },
          generation: images._libraryRevision || 0,
          createInput: dependencies.createInput,
          timing: dependencies.timing,
          onCanvas(next, previous) {
            hideFrame(next, record);
            replacements.set(previous, next);
            records.delete(previous);
            records.set(next, record);
            record.node = next;
            callbacks.onReplace?.(next, previous, record);
            previous.dispatchEvent(new owner.CustomEvent('mediareplace', { detail: { node: next } }));
          },
          onReady() {
            if (!disposed && records.has(record.node)) {
              record.error = null;
              confirmFrame(record.node, record);
              callbacks.onReady?.(record.node, record);
            }
          },
          onError(error) {
            record.error = error;
            hideFrame(record.node, record);
            callbacks.onError?.(record.node, error);
            record.node.dispatchEvent(new owner.Event('error'));
          },
          onMirror(shown) {
            if (!shown) record.mirror = null;
            if (!disposed && records.has(record.node)) callbacks.onMirror?.(record.node, shown);
          }
        });
        record.player.resize({ fit: record.fit });
      } catch (error) {
        records.delete(node);
        callbacks.onError?.(node, error);
        throw error;
      }
      return node;
    }
    function start(node) {
      node = current(node);
      const record = records.get(node);
      if (!record || record.started) return;
      if (record.kind === 'scene') {
        record.started = true;
        record.preparing = record.player
          .prepare()
          .then(() => {
            if (disposed || !records.has(record.node)) return;
            if (record.handedOff) {
              record.player.start();
              record.player.resume('opening');
            }
          })
          .catch(() => {});
        return;
      }
      record.started = true;
      node.src = record.url;
    }
    // A replacement, error or new source invalidates any earlier presentation promise.
    // Keep the selected wallpaper behind the player until its own first frame is out.
    function hideFrame(node, record) {
      record.presentation = null;
      node.removeAttribute('data-background-ready');
    }
    function confirmFrame(node, record) {
      const presentation = (record.presentation = presented(node));
      presentation.then(() => {
        if (!disposed && records.get(node) === record && record.presentation === presentation && isReady(node))
          node.setAttribute('data-background-ready', '');
      });
    }
    function mount(node) {
      node = current(node);
      const record = records.get(node);
      if (record) callbacks.onMount?.(node, record);
    }
    function present(node, visible, scale = 1) {
      node = current(node);
      const record = records.get(node);
      if (record && !record.handedOff) {
        record.player?.present({ visible: !!visible });
        callbacks.onPresent?.(node, !!visible, scale);
      }
    }
    function isReady(node) {
      node = current(node);
      const record = records.get(node);
      return record?.kind === 'scene'
        ? record.player.getStatus().ready
        : node?.tagName === 'VIDEO'
          ? node.readyState >= 2
          : !!node?.naturalWidth;
    }
    function play(node, reason = 'user') {
      node = current(node);
      const record = records.get(node);
      if (!record) return Promise.resolve();
      start(node);
      if (record.player) {
        record.player.start();
        record.player.resume(reason);
        record.player.resume('opening');
        return Promise.resolve();
      }
      return record.kind === 'video' ? node.play() : Promise.resolve();
    }
    function pause(node, reason = 'user') {
      node = current(node);
      const record = records.get(node);
      if (record?.player) record.player.pause(reason);
      else if (record?.kind === 'video') node.pause();
    }
    function status(node) {
      node = current(node);
      const record = records.get(node);
      return record?.player?.getStatus() || null;
    }
    function reset(node) {
      node = current(node);
      const record = records.get(node);
      if (!record || record.handedOff) return;
      if (record.player) {
        record.player.pause('opening');
        record.player.rewindOpeningSound?.();
        return;
      }
      if (record.kind === 'video') {
        node.pause();
        try {
          node.currentTime = 0;
        } catch {}
      } else if (record.started) {
        hideFrame(node, record);
        node.removeAttribute('src');
        record.started = false;
        if (record.blob) {
          const previous = record.url;
          record.url = owner.URL.createObjectURL(record.blob);
          owner.URL.revokeObjectURL(previous);
        }
      }
    }
    function release(node) {
      node = current(node);
      const record = records.get(node);
      if (!record) return;
      if (preloaded?.node === node) preloaded = null;
      unmirror(node);
      if (record.player) record.player.dispose();
      else if (record.kind === 'video') {
        node.pause();
        node.removeAttribute('src');
        node.load();
      } else node.removeAttribute('src');
      callbacks.onRelease?.(node);
      node.remove();
      if (record.owned) owner.URL.revokeObjectURL(record.url);
      records.delete(node);
    }
    // Resolves once `node`, which has just been made visible, is showing its own frames
    // on screen, so whatever covered it can be removed without a blank moment: a scene
    // after it has presented a few frames, a playing video after its next presented
    // frame, anything else after two refreshes. Never rejects.
    function presented(node) {
      node = current(node);
      const record = records.get(node);
      const refreshes = count =>
        new Promise(resolve => {
          const step = () => (count-- > 0 ? owner.requestAnimationFrame(step) : resolve());
          step();
        });
      if (!record) return Promise.resolve();
      if (record.kind === 'scene' && typeof record.player?.prime === 'function')
        return Promise.resolve(record.player.prime(3)).then(
          () => refreshes(1),
          () => refreshes(2)
        );
      if (record.kind === 'video' && !node.paused && typeof node.requestVideoFrameCallback === 'function')
        return new Promise(resolve => {
          const timer = owner.setTimeout(resolve, 500);
          node.requestVideoFrameCallback(() => {
            owner.clearTimeout(timer);
            resolve();
          });
        }).then(() => refreshes(1));
      return refreshes(2);
    }
    // Copies the opening's live picture into `target`, a canvas behind the interface,
    // until unmirror(): scenes in the frame that drew them, videos on every new frame.
    // The first frame is copied at once; the following ones from `from` on (Unix ms,
    // every frame when omitted), so the copy can be set up early and cost nothing until
    // it is needed.
    function mirror(node, target, from) {
      node = current(node);
      const record = records.get(node);
      if (!record || record.handedOff || record.mirror) return false;
      const start = Number.isFinite(from) ? from : 0;
      if (record.kind === 'scene') {
        if (typeof record.player?.mirror !== 'function' || !record.player.mirror(target, start)) return false;
        record.mirror = { target };
        return true;
      }
      if (record.kind !== 'video' || node.readyState < 2) return false;
      const context = target.getContext('2d', { alpha: false });
      if (!context) return false;
      const state = { target, handle: 0, shown: false, stopped: false, from: start };
      const frameCallback = typeof node.requestVideoFrameCallback === 'function';
      const copy = () => {
        if (state.stopped) return;
        if (!state.shown || owner.performance.timeOrigin + owner.performance.now() >= state.from) {
          try {
            if (target.width !== node.videoWidth || target.height !== node.videoHeight) {
              target.width = node.videoWidth;
              target.height = node.videoHeight;
            }
            context.drawImage(node, 0, 0, target.width, target.height);
          } catch {
            unmirror(node);
            callbacks.onMirror?.(node, false);
            return;
          }
          if (!state.shown) {
            state.shown = true;
            callbacks.onMirror?.(node, true);
          }
        }
        state.handle = frameCallback ? node.requestVideoFrameCallback(copy) : owner.requestAnimationFrame(copy);
      };
      state.cancel = () =>
        frameCallback ? node.cancelVideoFrameCallback?.(state.handle) : owner.cancelAnimationFrame(state.handle);
      record.mirror = state;
      copy();
      return true;
    }
    // Copy every frame from now on, whatever start was planned.
    function mirrorLive(node) {
      node = current(node);
      const record = records.get(node);
      if (!record?.mirror) return;
      if (record.kind === 'scene') record.player?.mirrorLive?.();
      else record.mirror.from = 0;
    }
    function unmirror(node) {
      node = current(node);
      const record = records.get(node);
      const state = record?.mirror;
      if (!state) return;
      record.mirror = null;
      if (record.kind === 'scene') record.player?.unmirror?.();
      else {
        state.stopped = true;
        state.cancel?.();
      }
    }
    function audible(node, cue = true) {
      node = current(node);
      const record = records.get(node);
      if (record?.kind === 'scene') record.player?.audible?.(cue);
    }
    function handoff(node) {
      node = current(node);
      const record = records.get(node);
      if (!record || record.handedOff) return;
      start(node);
      node = current(node);
      record.handedOff = true;
      callbacks.onHandoff?.(node, record.kind, record.identity);
      if (record.player && records.has(node)) {
        record.player.handoff(node.parentElement);
        record.player.start();
        record.player.resume('opening');
        record.player.resume('user');
      }
    }
    function replaceSource(node, url, kind) {
      const record = records.get(node);
      if (!record || record.kind !== kind || !approve(url)) return false;
      const previous = record.url,
        owned = record.owned,
        wasPlaying = kind === 'video' && !node.paused;
      const time = kind === 'video' ? node.currentTime : 0;
      hideFrame(node, record);
      record.url = url;
      record.owned = false;
      record.blob = null;
      record.started = false;
      if (kind === 'video') node.pause();
      start(node);
      if (owned) owner.URL.revokeObjectURL(previous);
      if (kind === 'video')
        node.addEventListener(
          'loadedmetadata',
          () => {
            try {
              if (time > 0)
                node.currentTime = Number.isFinite(node.duration) && node.duration > 0 ? time % node.duration : time;
            } catch {}
            if (wasPlaying && !owner.document.hidden) node.play().catch(() => {});
          },
          { once: true }
        );
      callbacks.onSourceChanged?.(node);
      return true;
    }
    function releaseUnclaimed() {
      for (const [node, record] of records) if (!record.handedOff) release(node);
    }
    function dispose() {
      disposed = true;
      for (const node of records.keys()) release(node);
      approved.clear();
    }
    return {
      create,
      // Before the opening iframe has loaded, start one real first-frame decode
      // at the parent window's actual size. create() adopts that exact player.
      preloadScene(images) {
        if (preloaded || disposed || !images?.scene || !callbacks.scene?.nativeFrame) return;
        const node = createScene(images);
        preloaded = { node, scene: images.scene };
        start(node);
      },
      allowsMotion(images, reduced) {
        return images.scene
          ? images.scenePlayback?.mode !== 'poster' &&
              (images.wallpaperStrength ?? 42) > 0 &&
              (!reduced || images.scenePlayback?.mode === 'interactive')
          : !reduced;
      },
      start,
      mount,
      present,
      reset,
      release,
      presented,
      mirror,
      mirrorLive,
      unmirror,
      audible,
      handoff,
      releaseUnclaimed,
      dispose,
      replaceSource,
      isReady,
      play,
      pause,
      status,
      current,
      portaled: !!callbacks.onMount
    };
  }
  if (typeof module !== 'undefined') {
    module.exports = { createMediaHost };
    return;
  }
  scope.createMediaHost = createMediaHost;
})(typeof window === 'undefined' ? {} : window);
