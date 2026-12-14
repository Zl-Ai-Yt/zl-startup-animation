import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createSceneResourceBridge } from '../extension/scene-resource-bridge.mjs';
import { earlySkinSource } from '../extension/early-skin.mjs';

// Signing out reloads ChatGPT's page. These cover the three things that made it look
// broken: the original-engine scene was closed and restarted (background still, its
// music cut and restarted), and the new document painted bare before the background.

function fakeStream() {
  return {
    closes: 0,
    stops: 0,
    async close() {
      this.closes++;
    },
    async stop() {
      this.stops++;
    },
    cue() {},
    async frame() {
      return Buffer.alloc(0);
    }
  };
}
const nativeSelection = (revision = 1, selectionId = '00000000-0000-4000-8000-000000000042') => ({
  selectionId,
  revision,
  scene: {
    nativeSource: 'C:\\pkg\\Windows\\media-library\\items\\' + selectionId + '\\original.pkg',
    manifest: { rendererProfile: 'wallpaper-engine-native-v1', assets: [] }
  }
});
function bridgeWithStreams(options = {}) {
  const streams = [];
  const bridge = createSceneResourceBridge({
    store: {},
    sessionId: '0123abcd',
    nativeStream: () => {
      const stream = fakeStream();
      streams.push(stream);
      return stream;
    },
    ...options
  });
  return { bridge, streams };
}

test('a reloaded page keeps the running original scene for the same selection', async () => {
  const { bridge, streams } = bridgeWithStreams();
  const first = bridge.select(nativeSelection(1));
  const again = bridge.select(nativeSelection(1));
  assert.deepEqual(again, first, 'the replacement page gets the same descriptor');
  assert.equal(streams.length, 1, 'no second scene session is opened');
  await delay(0);
  assert.equal(streams[0].closes, 0, 'the running scene is not closed');
  // A different selection or revision still replaces the scene.
  const changed = bridge.select(nativeSelection(2));
  await delay(0);
  assert.notEqual(changed.token, first.token);
  assert.equal(streams.length, 2);
  assert.equal(streams[0].closes, 1);
  await bridge.close();
});

test('a page that does not come back releases the scene; a returning page keeps it', async () => {
  const lost = bridgeWithStreams({ nativeGraceMs: 20 });
  lost.bridge.select(nativeSelection());
  lost.bridge.pageLost();
  await delay(80);
  assert.equal(lost.streams[0].stops, 1, 'released after the grace period');
  await lost.bridge.close();

  const back = bridgeWithStreams({ nativeGraceMs: 20 });
  back.bridge.select(nativeSelection());
  back.bridge.pageLost();
  const client = {
    closed: false,
    targetId: 'page',
    on: () => () => {},
    call: async method => (method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'main' } } } : {})
  };
  // The fake page has no execution context, so attaching fails after it has begun.
  await back.bridge.attach(client).catch(() => {});
  await delay(80);
  assert.equal(back.streams[0].stops, 0, 'a page that attaches in time keeps the scene');
  await back.bridge.close();
});

function fakePage(path = '/index.html') {
  const attributes = new Map(),
    properties = new Map(),
    children = [];
  const root = {
    getAttribute: key => (attributes.has(key) ? attributes.get(key) : null),
    setAttribute: (key, value) => attributes.set(key, value),
    removeAttribute: key => attributes.delete(key),
    style: {
      getPropertyValue: key => properties.get(key)?.[0] ?? '',
      getPropertyPriority: key => properties.get(key)?.[1] ?? '',
      setProperty: (key, value, priority = '') => properties.set(key, [value, priority])
    },
    append: node => children.push(node)
  };
  const window = {};
  window.top = window;
  const document = { documentElement: root, createElement: () => ({ id: '', textContent: '' }) };
  const location = { protocol: 'app:', hostname: '-', pathname: path };
  return { window, document, location, attributes, properties, children };
}
const skinConfig = {
  image: 'app://fs/@fs/C:/pkg/Windows/media-library/items/x/poster-native-x.png',
  wash: 0.35,
  fit: 'cover',
  css: 'html[data-zl-prelude-windows-skin] body{background-image:var(--zl-prelude-windows-wallpaper)}',
  placeholder: 'data:image/png;base64,iVBORw0KGgo=',
  protocol: 'app:',
  host: '-',
  path: '/index.html'
};
function runEarlySkin(page, config = skinConfig) {
  return new Function('window', 'document', 'location', 'MutationObserver', 'return ' + earlySkinSource(config))(
    page.window,
    page.document,
    page.location,
    class {}
  );
}

test('a new main-page document starts with the wallpaper and a blurred placeholder', () => {
  const page = fakePage();
  assert.equal(runEarlySkin(page), true);
  assert.equal(page.attributes.get('data-zl-prelude-windows-skin'), '');
  assert.equal(page.attributes.get('data-zl-prelude-windows-early'), '');
  assert.equal(page.properties.get('--zl-prelude-windows-wallpaper')[0], `url(${JSON.stringify(skinConfig.image)})`);
  assert.equal(page.properties.get('--zl-prelude-windows-wash')[0], '0.35');
  const style = page.children[0];
  assert.equal(style.id, 'zl-prelude-windows-early-skin');
  assert.ok(style.textContent.startsWith(skinConfig.css));
  assert.match(style.textContent, /::before\{[^}]*data:image\/png;base64,iVBORw0KGgo=[^}]*blur\(/);
  // What the document had before, for the renderer to restore when the skin is disposed.
  assert.deepEqual(page.window.__zlPreludeWindowsEarlySkin.original, {
    attribute: null,
    properties: [
      ['--zl-prelude-windows-wallpaper', '', ''],
      ['--zl-prelude-windows-wash', '', ''],
      ['--zl-prelude-windows-fit', '', '']
    ]
  });
});

