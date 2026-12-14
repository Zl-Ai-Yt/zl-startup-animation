import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createSceneAssetLoader } from '../extension/scene-resource-bridge.mjs';

// Page-side channel with a fake page: the binding records requests, receive() is fed
// the replies the Node bridge would send.
function page() {
  const sent = [];
  const owner = {
    __bridge: message => sent.push(JSON.parse(message)),
    setTimeout,
    clearTimeout,
    crypto: { randomUUID },
    atob,
    Blob,
    URL,
    location: { href: 'app://-/index.html', origin: 'app://-' }
  };
  const descriptor = { binding: '__bridge', token: 't'.repeat(48), generation: 3, sessionId: 'session-1' };
  return { owner, descriptor, sent };
}

test('returning from a hidden page can cancel its pending native frame immediately', async () => {
  const { owner, descriptor, sent } = page();
  const loader = createSceneAssetLoader(owner, descriptor);
  const controller = new AbortController();
  const pending = loader.nativeFrame({width:1920,height:1080,local:true,signal:controller.signal});
  controller.abort();
  await assert.rejects(pending, { code: 'IMPORT_CANCELLED' });
  assert.deepEqual(sent.map(message => message.type), ['native-frame', 'cancel']);
  assert.equal(sent[0].requestId, sent[1].requestId);
  const late = { ...sent[0], sessionId: descriptor.sessionId, nativeURL: 'old.bmp' };
  assert.equal(loader.receive(late), false);
  loader.dispose();
});

test('a captured frame arrives as a bitmap slot or as PNG bytes; other packets are refused', async () => {
  const { owner, descriptor, sent } = page();
  const loader = createSceneAssetLoader(owner, descriptor);
  const reply = (request, part) => ({ sessionId: 'session-1', generation: 3, requestId: request.requestId, ...part });

  const local = loader.nativeFrame({width:640,height:360,local:true,output:{width:320,height:180}});
  assert.deepEqual([sent[0].type, sent[0].outWidth, sent[0].outHeight, sent[0].local], ['native-frame', 320, 180, true]);
  assert.equal(loader.receive(reply(sent[0], { nativeURL: 'app://fs/@fs/C:/x/0-1.bmp' })), true);
  assert.deepEqual(await local, { url: 'app://fs/@fs/C:/x/0-1.bmp' });

  const png = loader.nativeFrame({width:16,height:16});
  const bytes = Buffer.from('frame bytes');
  // A texture chunk of an asset response is not an answer to a frame request.
  assert.equal(loader.receive(reply(sent[1], { assetId: 'x', offset: 0, total: 3, data: 'AAAA', done: true })), false);
  assert.equal(loader.receive(reply(sent[1], { nativeFrame: bytes.toString('base64') })), true);
  const blob = await png;
  assert.equal(blob.type, 'image/png');
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), bytes);

  const failed = loader.nativeFrame({width:16,height:16});
  assert.equal(loader.receive(reply(sent[2], { error: { message: '原版引擎已退出。' } })), true);
  await assert.rejects(failed, /原版引擎已退出/);
  // The soundtrack cue and the pointer get no reply.
  await loader.nativeFrame({enabled:true});
  assert.equal(loader.nativePointer({ u: 0.5, v: 0.25, active: true }), true);
  assert.deepEqual(sent.slice(3).map(message => message.type), ['native-cue', 'native-pointer']);
  loader.nativePointer({u:.3,v:.4,active:true,down:true});
  assert.equal(sent.at(-1).pointer.down,true);
  loader.nativePointer({u:.3,v:.4,active:true,down:true,click:true});
  assert.equal(!!sent.at(-1).pointer.down,false);
  loader.dispose();
});
