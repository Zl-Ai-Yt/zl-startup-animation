import { test } from 'node:test';
import { testOutput } from './test-output.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { controlPayload, nativePointer } from '../extension/native-pointer.mjs';
import { wallpaperEngineFrameCap } from '../extension/wallpaper-engine.mjs';
import { createSceneAssetLoader } from '../extension/scene-resource-bridge.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const wait = ms => new Promise(r => setTimeout(r, ms));
const title = 'ZL-Prelude-Windows-WE-' + 'a'.repeat(32);

// Reference control payload for a synthetic window name and test property.
// Keep the expected bytes independent of the encoder under test.
test('the channel sends the very message of the engine\'s own control client', () => {
  const captured =
    '99759727 4e648bc5 3b7e423d 02616b90'.replaceAll(' ', '') +
    Buffer.from('{"location":"ZL-Prelude-Windows-WE-' + '0'.repeat(32) + '","monitor":-1,"properties":"{\\"zlpprobe\\":1}"}').toString('hex');
  assert.equal(controlPayload('ZL-Prelude-Windows-WE-' + '0'.repeat(32), '{"zlpprobe":1}').toString('hex'), captured);
});

// A fake `capture.exe --control`: records each packet, replies with the next scripted byte.
function fakeChannel(replies) {
  const packets = [];
  const process = new EventEmitter();
  process.stdout = new EventEmitter();
  process.stdin = {
    write(bytes) {
      assert.equal(bytes[0], 65, "packet tag 'A'");
      assert.equal(bytes.readUInt32LE(1), bytes.length - 5);
      const body = bytes.subarray(5 + 16).toString('utf8');
      packets.push(JSON.parse(JSON.parse(body).properties));
      const reply = replies.shift() ?? 'k';
      setImmediate(() => process.stdout.emit('data', Buffer.from(reply)));
    },
    end() {},
    on() {}
  };
  return { process, packets };
}

test('press and release keep their original positions even between engine ticks', async () => {
  const { process, packets } = fakeChannel([]);
  const bridge = nativePointer('C:/engine.exe', title, {}, null, {channel:()=>process});
  try {
    bridge.update({u:.2,v:.3,active:true,down:true});
    assert.equal(packets.length,1);
    bridge.update({u:.4,v:.3,active:true,down:true});
    bridge.update({u:.6,v:.3,active:true,down:false});
    for(let i=0;i<30 && packets.length < 2;i++) await wait(10);
    assert.deepEqual(packets.map(p=>p.zlppointerdown),[1,0]);
    assert.equal(packets[1].zlppointerpress,1);
    assert.equal(packets[1].zlppointerpx,Math.round(.2*65535));
    assert.equal(packets[1].zlppointerx,Math.round(.6*65535));
  } finally { bridge.close(); }
});

test('pointer updates go through the resident channel, at most every 16 ms, without starting processes', async () => {
  const { process, packets } = fakeChannel([]);
  const launched = [];
  const bridge = nativePointer('C:/engine.exe', title, {}, () => launched.push(1), { channel: () => process });
  bridge.update({ u: 0, v: 0.5, active: true });
  await wait(5);
  bridge.update({ u: 0.25, v: 0.5, active: true });
  bridge.update({ u: 0.5, v: 0.5, active: true });
  await wait(40);
  assert.equal(launched.length, 0, 'no engine process per update');
  assert.equal(bridge.delivery, 'channel');
  assert.deepEqual(packets.map(p => p.zlppointerx), [0, 32768], 'the newest pointer replaces the queued one');
  bridge.update({ u: 0.5, v: 0.5, active: true });
  await wait(30);
  assert.equal(packets.length, 2, 'an unchanged pointer is not sent again');
  bridge.close();
});

