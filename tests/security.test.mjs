import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sameToken } from '../extension/integrity.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

test('tokens are compared exactly', () => {
  const token = 'a1'.repeat(32);
  assert.equal(sameToken(token, token), true);
  for (const presented of [undefined, null, '', token.slice(1), token + 'x', token.toUpperCase(), ['x'], 42])
    assert.equal(sameToken(presented, token), false, String(presented));
  assert.equal(sameToken('', ''), false, 'an empty expected token never matches');
});

// The private launcher protocol is implemented twice (C# host, Node runner). Its action
// and event names must agree, so a rename on one side cannot silently break the other.
test('the launcher and the runner agree on the pipe protocol', async () => {
  const host = await readFile(join(root, 'extension', 'host', 'HostContext.Launch.cs'), 'utf8');
  const runner = await readFile(join(root, 'extension', 'installed-session.mjs'), 'utf8');
  const hostActions = new Set([...host.matchAll(/action == "([a-z-]+)"/g)].map(m => m[1]));
  const runnerActions = new Set(JSON.parse(/(\['discover'[^\]]*\])\.includes\(action\)/.exec(runner)[1].replaceAll("'", '"')));
  assert.deepEqual([...runnerActions].sort(), [...hostActions].sort());
  const hostEvents = new Set([...host.matchAll(/PushEvent\("([a-z-]+)"/g)].map(m => m[1]));
  const runnerEvents = new Set(JSON.parse(/eventNames = new Set\((\[[^\]]*\])\)/.exec(runner)[1].replaceAll("'", '"')));
  assert.deepEqual([...runnerEvents].sort(), [...hostEvents].sort());
  assert.match(host, /hello\.Add\("revealEvents", true\)/);
});
