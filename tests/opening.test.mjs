import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { readPageScript } from '../extension/script-parts.mjs';
import mediaPlayback from '../media-playback.js';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const animation = await readPageScript(packageRoot, 'animation.js');

test('the opening claims its already preparing native scene without another engine or decode', async () => {
  const calls = [];
  const owner = {document:{createElement:()=>({dataset:{},remove(){}})}};
  const host = mediaPlayback.createMediaHost(owner,{scene:{
    nativeFrame(){},windowCover:true,
    createNativePlayer({options}){
      assert.equal(options.windowCover,true);
      calls.push('create');
      return {resize(){},prepare:async()=>{calls.push('prepare');},dispose(){calls.push('dispose');}};
    }
  }});
  const images={scene:{identity:'a',manifest:{rendererProfile:'wallpaper-engine-native-v1'}}};
  host.preloadScene(images);
  host.preloadScene(images);
  assert.deepEqual(calls,['create','prepare']);
  const node=host.create({...images,artwork:'poster'});
  host.mount(node);host.start(node);
  assert.deepEqual(calls,['create','prepare']);
  host.dispose();
  assert.deepEqual(calls,['create','prepare','dispose']);
});

test('PNG header geometry permits line layout before browser decode, without changing the final fit', async () => {
  const body=animation.slice(animation.indexOf('let fittedRect ='),animation.indexOf('if (window.ResizeObserver) new window.ResizeObserver(fitBackground)'));
  const fit=new Function('scene','art','canvas','motionCanvas','backgroundFit','sizeLineCanvases',
    'const services={setup:{motionCanvas}};'+body+'\nreturn (hint)=>{artworkSize=hint;fitBackground();return fittedRect;};');
  const art={style:{},naturalWidth:0,naturalHeight:0};
  const layout=fit({clientWidth:1000,clientHeight:720},art,{style:{}},{style:{}},'cover',()=>false);
  assert.equal(layout(null),null);
  const rect=layout({width:3840,height:2160});
  assert.deepEqual([rect.w,rect.h],[1280,720]);
  art.naturalWidth=3840;art.naturalHeight=2160;
  assert.equal(layout(null),rect);
  art.naturalWidth=2160;
  assert.equal(layout({width:3840,height:2160}).h,1000);
});

// The opening's length is fixed by the owner: 6.92 s at standard speed.
test('the opening timeline stays 6920 ms long', () => {
  assert.match(animation, /^\s*const duration = 6920;$/m);
  const ends = [...animation.matchAll(/offset:\s*([\d.]+)\s*\/\s*\(duration \/ 1000\)/g)].map(m => Number(m[1]));
  assert.ok(ends.length > 5, 'closing keyframes are expressed against the duration');
  for (const at of ends) assert.ok(at > 0 && at < 6.92, `keyframe at ${at} s is inside the opening`);
  assert.match(animation, /const collapseStart = 5\.92;/);
});

test('the mark dissolves into the first lines instead of cutting to them', async () => {
  const dissolve = Number(/const introDissolve = (\d+);/.exec(animation)?.[1]);
  assert.ok(dissolve >= 150 && dissolve <= 400, `the dissolve is a short transition (${dissolve} ms)`);
  // Planned on the compositor from the line start; the lines' own timeline is not moved.
  assert.match(animation, /services\.setup\.introFade = dissolveAnimation\(\);\s*services\.setup\.introFade\.startTime = Math\.max\(now, services\.setup\.plannedStart\);/);
  assert.doesNotMatch(animation, /duration: 1, fill: 'forwards'/, 'no one-millisecond cut');
  // The end of the intro keeps the mark's layer until its fade has run.
  assert.match(animation, /const planned = services\.setup\.plannedStart;\s*hideIntro\(true\);/);
  assert.match(animation, /fade\.finished\.then\(done/);
  // The layer never hides the scene from the compositor while the mark stands still.
  const css = await readFile(new URL('../style.css', import.meta.url), 'utf8');
  assert.match(/\.brand-intro \{[^}]*\}/.exec(css)?.[0] || '', /opacity: 0\.999;/);
  assert.match(animation, /\{ opacity: 0\.999 \}, \{ opacity: 0 \}/);
  // The line worker presents frames before a planned start, so it is in step when they move.
  const worker = await readFile(new URL('../animation-worker.js', import.meta.url), 'utf8');
  assert.match(worker, /if \(elapsed === 0\) frameReady = false;/);
});

test('the coloured poster closes with the scene while the background has its own surface', async () => {
  const html = await readFile(new URL('../index.template.html', import.meta.url), 'utf8');
  assert.match(html, /class="scene"[^>]*>\s*<img class="artwork"/);
  assert.match(animation, /scene\.animate\(closingFrames, closingOptions\)/);
  assert.match(animation, /art\.animate\(ramp\(3\.1, 0\.24\), options\)/);
  assert.match(animation, /mediaHost\.mount\(mediaNode\);\s*mediaHost\.start\(mediaNode\);/);
  assert.doesNotMatch(animation, /art\.before\(mediaNode\)|clearPoster\(|send\('backdrop/);
});

test('a failed or replaced background cannot reveal an unconfirmed frame', async () => {
  const frames = [];
  class ImageNode extends EventTarget {
    dataset = {};
    attributes = new Set();
    naturalWidth = 20;
    setAttribute(key) { this.attributes.add(key); }
    removeAttribute(key) { this.attributes.delete(key); }
    remove() {}
  }
  const owner = {
    URL,
    document: { createElement: () => new ImageNode() },
    requestAnimationFrame: callback => frames.push(callback)
  };
  const host = mediaPlayback.createMediaHost(owner);
  const image = host.create({ motionKind: 'image', motionUrl: 'blob:first' });
  const ready = () => image.attributes.has('data-background-ready');
  async function present() {
    while (frames.length) frames.shift()();
    await Promise.resolve();
  }
  host.start(image);
  image.dispatchEvent(new Event('load'));
  host.replaceSource(image, 'blob:second', 'image');
  await present();
  assert.equal(ready(), false, 'a pending frame from the old source was discarded');
  image.dispatchEvent(new Event('load'));
  assert.equal(ready(), false);
  await present();
  assert.equal(ready(), true);
  image.dispatchEvent(new Event('error'));
  assert.equal(ready(), false, 'the background poster shows again on failure');
  host.dispose();
});

// ChatGPT 26.1117 hides every direct child of <body> except its own startup loader while it
// starts (`body[data-desktop-starting] > :not(.startup-loader) { opacity: 0 }`), often until
// the opening has reached its collapse. The opening's body-level layers must set their own
// paint, or the line art and the colouring play unseen behind ChatGPT's loader.
test('the opening layers stay painted while ChatGPT hides its starting page', async () => {
  const renderer = await readFile(new URL('../extension/renderer.mjs', import.meta.url), 'utf8');
  assert.match(renderer, /setProperty\('opacity', '1', 'important'\)/);
  assert.match(renderer, /setProperty\('pointer-events', 'auto', 'important'\)/);
  const appended = [...renderer.matchAll(/document\.body\.(?:appendChild|append)\(([^)]*\)?)\)/g)].map(m => m[1]);
  assert.ok(appended.length >= 3, 'overlay, startup cover and settings notice');
  for (const node of appended) assert.match(node, /^keepPainted\(/, `${node} is added to <body> unprotected`);
});
