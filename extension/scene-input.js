/* Passive parent-document observation. Backgrounds never own host input. */
(function (scope) {
  'use strict';
  function createSceneInput({
    ownerDocument,
    getCanvas,
    getRect,
    manifest,
    options = {},
    onPointer,
    inputBoundary,
    immediateClicks = false,
    lowLatency = false
  }) {
    const owner = ownerDocument.defaultView;
    let enabled = false,
      disposed = false,
      frame = 0,
      moveTimer = null,
      lastMoveSent = -Infinity,
      latestMove = null,
      lastSent = 0,
      pending = null,
      down = false,
      clickPulse = false,
      clickCandidate = null,
      fit = 'cover';
    let config = { pointerMove: true, pointerClick: false, fps: 30, ...options };
    const listeners = [];
    function listen(target, type, fn) {
      target.addEventListener(type, fn, { passive: true, capture: true });
      listeners.push([target, type, fn]);
    }
    function excluded(event) {
      if (ownerDocument.getSelection?.()?.type === 'Range') return true;
      const path = event.composedPath?.() || [event.target];
      const inside = inputBoundary ? path.indexOf(inputBoundary) : -1;
      return (inside < 0 ? path : path.slice(0, inside)).some(
        node =>
          node?.nodeType === 1 &&
          (node.isContentEditable ||
            node.draggable ||
            node.matches?.(
              'input,textarea,select,button,a,summary,label,dialog,[contenteditable]:not([contenteditable="false"]),[draggable="true"],' +
                '[role="button"],[role="link"],[role="textbox"],[role="combobox"],[role="slider"],[role="spinbutton"],[role="menu"],[role="menuitem"],[role="dialog"],[role="tree"],[role="listbox"],[role="option"],' +
                '[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="scrollbar"],[role="grid"],[role="gridcell"],' +
                '[data-editor],[data-slate-editor],[data-lexical-editor],.monaco-editor,.cm-editor'
            ))
      );
    }
    function position(event) {
      const rect = getRect?.() || getCanvas()?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return null;
      const x = event.clientX - rect.left,
        y = event.clientY - rect.top,
        source = manifest.canvas;
      if (x < 0 || y < 0 || x > rect.width || y > rect.height) return null;
      const scale = (fit === 'contain' ? Math.min : Math.max)(rect.width / source.width, rect.height / source.height);
      const width = source.width * scale,
        height = source.height * scale;
      const u = (x - (rect.width - width) / 2) / width,
        v = (y - (rect.height - height) / 2) / height;
      return u >= 0 && u <= 1 && v >= 0 && v <= 1 ? { u, v } : null;
    }
    function flush(now) {
      frame = 0;
      if (disposed || !pending) return;
      const interval = 1000 / (config.fps === 60 ? 60 : 30);
      if (pending.active && now - lastSent < interval - 0.5) {
        frame = owner.requestAnimationFrame(flush);
        return;
      }
      const value = pending;
      pending = null;
      lastSent = now;
      if (clickPulse) {
        value.active = true;
        value.down = true;
        value.click = true;
        clickPulse = false;
      }
      onPointer({ ...value, timestamp: now });
      if (value.down && !down) queue({ ...value, active: !!config.pointerMove, down: false, click: false });
    }
    function queue(value) {
      pending = value;
      if (!frame) frame = owner.requestAnimationFrame(flush);
    }
    function stopMoves() {
      if (moveTimer !== null) owner.clearTimeout(moveTimer);
      moveTimer = null;
      latestMove = null;
      lastMoveSent = -Infinity;
    }
    function clear() {
      down = false;
      clickPulse = false;
      clickCandidate = null;
      pending = null;
      stopMoves();
      if (frame) owner.cancelAnimationFrame(frame);
      frame = 0;
      onPointer({ active: false, down: false, cancel: true, timestamp: owner.performance.now() });
    }
    function emitMove(sample, now, direct = false) {
      const point = position(sample);
      if (!point) {
        clear();
        return;
      }
      const value = {
        ...point,
        active: !!config.pointerMove || (config.pointerClick && down),
        down: !!(config.pointerClick && down)
      };
      if (direct) {
        lastMoveSent = now;
        onPointer({ ...value, timestamp: now });
      } else queue(value);
    }
    function flushLatestMove() {
      moveTimer = null;
      const sample = latestMove;
      latestMove = null;
      if (sample && enabled && !disposed && (config.pointerMove || down))
        emitMove(sample, owner.performance.now(), true);
    }
    function move(event) {
      if (!enabled || disposed || event.pointerType === 'touch') return;
      if (clickCandidate && Math.hypot(event.clientX - clickCandidate.x, event.clientY - clickCandidate.y) > 5)
        clickCandidate = null;
      if (!config.pointerMove && !(config.pointerClick && down)) return;
      if (!lowLatency) {
        emitMove(event);
        return;
      }
      // Native scenes consume input on their own clock. Don't wait for the
      // browser's next paint first. Bound layout reads to 60 Hz and keep the
      // latest coordinates when several device samples arrive between sends.
      latestMove = { clientX: event.clientX, clientY: event.clientY };
      const remaining = 1000 / 60 - (owner.performance.now() - lastMoveSent);
      if (remaining <= 0) {
        if (moveTimer !== null) owner.clearTimeout(moveTimer);
        flushLatestMove();
      } else if (moveTimer === null) moveTimer = owner.setTimeout(flushLatestMove, Math.ceil(remaining));
    }
    function press(event) {
      clickCandidate = null;
      if (
        !enabled ||
        disposed ||
        event.pointerType === 'touch' ||
        !config.pointerClick ||
        event.button !== 0 ||
        excluded(event)
      )
        return;
      const point = position(event);
      if (!point) return;
      clickCandidate = { x: event.clientX, y: event.clientY, id: event.pointerId };
      if (lowLatency && config.pointerPress) {
        stopMoves();
        down = true;
        onPointer({ ...point, active: true, down: true, timestamp: owner.performance.now() });
      }
    }
    function release(event) {
      if (!enabled || disposed || event.pointerType === 'touch') return;
      if (down && event.button !== 0) return;
      const held = down;
      down = false;
      const point = position(event);
      const clicked =
        config.pointerClick &&
        clickCandidate &&
        event.button === 0 &&
        event.pointerId === clickCandidate.id &&
        point &&
        !excluded(event) &&
        Math.hypot(event.clientX - clickCandidate.x, event.clientY - clickCandidate.y) <= 5;
      if (clicked) {
        // Author events use the release position, even if the pointer moves again before a frame.
        if (immediateClicks || lowLatency)
          onPointer({ ...point, active: true, down: !held, click: true, timestamp: owner.performance.now() });
        else clickPulse = true;
      }
      clickCandidate = null;
      if (lowLatency) {
        // An earlier queued move must not arrive after the click / release.
        stopMoves();
        if (!point) clear();
        else if (!clicked && (config.pointerMove || held)) {
          const now = owner.performance.now();
          lastMoveSent = now;
          onPointer({ ...point, active: true, down: false, timestamp: now });
        }
        return;
      }
      queue(point ? { ...point, active: !!config.pointerMove, down: false } : { active: false, down: false });
    }
    listen(ownerDocument, 'pointermove', move);
    listen(ownerDocument, 'pointerdown', press);
    listen(ownerDocument, 'pointerup', release);
    listen(ownerDocument, 'pointercancel', clear);
    listen(ownerDocument, 'pointerleave', event => {
      if (event.target === ownerDocument.documentElement || event.target === ownerDocument) clear();
    });
    listen(owner, 'blur', clear);
    listen(ownerDocument, 'visibilitychange', () => {
      if (ownerDocument.hidden) clear();
    });
    return {
      setEnabled(value) {
        enabled = !!value;
        if (!enabled) clear();
      },
      setFit(value) {
        fit = value === 'contain' ? 'contain' : 'cover';
      },
      updateOptions(next) {
        config = { ...config, ...next };
        if (!config.pointerClick) {
          down = false;
          clickCandidate = null;
          clickPulse = false;
        }
        if (!config.pointerMove) stopMoves();
        if (!config.pointerMove && !config.pointerClick) clear();
      },
      clear,
      getStatus: () => ({ enabled, listenerCount: listeners.length, pending: !!pending }),
      dispose() {
        if (disposed) return;
        disposed = true;
        enabled = false;
        clear();
        for (const [target, type, fn] of listeners) target.removeEventListener(type, fn, { capture: true });
        listeners.length = 0;
      }
    };
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createSceneInput };
    return;
  }
  scope.ZLPreludeWindowsSceneInput = { createSceneInput };
  scope.createSceneInput = createSceneInput;
})(typeof self === 'undefined' ? {} : self);
