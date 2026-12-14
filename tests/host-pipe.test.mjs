import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createParentHost, revealWatcher } from '../extension/installed-session.mjs';

const nonce = 'a'.repeat(64);
const hello = { protocol: 1, nonce, port: 9333, nativeCover: true, windowState: true, revealEvents: true };

// A fake launcher on the other end of the runner's stdin/stdout.
function pipe() {
  const input = new PassThrough(),
    output = new PassThrough(),
    sent = [];
  output.setEncoding('utf8');
  output.on('data', chunk => sent.push(...chunk.trim().split('\n').map(line => JSON.parse(line))));
  const host = createParentHost(input, output);
  const write = message => input.write(JSON.stringify(message) + '\n');
  return { host, write, sent };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('pushed reveal events reach their handlers', async () => {
  const { host, write } = pipe();
  write(hello);
  await host.ready;
  const seen = [];
  host.on('revealed', state => seen.push(state));
  write({ event: 'revealed', nonce, result: { shown: true, revealed: true, revealedAt: 1794065759000.5 } });
  await settle();
  assert.deepEqual(seen, [{ shown: true, revealed: true, revealedAt: 1794065759000.5 }]);
  host.close();
});

test('an event with the wrong nonce or name ends the session', async () => {
  for (const event of [
    { event: 'revealed', nonce: 'b'.repeat(64), result: { revealed: true } },
    { event: 'launch', nonce, result: {} },
    { event: 'revealed', nonce, result: null }
  ]) {
    const { host, write } = pipe();
    write(hello);
    await host.ready;
    const call = host.call('target-state');
    await settle();
    write(event);
    await assert.rejects(call, /Unexpected animation host event/);
  }
});

test('events are refused when the host did not announce them', async () => {
  const { host, write } = pipe();
  write({ ...hello, revealEvents: undefined });
  await host.ready;
  const call = host.call('target-state');
  await settle();
  write({ event: 'revealed', nonce, result: { revealed: true } });
  await assert.rejects(call, /Unexpected animation host event/);
});

test('the reveal watcher answers from the event or from one state query', async () => {
  const { host, write, sent } = pipe();
  write(hello);
  await host.ready;
  const whenRevealed = revealWatcher(host);
  const waiting = whenRevealed();
  await settle();
  const query = sent.find(m => m.action === 'target-state');
  write({ id: query.id, nonce, ok: true, result: { shown: true, revealed: false } });
  await settle();
  write({ event: 'revealed', nonce, result: { shown: true, revealed: true, revealedAt: 5 } });
  assert.equal((await waiting).revealedAt, 5);
  // Later callers get the remembered state without another query.
  const count = sent.length;
  assert.equal((await whenRevealed()).revealedAt, 5);
  assert.equal(sent.length, count);
  host.close();
});