test('the early skin stays off other pages and off a page that already has the layer', () => {
  const other = fakePage('/quick-chat.html');
  assert.equal(runEarlySkin(other), false);
  assert.equal(other.attributes.size + other.properties.size + other.children.length, 0);
  const installed = fakePage();
  installed.window.__zlPreludeWindowsExtension = {};
  assert.equal(runEarlySkin(installed), false);
  const unsafe = fakePage();
  runEarlySkin(unsafe, { ...skinConfig, placeholder: 'javascript:alert(1)' });
  assert.doesNotMatch(unsafe.children[0].textContent, /::before/, 'only inline images become a placeholder');
});

test('the runtime registers the early skin and parks the scene when its page goes', async () => {
  const runtime = await readFile(new URL('../extension/library-runtime.mjs', import.meta.url), 'utf8');
  assert.match(runtime, /sceneResources\.pageLost\(\)/);
  assert.match(runtime, /Page\.addScriptToEvaluateOnNewDocument', \{ source: skin \}/);
  assert.match(runtime, /refreshEarlySkin\(client\)[^\n]*\n\s*return result;/, 'after every successful install');
});

test('the renderer takes over from the early skin and restores what the page had', async () => {
  const renderer = await readFile(new URL('../extension/renderer.mjs', import.meta.url), 'utf8');
  assert.match(renderer, /const originalAttribute = earlyOriginal \? earlyOriginal\.attribute/);
  assert.match(renderer, /earlyOriginal\s*\?\s*\(earlyOriginal\.properties/);
  assert.match(renderer, /await poster\.decode\(\);[\s\S]{0,120}revealRestoredPoster\(\)/, 'the placeholder stays until the poster is decoded');
  assert.match(renderer, /data-zl-prelude-windows-early-ready[\s\S]{0,130}setTimeout\(dropEarlySkin/, 'fade the decoded texture in before removing the placeholder');
  const dispose = renderer.slice(renderer.indexOf('function dispose()'), renderer.indexOf('function background('));
  assert.match(dispose, /dropEarlySkin\(\)/);
});

test('the replacement background keeps its placeholder during decode, fades it in two frames, and cancels safely', async () => {
  const { installRenderer } = await import('../extension/renderer.mjs');
  const attrs = new Map([['data-zl-prelude-windows-early',''],['data-zl-prelude-windows-skin','']]), css = new Map();
  const frames = new Map(), timers = new Map(), order = [];
  let id = 0, decoded;
  const style = {
    getPropertyValue: k=>css.get(k)||'', getPropertyPriority:()=>'', setProperty:(k,v)=>css.set(k,v),
    removeProperty:k=>css.delete(k)
  };
  const root = {
    style, getAttribute:k=>attrs.get(k)??null, hasAttribute:k=>attrs.has(k),
    setAttribute:(k,v)=>attrs.set(k,v), removeAttribute:k=>attrs.delete(k),
    toggleAttribute(k,on){if(on)attrs.set(k,'');else attrs.delete(k);}
  };
  const document={
    documentElement:root, body:{}, head:{appendChild(node){node.isConnected=true;}},
    addEventListener(){},removeEventListener(){},createElement(){return {remove(){}};}
  };
  const window={
    addEventListener(){},removeEventListener(){},matchMedia:()=>({matches:false}),
    __zlPreludeWindowsEarlySkin:{applied:true, fadeMs:150,original:{attribute:null,properties:[]},style:{remove(){order.push('remove');}}}
  };
  window.top=window;
  const raf=fn=>{frames.set(++id,fn);return id;};
  const timeout=(fn,ms)=>{timers.set(++id,{fn,ms});return id;};
  const run=new Function('window','document','Image','requestAnimationFrame','cancelAnimationFrame','setTimeout','clearTimeout',
    'return ('+installRenderer+')');
  const install=run(window,document,class{decode(){return new Promise(resolve=>decoded=resolve);}},raf,key=>frames.delete(key),timeout,key=>timers.delete(key));
  const host={
    allowsMotion:()=>true,status:()=>null,create(){order.push('create');return {};},mount(){order.push('mount');},
    handoff(){order.push('handoff');},releaseUnclaimed(){},dispose(){}
  };
  install({ applyOnly:true, skin:'', sharedSettings:{
    images:{_libraryManaged:true,artwork:'data:image/png;base64,iVBORw0KGgo=',motionUrl:'blob:preview'}
  }},null,()=>host);
  assert.ok(attrs.has('data-zl-prelude-windows-early'));
  assert.equal(frames.size,0);
  assert.deepEqual(order,[]);
  decoded();await Promise.resolve();
  assert.deepEqual(order,['create','mount','handoff']);
  assert.ok(window.__zlPreludeWindowsExtension.status().completed);
  function frame() {
    const [key,fn]=frames.entries().next().value;frames.delete(key);fn();
  }
  frame();assert.ok(!attrs.has('data-zl-prelude-windows-early-ready'));
  frame();assert.ok(attrs.has('data-zl-prelude-windows-early-ready'));
  const [key,{fn,ms}]=timers.entries().next().value;
  assert.equal(ms,184);
  timers.delete(key);fn();
  assert.ok(!attrs.has('data-zl-prelude-windows-early'));
  assert.ok(attrs.has('data-zl-prelude-windows-skin'),'the regular wallpaper remains after the fade');
  assert.deepEqual(order,['create','mount','handoff','remove']);
  window.__zlPreludeWindowsExtension.dispose();
  assert.equal(timers.size+frames.size,0);
});
