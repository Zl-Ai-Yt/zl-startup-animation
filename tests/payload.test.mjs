import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openingFixture } from './opening-fixture.mjs';
import { buildInjection } from '../extension/payload.mjs';
import { brandMarkFromHtml } from '../extension/startup-curtain.mjs';
import { appProfile } from '../extension/app-profile.mjs';

const root = await openingFixture();
const managed = { images: { _libraryManaged: true } };

// The injection is `(installRenderer)(JSON.parse("<payload>"),...)`.
function payloadOf(source) {
  const start = source.indexOf('JSON.parse(') + 'JSON.parse('.length;
  let end = start + 1;
  while (source[end] !== '"') end += source[end] === '\\' ? 2 : 1;
  return JSON.parse(JSON.parse(source.slice(start, end + 1)));
}

test('the brand mark is read from the opening', async () => {
  const mark = brandMarkFromHtml(await readFile(join(root, 'index.html'), 'utf8'));
  assert.match(mark, /^M[\d.]+ [\d.]+/);
  assert.doesNotMatch(mark, /[AaQqSsTt]/, 'the native cover only draws M/L/H/V/C/Z');
  assert.equal(brandMarkFromHtml('<div class="other"><path d="M0 0"/></div>'), '');
});

test('an injection without a scene is valid script with the app facts', async () => {
  const source = await buildInjection(root, { sharedSettings: managed });
  assert.doesNotThrow(() => new Function(source));
  const payload = payloadOf(source);
  assert.deepEqual(payload.app, {
    shellReadySelector: appProfile.page.shellReadySelector,
    mediaUrlPrefix: appProfile.mediaUrlPrefix
  });
  assert.ok(payload.brandMark.length > 100);
  assert.doesNotMatch(payload.html, /<script\b/i);
});

test('settings that bypass the media library are refused', async () => {
  await assert.rejects(buildInjection(root, { sharedSettings: { images: {} } }), /素材库/);
});

test('a replacement page receives the selected wallpaper without the opening assets', async () => {
  const images = { ...managed.images, artwork: 'poster', contours: [[0, 1]], contourWeights: [1] };
  const source = await buildInjection(root, { sharedSettings: { images }, applyOnly: true });
  assert.doesNotThrow(() => new Function(source));
  const payload = payloadOf(source);
  assert.equal(payload.applyOnly, true);
  assert.deepEqual(payload.sharedSettings.images, { ...managed.images, artwork: 'poster' });
  assert.deepEqual([payload.html, payload.css, payload.workerSource, payload.brandMark], ['', '', '', '']);
  assert.ok(images.contours.length, 'building the background payload preserves the original selection');
});

// Every scene the library hands over is drawn by the original engine. Anything else gets no
// player (the page keeps the poster), and no page-side engine code travels with it.
test('a scene the original engine does not draw gets no player and keeps the poster', async () => {
  const scene = {
    manifest: { version: 1, canvas: { width: 1920, height: 1080 }, assets: [] },
    assets: []
  };
  const source = await buildInjection(root, { sharedSettings: { images: { ...managed.images, scene } } });
  assert.doesNotThrow(() => new Function(source));
  assert.match(source, /,\{\},function createStartupGate\(/);
  assert.doesNotMatch(source, /function createNativeScenePlayer\(|function createSceneAssetLoader\(|sceneWorkerSource/);
  const native = await buildInjection(root, {
    sharedSettings: { images: { ...managed.images, scene: { ...scene, manifest: { ...scene.manifest, rendererProfile: 'wallpaper-engine-native-v1' } } } }
  });
  assert.match(native, /timing:\(function sceneTiming\(/);
  assert.match(native, /createNativePlayer:function createNativeScenePlayer\(/);
});

test('Windows injection hands the native factory to the media host and presents a captured frame', async () => {
  const { installRenderer } = await import('../extension/renderer.mjs');
  const images = {...managed.images, scene:{manifest:{rendererProfile:'wallpaper-engine-native-v1',
    canvas:{width:320,height:180}},assets:[]},scenePlayback:{mode:'interactive'}};
  for (const applyOnly of [false,true]) {
    const source = await buildInjection(root, {sharedSettings:{images}, applyOnly});
    const prefix = '(' + installRenderer.toString() + ')';
    assert.ok(source.startsWith(prefix));
    const { hostFactory, deps } = new Function('capture', 'return capture' + source.slice(prefix.length))(
      (payload,mount,hostFactory,deps) => ({hostFactory,deps})
    );
    const draws=[],errors=[], painted=new Map();
    const canvas={dataset:{},getContext:()=>({drawImage:bitmap=>draws.push(bitmap)}),
      setAttribute:(k,v)=>painted.set(k,v),removeAttribute:k=>painted.delete(k)};
    const owner={location:{protocol:'app:'},document:{createElement:()=>canvas},
      performance,innerWidth:320,innerHeight:180,addEventListener(){},removeEventListener(){},
      createImageBitmap:async()=>({width:320,height:180}),requestAnimationFrame:fn=>setTimeout(fn,0)};
    owner.document.defaultView=owner;
    // Installed ChatGPT receives the factory as a serialized dependency, not on window.
    assert.equal(owner.ZLPreludeWindowsNativeScene,undefined);
    const host=hostFactory(owner,{onError:(node,error)=>errors.push(error),scene:{...deps,
      createPlayer(){throw Error('browser renderer must never be chosen');},
      nativeFrame:async()=>new Blob(['native frame'])}});
    const node=host.create(images);
    host.start(node);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(draws.length,1);
    assert.equal(host.status(node).backend,'wallpaper-engine-native');
    assert.deepEqual(errors,[]);
  }
});

test('a synchronous motion failure during page replacement retains the selected poster and settles ready', async () => {
  const { installRenderer } = await import('../extension/renderer.mjs');
  const source=String(installRenderer);
  const restore=source.slice(source.indexOf('  async function restoreBackground()'),source.indexOf('  function show('));
  const trace=[];
  const run=new Function('trace',`
    const payload={sharedSettings:{images:{artwork:'selected-poster',scene:{identity:'native-scene'}}}};
    const window={matchMedia:()=>({matches:false})},root={hasAttribute:()=>true};
    const mediaHost={allowsMotion:()=>true,create:()=>{throw Error('engine unavailable');}};
    const Image=class{async decode(){}};
    const background=options=>{trace.push(options);return true;};
    const revealRestoredPoster=()=>trace.push('reveal');
    const console={warn(){},error(){}};
    let ready=false,completed=false,disposed=false,sceneFailure,wallpaperURL,selectedArtworkURL,phase;
    ${restore}
    return restoreBackground().then(()=>({ready,completed,phase,sceneFailure}));
  `);
  const result=await run(trace);
  assert.deepEqual(trace,[{image:'selected-poster',strength:42,fit:undefined,motion:'native-scene'},'reveal']);
  assert.deepEqual(result,{ready:true,completed:true,phase:'complete',
    sceneFailure:{code:'SCENE_PLAYER_UNAVAILABLE',message:'engine unavailable'}});
});
