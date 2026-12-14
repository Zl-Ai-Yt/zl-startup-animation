// The original engine draws the scene. This canvas only presents lossless captured frames.
(function (scope) {
  function createNativeScenePlayer({
    ownerDocument,
    canvas,
    manifest,
    nativeFrame,
    nativePointer,
    nativeEndpoint,
    options = {},
    timing,
    createInput,
    inputBoundary,
    onReady = () => {},
    onError = () => {}
  }) {
    const view = ownerDocument.defaultView;
    canvas ||= ownerDocument.createElement('canvas');
    const context = canvas.getContext('2d', { alpha: false });
    const clientId = nativeFrame ? null : view.crypto.randomUUID(),
      pauses = new Set();
    let httpBitmap = !nativeFrame;
    let localFastPath = !!nativeFrame && view.location.protocol === 'app:',
      sequence = 0;
    let disposed = false,
      ready = false,
      started = false,
      preparing = null,
      pending = null,
      timer = 0,
      visible = true,
      frameCount = 0,
      skippedFrames = 0,
      fail = null;
    // dpr follows the window's real device-pixel ratio from the start (read() refreshes it);
    // starting at 1 sized "auto" renders and transfers for a 100 % display until a resize.
    let cssWidth = 0,
      cssHeight = 0,
      dpr = view.devicePixelRatio || 1,
      lastTime = 0,
      interval = 0,
      mirrorTarget = null;
    const intervals = [];
    // Diagnostics: recent time spent per frame in each step (request, decode, draw).
    const stages = { request: [], decode: [], draw: [] };
    function stage(name, ms) {
      const list = stages[name];
      list.push(ms);
      if (list.length > 60) list.shift();
    }
    const median = list => (list.length ? [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] : null);
    const config = { quality: '1080p', fps: 30, fit: 'cover', ...options };
    const hasSound = config.sceneSound && manifest.stats?.soundCount !== 0;
    const clock = timing || view.ZLPreludeWindowsSceneTiming;
    let interactiveUntil = -Infinity,
      released = false,
      closing,
      inputEnabled = false,
      audioTimer = 0,
      audioTarget = false,
      audioOn = false,
      generation = 0,
      frameController = new AbortController(),
      hideTimer = 0,
      drawing = false,
      refreshTimer = false,
      deadline = 0,
      retryAt = 0,
      retries = 0,
      confirmRecovery = false;
    // A muted 4K native scene is expensive to reload; retain it on a short hide, but
    // do not keep capturing at full speed behind another app if Chromium stays visible.
    const muted4k = !!nativeFrame && config.quality === '4k' && !hasSound;
    const ordinaryHideMs = 1000,
      muted4kHideMs = 3000,
      repeatedHideMs = 5000,
      switchWindowMs = 10000;
    const blurGraceMs = 250,
      backgroundPeriod = 1000 / 12;
    let hiddenSince = null,
      recentReturnUntil = -Infinity;
    let windowBlurred = false,
      backgroundThrottled = false,
      blurTimer = 0,
      blurDraining = null;
    const current = ticket => ticket === generation && !disposed && !released;
    const separatePointer =
      manifest.pointerInteractions === true &&
      config.sceneScripts !== false &&
      (nativeFrame ? typeof nativePointer === 'function' : !!nativeEndpoint);
    let pointerReady = false,
      pointerSequence = 0,
      pointerPost = null,
      pointerRetry = 0;
    const pointerQueue = [];
    function queuePointer(value) {
      if (!separatePointer || disposed || released) return;
      const last = pointerQueue.at(-1);
      // Keep clicks in order. Consecutive motion samples only need the latest position.
      if (
        last &&
        last !== pointerPost &&
        !last.value.click &&
        !value.click &&
        !!last.value.cancel === !!value.cancel &&
        !!last.value.down === !!value.down &&
        last.value.active === value.active
      )
        pointerQueue.pop();
      pointerQueue.push({ value, sequence: ++pointerSequence, attempts: 0 });
      flushPointer();
    }
    function flushPointer() {
      if (!pointerReady || pointerPost || pointerRetry || disposed || released) return;
      while (pointerQueue.length && nativeFrame) nativePointer(pointerQueue.shift().value);
      const entry = pointerQueue[0];
      if (!entry) return;
      pointerPost = entry;
      entry.controller = new AbortController();
      const timeout = view.setTimeout(() => entry.controller.abort(), 2500);
      const token = new view.URLSearchParams(view.location.search).get('token');
      view
        .fetch('/api/library/native-pointer', {
          method: 'POST',
          cache: 'no-store',
          signal: entry.controller.signal,
          headers: { 'Content-Type': 'application/json', 'X-Settings-Token': token },
          body: JSON.stringify({
            item: nativeEndpoint.item,
            revision: nativeEndpoint.revision,
            clientId,
            sequence: entry.sequence,
            pointer: entry.value
          })
        })
        .then(response => {
          if (!response.ok) throw Error('预览指针发送失败。');
          if (pointerPost === entry) pointerQueue.shift();
        })
        .catch(() => {
          if (pointerPost !== entry) return;
          if (++entry.attempts >= 3) pointerQueue.shift();
          else
            pointerRetry = view.setTimeout(() => {
              pointerRetry = 0;
              flushPointer();
            }, 100 * entry.attempts);
        })
        .finally(() => {
          view.clearTimeout(timeout);
          if (pointerPost !== entry) return;
          pointerPost = null;
          flushPointer();
        });
    }
    function resetPointer() {
      pointerReady = false;
      pointerPost?.controller.abort();
      pointerPost = null;
      view.clearTimeout(pointerRetry);
      pointerRetry = 0;
      pointerQueue.length = 0;
      interactiveUntil = -Infinity;
      // The warm window may still have the previous active position when it resumes.
      if (separatePointer && pointerSequence && !disposed)
        pointerQueue.push({ value: { cancel: true }, sequence: ++pointerSequence, attempts: 0 });
    }
    const input = separatePointer
      ? (createInput || view.ZLPreludeWindowsSceneInput?.createSceneInput)?.({
          ownerDocument,
          getCanvas: () => canvas,
          inputBoundary,
          manifest,
          immediateClicks: true,
          lowLatency: true,
          options: { ...config, pointerPress: manifest.pointerPress === true },
          onPointer(value) {
            if (disposed || released) return;
            const point = { ...value, u: value.u ?? 0.5, v: value.v ?? 0.5 };
            queuePointer(point);
            if (point.active || point.click) interactiveUntil = view.performance.now() + 96;
          }
        })
      : null;
    input?.setFit(config.fit);
    function size() {
      const result = clock.sceneOutputSize({
        quality: config.quality,
        ratio: manifest.canvas.width / manifest.canvas.height,
        fit: config.fit,
        viewWidth: cssWidth || view.innerWidth,
        viewHeight: cssHeight || view.innerHeight,
        dpr
      });
      return { width: Math.max(16, result.width), height: Math.max(16, result.height) };
    }
    // The engine renders at size() (the chosen quality); frames come over at the size
    // this window shows them (scene-timing.js sceneTransferSize), area-averaged by the
    // capture program. A window as large as the render gets the render unchanged.
    function transfer(render) {
      if (typeof clock.sceneTransferSize !== 'function') return render;
      const full = clock.sceneTransferSize({
        render,
        fit: config.fit,
        viewWidth: cssWidth || view.innerWidth,
        viewHeight: cssHeight || view.innerHeight,
        dpr
      });
      // The desktop player is already mounted at its final size under the opening.
      // Keep the same slots across handoff. Mirrors and exports still need full frames.
      return (inputEnabled || config.windowCover === true) &&
        localFastPath &&
        !mirrorTarget &&
        config.fit === 'cover' &&
        clock.visibleTransfer
        ? clock.visibleTransfer(full, cssWidth || view.innerWidth, cssHeight || view.innerHeight)
        : full;
    }
    async function request({ width = 0, height = 0, stop = false, enabled, output }) {
      const signal = stop || typeof enabled === 'boolean' ? undefined : frameController.signal;
      if (nativeFrame) return nativeFrame({ width, height, stop, local: localFastPath, enabled, output, signal });
      if (!nativeEndpoint) throw Error('原版播放连接不可用。');
      const token = new view.URLSearchParams(view.location.search).get('token');
      const response = await view.fetch('/api/library/native-frame', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-Settings-Token': token },
        keepalive: stop,
        signal,
        body: JSON.stringify({
          item: nativeEndpoint.item,
          revision: nativeEndpoint.revision,
          clientId,
          width,
          height,
          outWidth: output?.width,
          outHeight: output?.height,
          stop,
          bitmap: httpBitmap,
          enabled
        })
      });
      if (!response.ok) {
        const e = await response.json().catch(() => ({}));
        throw Error(e.error || '原版画面读取失败。');
      }
      return stop || typeof enabled === 'boolean' ? null : response.blob();
    }
    function setAudio(enabled) {
      if (!hasSound || audioOn === enabled || disposed) return;
      const ticket = generation;
      audioOn = enabled;
      const send = async () => {
        if (enabled && closing) await closing;
        if (!disposed && ticket === generation && audioOn === enabled) await request({ enabled });
      };
      send().catch(error => {
        if (!current(ticket) || audioOn !== enabled) return;
        audioOn = !enabled;
        report(error);
      });
    }
    function audio(cue = true) {
      if (!hasSound || disposed || audioTarget === cue) return;
      audioTarget = cue;
      view.clearTimeout(audioTimer);
      if (typeof cue === 'number') {
        audioTimer = view.setTimeout(() => setAudio(true), Math.max(0, cue - Date.now()));
      } else setAudio(cue === true);
    }
    // Local frames are kept two in flight. capture.exe has two bitmap slots and writes every
    // frame it sends into the slot the frame before it did not use. A frame's bitmap is read
    // and decoded as soon as capture.exe has written it, while the one before it may still be
    // decoding; the request after it goes out the moment a decode has finished with its slot
    // and the previous request has been answered (capture.exe and the bridge take one request
    // at a time). So no slot is ever rewritten while it is read. Reading a frame through
    // ChatGPT's file protocol and decoding it takes 35-40 ms, and the request about 18 ms;
    // one at a time, the background showed at most about 18 frames a second with the engine
    // at 60 fps. Pixels are unchanged.
    let ahead = [];
    function settleAhead() {
      const queued = ahead;
      ahead = [];
      return queued.length ? Promise.allSettled(queued.map(entry => entry.decoded)).then(() => {}) : null;
    }
    function requestAhead(key, width, height, out, after) {
      const ticket = generation;
      const send = () => {
        if (!current(ticket)) throw Error('原版取帧已停止。');
        return request({ width, height, output: out });
      };
      const promise = after ? after.then(send) : send();
      promise.catch(() => {});
      const entry = { key, promise, ready: false };
      entry.decoded = promise.then(next => (current(ticket) && next?.url ? loadFrame(next.url) : null));
      entry.decoded.then(
        image => {
          entry.ready = !!image;
        },
        () => {}
      );
      ahead.push(entry);
    }
    // Reads and decodes one captured bitmap (ChatGPT's local file protocol, then the decoder).
    function loadFrame(url) {
      const image = new view.Image();
      image.src = url + '?frame=' + ++sequence;
      return image.decode().then(() => image);
    }
    async function read(ticket) {
      if (closing) await closing;
      if (!current(ticket)) return;
      dpr = view.devicePixelRatio || dpr;
      const render = size(),
        out = transfer(render),
        key = `${render.width}x${render.height}/${out.width}x${out.height}/${out.fullWidth}x${out.fullHeight}/${localFastPath}`;
      const { width, height } = render;
      const t0 = view.performance.now();
      let frame,
        image,
        early = null;
      if (ahead[0]?.key === key) {
        const next = ahead.shift();
        frame = await next.promise;
        early = next.decoded;
        // This entry has left ahead, so our own pending draw now owns its decoder.
        if (!current(ticket)) {
          await early;
          return;
        }
      } else {
        await settleAhead();
        if (!current(ticket)) return;
        frame = await request({ width, height, output: out });
      }
      const t1 = view.performance.now();
      if (!current(ticket)) return;
      if (frame?.url) {
        const pipelined = () =>
          nativeFrame &&
          localFastPath &&
          started &&
          !released &&
          !pauses.size &&
          visible &&
          !backgroundThrottled &&
          !blurDraining;
        // The next frame goes to the other slot, which is free.
        if (pipelined() && !ahead.length) requestAhead(key, width, height, out);
        try {
          image = (early && (await early)) || (await loadFrame(frame.url));
          // A conversation change can block Chromium for several frames. If a newer
          // bitmap is already decoded, show it immediately. Never wait on it, drop
          // a decoder still using its slot, or catch up by drawing a burst of frames.
          const now = view.performance.now();
          if (
            inputEnabled &&
            current(ticket) &&
            pipelined() &&
            ahead[0]?.key === key &&
            ahead[0].ready &&
            (now < interactiveUntil || (lastTime && now - lastTime > 1.5 * (1000 / (config.fps || 60))))
          ) {
            image.close?.();
            image = await ahead.shift().decoded;
            skippedFrames++;
            if (current(ticket) && pipelined() && !ahead.length) requestAhead(key, width, height, out);
          }
          stage('decode', view.performance.now() - t1);
          // This bitmap has been read, so its slot can take the frame after next.
          // While following the pointer, keep the overlap with the next decode
          // but don't fill the buffer beyond that frame with older input.
          // Idle scenes still use the full two-slot throughput path.
          if (
            current(ticket) &&
            pipelined() &&
            ahead.length === 1 &&
            ahead[0].key === key &&
            view.performance.now() >= interactiveUntil
          )
            requestAhead(key, width, height, out, ahead[0].promise);
        } catch (e) {
          if (!current(ticket)) return;
          localFastPath = false;
          image = null;
          await settleAhead();
          if (!current(ticket)) return;
          frame = await request({ width, height, output: out });
        }
      }
      if (!image) {
        if (!frame?.size || !current(ticket)) return;
        try {
          image = await view.createImageBitmap(frame);
        } catch (error) {
          if (!current(ticket)) return;
          if (!httpBitmap) throw error;
          httpBitmap = false;
          frame = await request({ width, height, output: out });
          image = await view.createImageBitmap(frame);
        }
      }
      try {
        if (!current(ticket)) return;
        if (canvas.width !== image.width || canvas.height !== image.height) {
          canvas.width = image.width;
          canvas.height = image.height;
        }
        const t2 = view.performance.now();
        context.drawImage(image, 0, 0);
        if (mirrorTarget?.isConnected)
          mirrorTarget.getContext('2d')?.drawImage(canvas, 0, 0, mirrorTarget.width, mirrorTarget.height);
        const now = view.performance.now();
        stage('request', t1 - t0);
        stage('draw', now - t2);
        if (lastTime) {
          interval = now - lastTime;
          intervals.push(interval);
          if (intervals.length > 60) intervals.shift();
        }
        lastTime = now;
        frameCount++;
        if (separatePointer && !pointerReady) {
          pointerReady = true;
          flushPointer();
        }
        retries = 0;
        if (!ready || confirmRecovery) {
          ready = true;
          confirmRecovery = false;
          onReady();
        }
      } finally {
        image.close?.();
      }
    }
    function draw() {
      const ticket = generation;
      return (pending ||= read(ticket)
        .catch(error => {
          if (current(ticket)) throw error;
        })
        .finally(() => {
          pending = null;
        }));
    }
    function report(e) {
      if (!disposed && !released) {
        fail = e;
        stopSession();
        onError(e);
      }
      return e;
    }
    function stopSession() {
      resetPointer();
      closing = Promise.allSettled([closing, pending, settleAhead()])
        .then(() => {
          if (!disposed) return request({ stop: true });
        })
        .catch(() => {});
    }
    async function tick() {
      timer = 0;
      if (drawing || disposed || fail || !started || pauses.size || !visible) return;
      const ticket = generation;
      const now = view.performance.now();
      const period = backgroundThrottled
        ? backgroundPeriod
        : config.fps
          ? 1000 / config.fps
          : typeof view.requestAnimationFrame === 'function'
            ? 0
            : 1000 / 60;
      // Count decoding inside the frame budget. After a long stall, start a new
      // deadline instead of dispatching a burst of overdue frames.
      deadline = (deadline && Math.abs(now - deadline) < period ? deadline : now) + period;
      drawing = true;
      try {
        await draw();
      } catch (error) {
        if (current(ticket)) {
          if (ready && retries < 3) {
            retryAt = view.performance.now() + 150 * 2 ** retries++;
            stopSession();
            if (audioOn) {
              audioOn = false;
              setAudio(true);
            }
          } else report(error);
        }
      } finally {
        drawing = false;
        schedule();
      }
    }
    let wake = null,
      wakeId = 0;
    function schedule() {
      if (timer || drawing || disposed || fail || !started || pauses.size || !visible) return;
      const wait = Math.max(0, Math.max(deadline, retryAt) - view.performance.now());
      refreshTimer =
        !backgroundThrottled && !config.fps && wait === 0 && typeof view.requestAnimationFrame === 'function';
      // An overdue frame has already waited through decoding. A task yields to UI
      // input without the extra nested-timer delay. Normal pacing still uses the clock.
      if (
        !refreshTimer &&
        wait === 0 &&
        localFastPath &&
        inputEnabled &&
        !backgroundThrottled &&
        typeof view.MessageChannel === 'function'
      ) {
        if (!wake) {
          wake = new view.MessageChannel();
          wake.port1.onmessage = event => {
            if (timer === -1 && event.data === wakeId) tick();
          };
        }
        timer = -1;
        wake.port2.postMessage(++wakeId);
        return;
      }
      timer = refreshTimer ? view.requestAnimationFrame(tick) : view.setTimeout(tick, wait);
    }
    function stopLoop() {
      if (timer === -1) ++wakeId;
      else if (refreshTimer) view.cancelAnimationFrame(timer);
      else view.clearTimeout(timer);
      timer = 0;
      deadline = 0;
    }
    function resized() {
      dpr = view.devicePixelRatio || 1;
      if (ready) schedule();
    }
    function recoverOnReturn() {
      if (!fail || disposed || ownerDocument.hidden || pauses.size) return;
      fail = null;
      preparing = null;
      confirmRecovery = true;
      retryAt = retries = 0;
      if (audioOn) {
        audioOn = false;
        setAudio(true);
      }
      schedule();
    }
    function stopBlurTimer() {
      view.clearTimeout(blurTimer);
      blurTimer = 0;
    }
    function armBlurThrottle() {
      if (
        !muted4k ||
        !windowBlurred ||
        !started ||
        !inputEnabled ||
        disposed ||
        backgroundThrottled ||
        blurTimer ||
        released ||
        pauses.size ||
        ownerDocument.hidden
      )
        return;
      blurTimer = view.setTimeout(() => {
        blurTimer = 0;
        if (!windowBlurred || disposed || released || pauses.size || ownerDocument.hidden) return;
        backgroundThrottled = true;
        // The old slots may still be decoding. Drain those reads before reusing
        // the slots, but do not keep a stale frame queued for the next focus.
        const draining = settleAhead();
        if (draining) {
          const barrier = (closing = blurDraining = Promise.allSettled([closing, draining]));
          barrier.then(() => {
            if (blurDraining === barrier) blurDraining = null;
          });
        }
        stopLoop();
        deadline = view.performance.now() + backgroundPeriod;
        schedule();
      }, blurGraceMs);
    }
    function blurred() {
      windowBlurred = true;
      armBlurThrottle();
    }
    function focused() {
      windowBlurred = false;
      stopBlurTimer();
      if (backgroundThrottled) {
        backgroundThrottled = false;
        stopLoop();
        schedule();
      }
      recoverOnReturn();
    }
    view.addEventListener('resize', resized);
    view.addEventListener('focus', focused);
    if (muted4k) view.addEventListener('blur', blurred);
    const player = {
      canvas,
      prepare() {
        const ticket = generation;
        return (preparing ||= draw()
          .then(() => {
            if (!ready && current(ticket)) throw Error('原版引擎没有返回首帧。');
            return player;
          })
          .catch(e => {
            throw report(e);
          }));
      },
      start() {
        started = true;
        armBlurThrottle();
        schedule();
      },
      pause(reason = 'user') {
        pauses.add(reason);
        stopLoop();
        stopBlurTimer();
        input?.setEnabled(false);
        const hidden = reason === 'visibility' || reason === 'hidden';
        if (!hidden && reason !== 'opening') {
          hiddenSince = null;
          recentReturnUntil = -Infinity;
          if (hideTimer) {
            view.clearTimeout(hideTimer);
            hideTimer = 0;
            stopSession();
          }
        }
        if (reason !== 'opening' && !released) {
          const keepWarm = hidden && !audioOn;
          ++generation;
          released = true;
          resetPointer();
          if (hidden && nativeFrame) {
            frameController.abort();
            frameController = new AbortController();
          }
          // Stopping retires the sounding scene itself. A separate mute cue
          // would cold-start a silent replacement just before stopping it.
          view.clearTimeout(audioTimer);
          audioTarget = audioOn = false;
          closing = Promise.allSettled([closing, pending, settleAhead()]);
          if (keepWarm) {
            hiddenSince = view.performance.now();
            const delay =
              hiddenSince < recentReturnUntil
                ? repeatedHideMs
                : muted4k && inputEnabled
                  ? muted4kHideMs
                  : ordinaryHideMs;
            hideTimer = view.setTimeout(() => {
              hideTimer = 0;
              stopSession();
            }, delay);
          } else stopSession();
        }
      },
      resume(reason = 'user') {
        const resumed = pauses.delete(reason);
        if (!pauses.size) {
          view.clearTimeout(hideTimer);
          hideTimer = 0;
          if (released && resumed) {
            if (hiddenSince !== null) {
              const now = view.performance.now();
              recentReturnUntil = now - hiddenSince < repeatedHideMs ? now + switchWindowMs : -Infinity;
              hiddenSince = null;
            }
            lastTime = retryAt = retries = 0;
            recoverOnReturn();
          }
          released = false;
          input?.setEnabled(inputEnabled);
          if (inputEnabled) audio(true);
          armBlurThrottle();
        }
        schedule();
      },
      present({ visible: v }) {
        visible = v;
        if (v) schedule();
        else stopLoop();
      },
      resize(s = {}) {
        cssWidth = s.cssWidth || cssWidth;
        cssHeight = s.cssHeight || cssHeight;
        dpr = s.dpr || view.devicePixelRatio || 1;
        if (s.fit) {
          config.fit = s.fit;
          input?.setFit(s.fit);
        }
      },
      handoff() {
        visible = true;
        inputEnabled = true;
        if (!pauses.size) audio(true);
        input?.setEnabled(!pauses.size);
        armBlurThrottle();
        schedule();
      },
      prime() {
        return player.prepare().then(() => true);
      },
      mirror(target) {
        if (!ready || !target?.getContext) return false;
        mirrorTarget = target;
        target.getContext('2d')?.drawImage(canvas, 0, 0, target.width, target.height);
        return true;
      },
      unmirror() {
        mirrorTarget = null;
      },
      mirrorLive() {},
      audible: audio,
      capturePoster() {
        return new Promise((resolve, reject) =>
          canvas.toBlob(b => (b ? resolve(b) : reject(Error('读取原版封面失败。'))), 'image/png')
        );
      },
      getStatus() {
        return {
          ready,
          state: disposed ? 'disposed' : ready ? 'background' : 'preparing',
          backend: 'wallpaper-engine-native',
          transport: localFastPath ? 'local-bitmap' : httpBitmap ? 'loopback-bitmap' : 'lossless-png',
          width: canvas.width,
          height: canvas.height,
          options: config,
          paused: [...pauses],
          frames: frameCount,
          skippedStaleFrames: skippedFrames,
          stageMs: { request: median(stages.request), decode: median(stages.decode), draw: median(stages.draw) },
          frameIntervalsMs: interval
            ? {
                latest: interval,
                median: median(intervals),
                p95: [...intervals].sort((a, b) => a - b)[Math.ceil(intervals.length * 0.95) - 1]
              }
            : null,
          error: fail && { message: fail.message }
        };
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        frameController.abort();
        view.clearTimeout(audioTimer);
        view.clearTimeout(hideTimer);
        stopBlurTimer();
        input?.dispose();
        stopLoop();
        wake?.port1.close();
        wake?.port2.close();
        mirrorTarget = null;
        view.removeEventListener('resize', resized);
        view.removeEventListener('focus', focused);
        if (muted4k) view.removeEventListener('blur', blurred);
        resetPointer();
        const draining = settleAhead();
        const stop = () => request({ stop: true }).catch(() => {});
        if (nativeFrame && (draining || pending || closing))
          Promise.allSettled([draining, pending, closing]).then(stop);
        else stop();
      }
    };
    return player;
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { createNativeScenePlayer };
  else scope.ZLPreludeWindowsNativeScene = { createNativeScenePlayer };
})(globalThis);
