import { validRenderSize as validSize } from '../shared/limits.mjs';
import { openNativeScene } from './native-wallpaper.mjs';
import { join } from 'node:path';

// The host chooses the scene and all paths. A consumer can request pixels from
// one scene, release it, or issue the opening's audio cue.
export function createNativeStream(root, selection, openScene = openNativeScene) {
  const { scene, images } = selection;
  const options = images.scenePlayback || {};
  const hasSound = options.sceneSound === true && scene.manifest.stats?.soundCount !== 0;
  let current,
    warming,
    primed,
    stopped = false,
    audible = false,
    version = 0;
  function open(width, height, sound) {
    const abort = new AbortController();
    const session = openScene({
      root,
      source: scene.nativeSource,
      properties: scene.properties,
      sourceHash: scene.manifest.source?.sha256,
      options: { ...options, interactions: scene.interactions, sceneSound: sound },
      width,
      height,
      signal: abort.signal
    });
    return { width, height, sound, abort, session: Promise.resolve(session), requested: false };
  }
  async function retire(record) {
    if (!record) return;
    record.abort.abort();
    await record.session.then(
      player => player.close(),
      () => {}
    );
  }
  async function release() {
    ++version;
    const old = current,
      next = warming;
    current = warming = primed = null;
    await Promise.all([retire(old), retire(next)]);
  }
  // Keep the already-rendered silent scene on screen while the original engine
  // starts its authored soundtrack. Only swap after the new window has pixels.
  function cue(enabled) {
    audible = enabled === true && hasSound;
    if (stopped || !current || current.sound === audible) {
      if (warming && warming.sound !== audible) {
        const old = warming;
        warming = null;
        void retire(old);
      }
      return;
    }
    if (warming?.sound === audible) return;
    const old = current,
      next = open(old.width, old.height, audible),
      previous = warming;
    warming = next;
    void retire(previous);
    next.session
      .then(async player => {
        const first = await player.frame();
        if (!first.length || warming !== next || current !== old || stopped) return;
        current = next;
        warming = null;
        await retire(old);
      })
      .catch(() => {})
      .finally(async () => {
        if (warming === next) warming = null;
        if (current !== next) await retire(next);
      });
  }
  async function read(width, height, local, pointer, output) {
    if (!validSize(width, height)) throw Error('原版画面尺寸超过限制。');
    if (stopped) throw Error('原版播放会话已结束。');
    if (current && (current.width !== width || current.height !== height)) await release();
    if (stopped) throw Error('原版播放会话已结束。');
    current ||= open(width, height, audible);
    const record = current,
      ticket = version;
    record.requested = true;
    try {
      const session = await record.session;
      if (stopped || ticket !== version || record.abort.signal.aborted) throw Error('原版播放会话已结束。');
      const bytes = await session.frame(local, pointer, output);
      if (local && bytes.length) {
        // The capture program replies with the bitmap slot's file name (slot-generation.bmp).
        const name = bytes.length <= 16 ? bytes.toString('latin1') : '';
        if (!/^[01]-\d{1,9}\.bmp$/.test(name)) throw Error('原版画面缓冲编号无效。');
        return { path: join(session.outputDir, name) };
      }
      return bytes;
    } catch (e) {
      if (!stopped && ticket === version && current && current !== record)
        return read(width, height, local, pointer, output);
      if (current === record) await release();
      throw e;
    }
  }
  return {
    cue,
    // The interactions' pointer, sent on its own as the page sees it (native-wallpaper.mjs pointer()).
    pointer(point) {
      if (stopped || !current) return;
      current.session.then(player => player.pointer?.(point)).catch(() => {});
    },
    async frame(width, height, local = false, pointer, output) {
      if (primed) {
        const first = primed;
        primed = null;
        if (
          first.width === width &&
          first.height === height &&
          first.local === local &&
          first.outWidth === (output?.width ?? width) &&
          first.outHeight === (output?.height ?? height) &&
          first.fullWidth === output?.fullWidth &&
          first.fullHeight === output?.fullHeight &&
          !pointer
        )
          return first.frame;
        // capture.exe accepts one command at a time. Asking again while the preload
        // is pending would join the old request and return its size or encoding.
        const ticket = version;
        await first.frame.catch(() => {});
        if (ticket !== version || stopped) throw Error('原版预加载已结束。');
      }
      return read(width, height, local, pointer, output);
    },
    // local: prepare the first frame as a bitmap slot the page reads directly (ChatGPT's
    // local file protocol). A PNG had to travel base64-encoded over the debugging
    // connection, which took most of a second for a 4K frame.
    preload(width, height, local = false, output = null) {
      // Open the engine immediately, independently of the window-size hint.
      // If the page arrives during startup, its real request takes precedence.
      // Without a saved view, keep this session warm but never allocate a
      // speculative full-resolution bitmap that may be discarded on first use.
      if (primed || stopped || current || !validSize(width, height)) return;
      const record = (current = open(width, height, audible));
      const hint = Promise.resolve(output).catch(() => null);
      Promise.all([record.session, hint]).then(
        ([, size]) => {
          if (current !== record || record.requested || stopped || (local && !size)) return;
          const frame = read(width, height, local, undefined, size);
          frame.catch(() => {});
          primed = {
            width,
            height,
            local,
            outWidth: size?.width ?? width,
            outHeight: size?.height ?? height,
            fullWidth: size?.fullWidth,
            fullHeight: size?.fullHeight,
            frame
          };
        },
        () => {
          // A failed speculative open must not poison the first real request.
          if (current === record && !record.requested) current = null;
        }
      );
    },
    stop() {
      audible = false;
      return release();
    },
    async close() {
      stopped = true;
      await release();
    }
  };
}
