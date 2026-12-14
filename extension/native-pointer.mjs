import { spawn } from 'node:child_process';
import { pointerKeys } from './scene-interactions.mjs';

// "wallpaper64.exe -control applyProperties" hands its command to the running engine as one
// WM_COPYDATA (dwData 1008) with a fixed header followed by JSON.
// The header is shared across commands sent by the control client.
const CONTROL_HEADER = Buffer.from('997597274e648bc53b7e423d02616b90', 'hex');
export function controlPayload(title, properties) {
  return Buffer.concat([
    CONTROL_HEADER,
    Buffer.from(JSON.stringify({ location: title, monitor: -1, properties }), 'utf8')
  ]);
}

// The pointer of a scene's interactions travels as private scene properties (pointerKeys).
// Delivery:
//  - channel (when the caller provides one): a resident `capture.exe --control` that sends that
//    same message to the engine drawing this scene. An update costs well under a millisecond, so
//    the newest pointer goes out as soon as the previous one is taken. The engine takes one
//    between two of its frames (about 66 ms at a 15 fps cap), so updates follow its frame rate.
//  - launch: use the engine control client for each update when the channel
//    is unavailable or the engine refuses a message.
export function nativePointer(executable, title, properties, launch = spawn, { channel } = {}) {
  if (!/^ZL-Prelude-Windows-WE-[a-f0-9]{32}$/.test(title)) throw Error('原版窗口标识无效。');
  const [x, y, on, click, cx, cy, down, press, px, py] = pointerKeys(properties);
  let clickId = 0,
    clickPosition,
    held = false,
    pressId = 0,
    pressPosition;
  // Discrete button edges must survive coalescing, including a release on blur.
  const queuedClicks = [];
  let pending,
    last,
    child,
    timer,
    closed = false,
    next = 0,
    retryPacket,
    failures = 0,
    windowDeadline = 0;
  // Resident channel state: null (not opened yet), an object while usable, false once given up.
  let link = channel ? null : false;
  function schedule() {
    if (closed || child || timer || (!queuedClicks.length && (!pending || pending === last))) return;
    const delay = Math.max(0, next - Date.now());
    if (!delay && link !== false) return send();
    timer = setTimeout(send, delay);
    timer.unref?.();
  }
  function fallBack() {
    if (link) {
      const old = link;
      link = false;
      try {
        old.process.stdin.end();
      } catch {}
      old.process.kill?.();
    }
    link = false;
  }
  function openLink() {
    let process;
    try {
      process = channel();
    } catch {
      return (link = false);
    }
    const state = { process, waiting: null };
    function disconnected() {
      if (link !== state) return;
      const waiting = state.waiting;
      state.waiting = null;
      fallBack();
      waiting?.('r');
    }
    process.once('error', disconnected);
    process.once('close', disconnected);
    process.stdin?.on?.('error', disconnected);
    process.stdout.on('data', bytes => {
      for (const reply of bytes.toString('latin1')) {
        const waiting = state.waiting;
        state.waiting = null;
        waiting?.(reply);
      }
    });
    return (link = state);
  }
  function finish(packet, ok) {
    child = null;
    if (closed) return;
    if (!ok && retryPacket !== packet) {
      retryPacket = packet;
      next = Date.now() + 500;
    } else {
      retryPacket = undefined;
      if (queuedClicks[0] === packet) queuedClicks.shift();
      if (ok) last = packet;
      else if (pending === packet) pending = null;
    }
    schedule();
  }
  function send() {
    timer = null;
    const packet = queuedClicks[0] || pending;
    if (closed || !packet || (!queuedClicks.length && packet === last)) return;
    if (link === null) openLink();
    if (link) {
      const state = link;
      next = Date.now() + 16;
      child = state;
      state.waiting = reply => {
        if (closed || child !== state) return;
        state.waiting = null;
        if (reply === 'k') {
          failures = 0;
          windowDeadline = 0;
          return finish(packet, true);
        }
        child = null;
        if (reply === 'w') {
          // A permanently missing window must also reach the official control client.
          const now = Date.now();
          windowDeadline ||= now + 1000;
          if (now < windowDeadline) {
            next = now + 100;
            return schedule();
          }
        }
        // Failed ('f'): the engine was busy past the timeout (a large scene still loading), or
        // its window went away. Try again shortly; give up only after three in a row.
        if (reply === 'f' && ++failures < 3) {
          next = Date.now() + 100;
          return schedule();
        }
        // Refused ('r'), or failing repeatedly: this engine does not take the message. Use its
        // own control client from now on, starting with this packet.
        next = 0;
        fallBack();
        schedule();
      };
      const payload = controlPayload(title, packet),
        header = Buffer.alloc(5);
      header[0] = 65; // 'A'
      header.writeUInt32LE(payload.length, 1);
      try {
        state.process.stdin.write(Buffer.concat([header, payload]));
      } catch {
        state.waiting?.('r');
      }
      return;
    }
    next = Date.now() + 70;
    try {
      const client = launch(
        executable,
        ['-control', 'applyProperties', '-location', title, '-properties', 'RAW~(' + packet + ')~END'],
        {
          argv0: '"' + executable + '"',
          windowsVerbatimArguments: true,
          windowsHide: true,
          stdio: 'ignore',
          timeout: 2500
        }
      );
      child = client;
      const done = ok => {
        if (child === client) finish(packet, ok);
      };
      client.once('error', () => done(false));
      client.once('close', code => done(code === 0));
    } catch {
      finish(packet, false);
    }
  }
  return {
    update(point) {
      if (closed) return;
      const active = !point.cancel && (point.active === true || point.click === true);
      if (active && ![point.u, point.v].every(v => Number.isFinite(v) && v >= 0 && v <= 1)) return;
      const value = active
        ? { [x]: Math.round(point.u * 65535), [y]: Math.round(point.v * 65535), [on]: 1 }
        : { [on]: 0 };
      if (!active && !pending && !last) return;
      const pressed = active && point.down === true && !point.click;
      const edge = held !== pressed;
      if (edge && pressed) {
        // A press and release can both arrive between engine ticks. Keep the
        // press position and serial until the next press, just like clicks.
        pressId = (pressId % 65535) + 1;
        pressPosition = { [press]: pressId, [px]: value[x], [py]: value[y] };
      }
      held = pressed;
      value[down] = pressed ? 1 : 0;
      if (point.click === true && active) {
        clickId = (clickId % 65535) + 1;
        clickPosition = { [click]: clickId, [cx]: value[x], [cy]: value[y] };
      }
      pending = JSON.stringify({ ...value, ...pressPosition, ...clickPosition });
      if (edge || (point.click === true && active)) {
        // Preserve the head across a refusal, retry or fallback, even during a click burst.
        if (queuedClicks.length === 8) queuedClicks.splice(1, 1);
        queuedClicks.push(pending);
        // An idle channel may have a motion timer armed. Let the first edge
        // bypass it, keeping the pacing between button transitions and retries.
        if (link && !child && !failures && !windowDeadline && queuedClicks.length === 1 && !retryPacket) {
          clearTimeout(timer);
          timer = null;
          next = 0;
        }
      }
      schedule();
    },
    // Diagnostics: which way updates currently travel.
    get delivery() {
      return link ? 'channel' : link === null ? 'channel-pending' : 'control-client';
    },
    close() {
      closed = true;
      clearTimeout(timer);
      pending = null;
      queuedClicks.length = 0;
      if (link) {
        try {
          link.process.stdin.end();
        } catch {}
        link = false;
      }
    }
  };
}
