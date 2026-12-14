import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPage, localSocket, pageTarget } from '../extension/cdp.mjs';

const page = url => ({ type: 'page', url });

test('only the main window page is a target', () => {
  assert.equal(pageTarget(page('app://-/index.html')), true);
  assert.equal(pageTarget(page('app://-/index.html?initialRoute=%2Fc%2F123')), true);
  for (const route of ['/avatar', '/quick-chat', '/detached/1', '/mini', '/popover', '/notification'])
    assert.equal(pageTarget(page('app://-/index.html?initialRoute=' + encodeURIComponent(route))), false, route);
});

test('other targets and malformed URLs are ignored', () => {
  assert.equal(pageTarget({ type: 'service_worker', url: 'app://-/index.html' }), false);
  assert.equal(pageTarget(page('app://-/other.html')), false);
  assert.equal(pageTarget(page('https://-/index.html')), false);
  assert.equal(pageTarget(page('devtools://devtools/bundled/inspector.html')), false);
  assert.equal(pageTarget(page('not a url')), false);
});

test('a custom page description can be supplied', () => {
  const dsh = { protocol: 'dsh-app:', host: 'app', path: '/', excludeRoutes: '' };
  assert.equal(isPage(page('dsh-app://app/'), dsh), true);
  assert.equal(isPage(page('app://-/index.html'), dsh), false);
});

test('pageTarget works as an array callback', () => {
  // Regression: a second `page` parameter once received the array index here.
  const list = [
    page('app://-/index.html?initialRoute=%2Favatar-overlay'),
    page('app://-/detached-window.html?initialRoute=%2Fdetached-window'),
    page('app://-/index.html')
  ];
  assert.equal(list.find(pageTarget), list[2]);
  assert.deepEqual(list.filter(pageTarget), [list[2]]);
});

test('debugger sockets must be loopback page sockets on the expected port', () => {
  assert.equal(localSocket('ws://127.0.0.1:9333/devtools/page/AB', 9333), 'ws://127.0.0.1:9333/devtools/page/AB');
  for (const url of [
    'ws://127.0.0.1:9334/devtools/page/AB',
    'ws://localhost:9333/devtools/page/AB',
    'ws://0.0.0.0:9333/devtools/page/AB',
    'wss://127.0.0.1:9333/devtools/page/AB',
    'ws://127.0.0.1:9333/devtools/browser/AB',
    'ws://user:pw@127.0.0.1:9333/devtools/page/AB'
  ])
    assert.throws(() => localSocket(url, 9333), undefined, url);
});