test('the channel waits for the scene window, and falls back to the control client when refused', async () => {
  const { process, packets } = fakeChannel(['w', 'r']);
  const launched = [];
  const bridge = nativePointer(
    'C:/engine.exe',
    title,
    {},
    (exe, args) => {
      const child = new EventEmitter();
      launched.push(JSON.parse(args.at(-1).slice(5, -5)));
      setImmediate(() => child.emit('close', 0));
      return child;
    },
    { channel: () => process }
  );
  bridge.update({ u: 1, v: 0, active: true });
  await wait(250);
  assert.equal(packets.length, 2, 'no window yet: the same packet again after a short wait');
  assert.deepEqual(packets[0], packets[1]);
  assert.equal(bridge.delivery, 'control-client', 'refused: the engine does not take the message');
  assert.equal(launched.length, 1, 'and the refused packet went out through the control client');
  assert.equal(launched[0].zlppointerx, 65535);
  bridge.close();
});

test('a busy engine (a timeout) is retried; only three failures in a row give up the channel', async () => {
  const launcher = () => {
    const child = new EventEmitter();
    setImmediate(() => child.emit('close', 0));
    return child;
  };
  const busy = fakeChannel(['f', 'f', 'k']);
  const kept = nativePointer('C:/engine.exe', title, {}, launcher, { channel: () => busy.process });
  kept.update({ u: 0.5, v: 0.5, active: true });
  await wait(400);
  assert.equal(busy.packets.length, 3);
  assert.equal(kept.delivery, 'channel');
  kept.close();
  const broken = fakeChannel(['f', 'f', 'f']);
  const given = nativePointer('C:/engine.exe', title, {}, launcher, { channel: () => broken.process });
  given.update({ u: 0.5, v: 0.5, active: true });
  await wait(400);
  assert.equal(broken.packets.length, 3);
  assert.equal(given.delivery, 'control-client');
  given.close();
});

test('a failed click stays first through a retry or a change of transport', async () => {
  for (const reply of ['f', 'r']) {
    const packets = [], clients = [];
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    const first = Promise.withResolvers();
    proc.stdin = { end() {}, on() {}, write(bytes) {
      packets.push(JSON.parse(JSON.parse(bytes.subarray(21)).properties).zlppointerclick);
      if (packets.length === 1) first.resolve();
      else setImmediate(() => proc.stdout.emit('data', Buffer.from('k')));
    } };
    const bridge = nativePointer('C:/engine.exe', title, {}, (exe, args) => {
      const client = new EventEmitter();
      clients.push(JSON.parse(args.at(-1).slice(5, -5)).zlppointerclick);
      setImmediate(() => client.emit('close', 0));
      return client;
    }, { channel: () => proc });
    try {
      bridge.update({ u: .2, v: .5, click: true });
      await Promise.race([first.promise, wait(500)]);
      assert.deepEqual(packets, [1]);
      bridge.update({ u: .7, v: .5, click: true });
      proc.stdout.emit('data', Buffer.from(reply));
      for (let i = 0; i < 50 && ![...clients, ...packets].includes(2); i++) await wait(10);
      assert.deepEqual(packets, reply === 'f' ? [1, 1, 2] : [1]);
      assert.deepEqual(clients, reply === 'f' ? [] : [1, 2]);
    } finally { bridge.close(); }
  }
});

test('a permanently missing window falls back even while the pointer keeps moving', async () => {
  const { process, packets } = fakeChannel(Array(100).fill('w'));
  const clients = [];
  const bridge = nativePointer('C:/engine.exe', title, {}, (exe, args) => {
    const child = new EventEmitter();
    clients.push(JSON.parse(args.at(-1).slice(5, -5)));
    setImmediate(() => child.emit('close', 0));
    return child;
  }, { channel: () => process });
  try {
    bridge.update({ u: .2, v: .3, click: true });
    for (let i = 0; !clients.length && i < 30; i++) {
      await wait(75);
      bridge.update({ u: i / 30, v: .6, active: true });
    }
    assert.equal(bridge.delivery, 'control-client');
    assert.ok(packets.length > 1);
    assert.equal(clients[0].zlppointercx, Math.round(.2 * 65535));
    assert.equal(clients[0].zlppointerclick, 1);
  } finally { bridge.close(); }
});

test('a channel that cannot start leaves the control client in charge', async () => {
  const launched = [];
  const bridge = nativePointer('C:/engine.exe', title, {}, () => {
    const child = new EventEmitter();
    launched.push(1);
    setImmediate(() => child.emit('close', 0));
    return child;
  }, { channel: () => { throw new Error('missing'); } });
  bridge.update({ u: 0.5, v: 0.5, active: true });
  await wait(20);
  assert.equal(launched.length, 1);
  assert.equal(bridge.delivery, 'control-client');
  bridge.close();
});

test('the page sends its pointer on its own, with the session token', () => {
  const sent = [];
  const owner = { __bridge: m => sent.push(JSON.parse(m)), setTimeout, clearTimeout, crypto: { randomUUID }, atob, Blob, URL,
    location: { href: 'app://-/index.html', origin: 'app://-' } };
  const loader = createSceneAssetLoader(owner, { binding: '__bridge', token: 't'.repeat(48), generation: 3, sessionId: 's' }, []);
  assert.equal(loader.nativePointer({ u: 0.25, v: 0.75, active: true, click: false, extra: 'dropped' }), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'native-pointer');
  assert.equal(sent[0].token, 't'.repeat(48));
  assert.deepEqual(sent[0].pointer, { u: 0.25, v: 0.75, active: true, click: false, cancel: false });
  loader.dispose();
  assert.equal(loader.nativePointer({ u: 0.5, v: 0.5 }), false, 'nothing after dispose');
});

test("Wallpaper Engine's frame-rate cap is read from its config, never guessed", async () => {
  const out = join(testOutput, 'engine-frame-cap');
  mkdirSync(out, { recursive: true });
  const config = join(out, 'config.json');
  writeFileSync(config, '\uFEFF' + JSON.stringify({ other: { general: { user: { fps: 60 } } }, me: { general: { user: { fps: 15 } } } }));
  assert.equal(await wallpaperEngineFrameCap({ configPath: config, user: 'me' }), 15);
  assert.equal(await wallpaperEngineFrameCap({ configPath: config, user: 'nobody' }), 60);
  writeFileSync(config, JSON.stringify({ me: { general: { user: {} } } }));
  assert.equal(await wallpaperEngineFrameCap({ configPath: config, user: 'me' }), null);
  assert.equal(await wallpaperEngineFrameCap({ configPath: join(out, 'missing.json') }), null);
});

// The real program: a bad title is refused; an unknown scene window answers 'w' (not yet there).
const capture = join(root, 'extension', 'native-wallpaper', 'capture.exe');
test('capture.exe --control checks its scene and answers each packet', { skip: !existsSync(capture) }, async () => {
  let refused = 0;
  try {
    execFileSync(capture, ['--control', 'not-a-scene', 'a', 'b'], { input: Buffer.alloc(0) });
  } catch (error) {
    refused = error.status;
  }
  assert.equal(refused, 2);
  const child = spawn(capture, ['--control', 'ZL-Prelude-Windows-WE-' + '0'.repeat(32), 'C:/x/wallpaper64.exe', 'C:/y/wallpaper64.exe'], {
    stdio: ['pipe', 'pipe', 'ignore']
  });
  const replies = [];
  child.stdout.on('data', d => replies.push(...d.toString('latin1')));
  const payload = controlPayload('ZL-Prelude-Windows-WE-' + '0'.repeat(32), '{"x":1}'),
    header = Buffer.alloc(5);
  header[0] = 65;
  header.writeUInt32LE(payload.length, 1);
  child.stdin.write(Buffer.concat([header, payload]));
  child.stdin.write(Buffer.concat([header, payload]));
  for (let i = 0; i < 50 && replies.length < 2; i++) await wait(20);
  child.stdin.end();
  const code = await new Promise(r => child.once('close', r));
  assert.deepEqual(replies, ['w', 'w']);
  assert.equal(code, 0, 'stdin closed: the channel ends cleanly');
});
