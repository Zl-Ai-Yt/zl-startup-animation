import { test } from 'node:test';
import { testOutput } from './test-output.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { nativePointer } from '../extension/native-pointer.mjs';
import { createLibraryStore } from '../extension/media-library.mjs';
import { adaptInteractions, catalogVersion, detectInteractions, detectStoredInteractions, interactionMode, pointerProperties, shaderUsesPointer, summarizeInteractions } from '../extension/scene-interactions.mjs';
import { inspectNativePackage, inspectNativeFile, nativeManifest, writeNativePackage } from '../extension/native-wallpaper.mjs';
import { writeSceneZip, SCENE_PORTABLE_MIME } from '../extension/scene-package.mjs';
import { encodePng } from '../extension/scene-assets.mjs';

const camera = { orthogonalprojection: { width: 320, height: 180 } };
const script = "export function update(v){/* input.cursorScreenPosition */v.x=input.cursorWorldPosition.x;return v;}";
function fixture(objects) {
  const scene = { general: camera, objects };
  return { scene, canvas: camera.orthogonalprojection, files: new Map([['scene.json',Buffer.from(JSON.stringify(scene))]]) };
}
test('bracket input, button selection and a rotated solid drag target use the author callbacks', () => {
  const info = fixture([{
    image:'models/util/solidlayer.json',size:'80 20',angles:'0 0 1.5707963267948966',
    origin:{script:[
      '// input.cursorRightDown', 'let example = "input.cursorMiddleDown";',
      'export function update(v){return input["cursorLeftDown"] ? input?.cursorWorldPosition.x : v;}',
      'export function cursorDown(e){log.push(["down",e.localPosition.x]);}',
      'export function cursorMove(e){log.push(["move",e.worldPosition.x]);}',
      'export function cursorUp(e){log.push(["up",e.worldPosition.x]);}',
      'export function cursorClick(e){log.push(["click",e.worldPosition.x]);}'
    ].join('\n')}
  }]);
  const ids=detectInteractions(info).filter(e=>e.available).map(e=>e.id);
  assert.deepEqual(ids,['position:0','button:0','events:0']);
  assert.equal(adaptInteractions(info,ids,{}),true);
  const code=info.scene.objects[0].origin.script;
  assert.match(code,/input.cursorMiddleDown/);
  assert.doesNotMatch(code,/input\["cursorLeftDown"\]/);
  // Execute only the fixed synthetic fixture above, never an imported script.
  class Vec3 { constructor(x,y,z){Object.assign(this,{x,y,z});} }
  const prop={}, log=[], layer={visible:true,origin:{x:160,y:90},scale:{x:1,y:1}};
  const update=new Function('engine','thisLayer','Vec3','log','input',code.replaceAll('export function','function')+'\nreturn update;')(
    {userProperties:prop},layer,Vec3,log,{});
  const cx=Math.round(65535/2),cy=Math.round(65535/3);
  Object.assign(prop,{zlppointeron:1,zlppointerpress:1,zlppointerpx:cx,zlppointerpy:cy,
    zlppointerx:cx,zlppointery:cy,zlppointerdown:1,zlppointerclick:0});
  assert.ok(Math.abs(update(10)-160)<.01);
  assert.ok(Math.abs(log[0][1]-70)<.01);
  prop.zlppointerx=65535;update(10);prop.zlppointerdown=0;
  assert.equal(update(10),10);
  assert.deepEqual(log.map(e=>e[0]),['down','move','move','up']);
  Object.assign(prop,{zlppointerpress:2,zlppointerclick:1,zlppointercx:cx,zlppointercy:cy});
  update(10);update(10);
  assert.deepEqual(log.slice(4).map(e=>e[0]),['down','up','click']);
});

test('group offsets and edge anchors use local coordinates, shortcut actions remain disabled', () => {
  const item={parent:3,alignment:'top',size:'40 30',image:'models/util/solidlayer.json',
    origin:{script:'export function cursorClick(e){log.push(e.localPosition.y);}'}};
  const info=fixture([{id:3},item,{...item,origin:{script:'export function cursorClick(e){engine.openUserShortcut("test");}'}}]);
  assert.deepEqual(detectInteractions(info).map(e=>e.available),[true,false]);
  adaptInteractions(info,['events:1','events:2'],{});
  const prop={zlppointeron:1,zlppointerpress:0,zlppointerclick:1,zlppointercx:32768,zlppointercy:32768};
  const group={origin:{x:140,y:60},scale:{x:2,y:2},visible:true}, log=[];
  const layer={getParent:()=>group,origin:{x:10,y:25},scale:{x:1,y:1},visible:true};
  const update=new Function('engine','thisLayer','Vec3','log',item.origin.script.replaceAll('export function','function')+'\nreturn update;')(
    {userProperties:prop},layer,class {constructor(x,y){Object.assign(this,{x,y});}},log);
  update();assert.ok(Math.abs(log[0]-20)<.01);
  group.visible=false;prop.zlppointerclick++;update();assert.equal(log.length,1);
});

test('disk inspection and full inspection agree, retaining exact texture bytes through a streamed rewrite', async () => {
  const dir=await mkdtemp(join(testOutput,'index-')),source=join(dir,'in.pkg'),copy=join(dir,'out.pkg');
  const files=fixture([{image:'Models/Layer.json',effects:[{file:'effects\\cursorripple\\effect.json'}]}]).files;
  files.set('models/layer.json',Buffer.from('{"material":"materials/ink.json"}'));
  files.set('materials/ink.json',Buffer.from('{"passes":[{"shader":"ink"}]}'));
  files.set('shaders/ink.frag',Buffer.from('uniform vec2 g_PointerPosition; void main(){vec2 uv=g_PointerPosition;}'));
  files.set('texture.tex',Buffer.alloc((3<<20)+177,83));
  for(let i=0;i<900;i++) files.set('data/'+String(i).padStart(80,'0'),Buffer.from([i%255]));
  await writeNativePackage(source,files);
  const indexed=await inspectNativeFile(source), expected=detectInteractions(inspectNativePackage(await readFile(source)));
  assert.deepEqual(expected.map(e=>e.kind),['shader','ripple']);
  assert.deepEqual(detectInteractions(indexed),expected);
  assert.deepEqual(await detectStoredInteractions(source),expected);
  assert.equal(Buffer.isBuffer(indexed.files.get('texture.tex')),false);
  indexed.files.set('scene.json',Buffer.from(JSON.stringify({...indexed.scene,modified:true})));
  await writeNativePackage(copy,indexed.files,source);
  const restored=inspectNativePackage(await readFile(copy));
  assert.equal(restored.scene.modified,true);
  assert.deepEqual(restored.files.get('texture.tex'),files.get('texture.tex'));
  assert.deepEqual(restored.files.get('data/'+String(899).padStart(80,'0')),files.get('data/'+String(899).padStart(80,'0')));
  const truncated=join(dir,'short.pkg');
  await writeFile(truncated,(await readFile(source)).subarray(0,-1));
  await assert.rejects(inspectNativeFile(truncated),e=>e.code==='PKG_CORRUPT');
});

test('discovery uses executable references, layer-specific control points and actual callback geometry', () => {
  const info = fixture([
    { name:'clock', origin:{script:"// input.cursorWorldPosition\nconst sample='input.cursorScreenPosition';"} },
    { name:'sprite', origin:{script} },
    { name:'button', solid:true, image:'models/button.json', size:'20 30', origin:{script:'export function cursorClick(e){}'} },
    { name:'child', parent:3, origin:{script:'export function cursorDown(e){}'} },
    { name:'trail', particle:'particles/test.json', origin:'160 90 0' },
    { name:'plain', particle:'particles/still.json', origin:'160 90 0' }
  ]);
  const preset = Buffer.from(JSON.stringify({controlpoint:[{id:0,flags:1},{id:1,flags:0}],emitter:[{name:'sphererandom'}],renderer:[{name:'rope'}]}));
  info.files.set('particles/test.json',preset);
  info.files.set('particles/still.json',Buffer.from('{}'));
  assert.deepEqual(detectInteractions(info).map(e=>[e.id,e.available]),[
    ['position:1',true],['events:2',true],['events:3',false],['particle:4',true]
  ]);
  const entries = detectInteractions(info);
  assert.deepEqual(summarizeInteractions(entries), { nativeAdapted: 3, unavailable: 1 });
  assert.match(entries.find(e=>e.id==='events:3').reason,/按下、松开和拖动/);
  assert.equal(interactionMode({ kind: 'ripple', available: true }), 'unavailable');
  assert.equal(interactionMode({ kind: 'ripple', available: false }), 'unavailable');
  assert.ok(adaptInteractions(info,['position:1','particle:4'],{}));
  assert.equal(info.files.get('particles/test.json'),preset);
  assert.deepEqual(info.scene.objects[5],{name:'plain',particle:'particles/still.json',origin:'160 90 0'});
  assert.match(info.scene.objects[1].origin.script,/\/\* input.cursorScreenPosition \*\//);
  assert.match(info.scene.objects[1].origin.script,/engine\.userProperties\./);
  assert.equal(info.scene.objects[2].origin.script,'export function cursorClick(e){}');
  assert.ok(info.scene.objects[4].instanceoverride.controlpoint1.script);
  assert.equal(pointerProperties({zlppointerx:{value:45}}).zlppointerx.value,45);
});

// What an author built for the mouse is listed even where it cannot be passed on: an author's
// own effect that reads the pointer, child particles that follow it, camera parallax behind a
// scene option. An invisible tracking point gets a note, so its switch is no surprise.
test('authors\' mouse shaders, mouse-following child particles, optional parallax and invisible tracking points', async () => {
  const scene = {
    general: { ...camera, cameraparallax: { user: 'parallax', value: false }, cameraparallaxmouseinfluence: 0.5 },
    objects: [
      { id: 10, name: 'cursor', image: 'models/util/composelayer.json', config: { passthrough: true }, size: '4 4',
        origin: { script: 'export function update(v){return input.cursorWorldPosition;}' },
        visible: { script: 'export function update(v){return v;}\nexport function cursorMove(e){}' } },
      { id: 11, name: 'zzz', origin: { script: "export function update(v){v.x=thisScene.getLayer('cursor').origin.x;return v;}" } },
      { id: 12, name: 'glow', image: 'models/glow.json', effects: [{ file: 'effects/workshop/1/glow/effect.json' }] },
      { id: 13, name: 'template', image: 'models/t.json', effects: [{ file: 'effects/workshop/1/plain/effect.json' }] },
      { id: 14, name: 'sparks', particle: 'particles/parent.json', origin: '160 90 0' },
      { id: 15, name: 'sprite', image: 'models/s.json', size: '64 64', origin: { script } }
    ]
  };
  const files = new Map([
    ['scene.json', Buffer.from(JSON.stringify(scene))],
    ['effects/workshop/1/glow/effect.json', Buffer.from(JSON.stringify({ passes: [{ material: 'materials/workshop/1/glow.json' }] }))],
    ['materials/workshop/1/glow.json', Buffer.from(JSON.stringify({ passes: [{ shader: 'workshop/1/glow' }] }))],
    ['shaders/workshop/1/glow.frag', Buffer.from('uniform vec2 g_PointerPosition; // pointer\nvoid main(){ gl_FragColor = vec4(g_PointerPosition, 0, 1); }')],
    ['effects/workshop/1/plain/effect.json', Buffer.from(JSON.stringify({ passes: [{ material: 'materials/workshop/1/plain.json' }] }))],
    ['materials/workshop/1/plain.json', Buffer.from(JSON.stringify({ passes: [{ shader: 'workshop/1/plain' }] }))],
    ['shaders/workshop/1/plain.frag', Buffer.from('uniform vec2 g_PointerPosition;\n/* g_PointerPosition */ void main(){ gl_FragColor = vec4(1); }')],
    ['particles/parent.json', Buffer.from(JSON.stringify({ controlpoint: [{ id: 0, flags: 0 }], children: [{ name: 'particles/child.json' }] }))],
    ['particles/child.json', Buffer.from(JSON.stringify({ controlpoint: [{ id: 1, flags: 1 }] }))]
  ]);
  assert.equal(shaderUsesPointer('uniform vec2 g_PointerPosition; // {"material":"p"}\nvoid main(){}'), false, 'a declaration alone');
  assert.equal(shaderUsesPointer('uniform vec2 g_PointerPosition;\nvoid main(){ float d = distance(v_TexCoord, g_PointerPosition); }'), true);
  const check = entries => {
    const byId = Object.fromEntries(entries.map(e => [e.id, e]));
    assert.deepEqual(Object.keys(byId).sort(),
      ['events:0', 'parallax:0', 'particle:4', 'position:0', 'position:5', 'shader:2:0'].sort(),
      'the template that only declares the pointer is not listed');
    assert.equal(byId['shader:2:0'].label, '鼠标特效（作者自制）');
    assert.equal(byId['shader:2:0'].available, false);
    assert.match(byId['particle:4'].reason, /子粒子/);
    assert.match(byId['parallax:0'].reason, /场景选项/);
    assert.ok(entries.filter(e => !e.available).every(e => e.reason), 'every unsupported item says why');
    assert.match(byId['position:0'].note, /看不见/);
    assert.match(byId['position:0'].note, /「zzz」/);
    assert.match(byId['position:0'].note, /「移动」目前不支持/);
    assert.equal(byId['position:5'].note, undefined, 'a layer with a picture of its own gets no note');
  };
  check(detectInteractions({ scene, files }));
  // The same from a stored package, which reads only what detection needs.
  const output = testOutput;
  await mkdir(output, { recursive: true });
  const path = join(await mkdtemp(join(output, 'interaction-scan-')), 'scene.pkg');
  await writeNativePackage(path, files);
  check(await detectStoredInteractions(path));
});

test('import, save and reload per-wallpaper choices without project.json, including an invalidated interaction catalog', async () => {
  const output = testOutput;
  await mkdir(output,{recursive:true});
  const root = await mkdtemp(join(output,'interaction-library-'));
  const db = createLibraryStore(root);
  async function add(name, objects) {
    const files = fixture(objects).files, path = join(root,name+'.pkg');
    await writeNativePackage(path,files);
    const pkg = await readFile(path), info = inspectNativePackage(pkg);
    const cover = await encodePng(32,18,Buffer.alloc(32*18*4,255));
    const hash = createHash('sha256').update(pkg).digest('hex');
    const manifest = nativeManifest(info,hash,name,cover);
    const zip = await writeSceneZip(new Map([['manifest.json',Buffer.from(JSON.stringify(manifest))],
      ['original.pkg',pkg],['textures/cover.png',cover]]));
    const {id} = await db.upload(Readable.from([zip]),{name:name+'.zl-prelude-windows-scene',mime:SCENE_PORTABLE_MIME,length:zip.length});
    const reports = [];
    const prepared = await db.prepareScene(id, { onInteractions: report => reports.push(report) });
    assert.deepEqual(reports.at(-1), prepared.interactionReport);
    await db.finishImport(id,{artwork:'data:image/png;base64,'+cover.toString('base64'),contours:[[[0,0],[1,1]]]});
    return {id,count:prepared.interactionCount};
  }
  const sprite = await add('sprite',[{origin:{script}}, {origin:{script}}]), sky = await add('sky',[{origin:'40 50 0'}]);
  assert.equal(sprite.count,2);
  assert.equal(sky.count,0);
  const state = await db.getSceneProperties(sprite.id);
  assert.equal(state.definitions,null);
  assert.deepEqual(state.interactionReport, { nativeAdapted: 2, unavailable: 0 });
  assert.ok(state.interactions.every(effect => effect.mode === 'native-adapted'));
  assert.deepEqual(state.selectedInteractions,[]);
  await db.updateState({fixedId:sprite.id});
  await db.updateSceneProperties(sprite.id,{sceneRevision:(await db.getSceneProperties(sprite.id)).sceneRevision,interactions:['position:0']});
  const reopened = createLibraryStore(root);
  const path = join(root,'Windows','media-library','items',sprite.id,'scene','interactions.json');
  await rename(path,join(root,'old-catalog.json'));
  assert.deepEqual((await reopened.getSceneProperties(sprite.id)).selectedInteractions,['position:0']);
  assert.deepEqual((await reopened.prepareSelection({id:sprite.id})).scene.interactions,['position:0']);
  assert.equal((await reopened.prepareSelection()).scene.manifest.pointerInteractions, true);
  const playback = (await reopened.getState()).scenePlayback;
  await reopened.updateState({scenePlayback:{...playback,sceneScripts:false}});
  assert.equal((await reopened.prepareSelection({id:sprite.id})).scene.manifest.pointerInteractions, false);
  await reopened.updateState({scenePlayback:playback,mode:'rotation',order:'ordered'});
  assert.equal((await reopened.prepareSelection({id:sky.id})).scene.manifest.pointerInteractions, false);
  const picked = await reopened.prepareSelection({consume:true});
  assert.equal(picked.scene.manifest.pointerInteractions, picked.selectionId === sprite.id);
  await picked.rollback();
  await reopened.updateState({mode:'fixed'});
  const wave = await add('wave',[{ origin:{script}, effects:[{file:'effects/cursorripple/effect.json'}] }]);
  assert.equal(wave.count,1);
  const libraryRoot = join(root,'Windows','media-library');
  const interactionCatalog = join(libraryRoot,'items',wave.id,'scene','interactions.json');
  const previous = JSON.parse(await readFile(interactionCatalog,'utf8'));
  await writeFile(interactionCatalog,JSON.stringify({...previous,version:0,entries:previous.entries.map(e=>e.kind==='ripple'?{...e,available:true}:e)}));
  const indexPath = join(libraryRoot,'library.json');
  const saved = JSON.parse(await readFile(indexPath,'utf8'));
  saved.items.find(item=>item.id===wave.id).interactions=['ripple:0:0','position:0'];
  await writeFile(indexPath,JSON.stringify(saved));
  const rechecked = await reopened.getSceneProperties(wave.id);
  assert.deepEqual(rechecked.interactionReport,{nativeAdapted:1,unavailable:1});
  assert.deepEqual(rechecked.selectedInteractions,['position:0']);
  assert.equal(rechecked.interactions.find(e=>e.kind==='ripple').available,false);
  assert.equal(JSON.parse(await readFile(interactionCatalog,'utf8')).version,catalogVersion);
  assert.match(rechecked.interactions.find(e=>e.kind==='ripple').reason,/直接/);
  await reopened.updateState({fixedId:wave.id});
  assert.deepEqual((await reopened.prepareSelection({id:wave.id})).scene.interactions,['position:0']);
  await reopened.updateState({fixedId:sprite.id});
  await assert.rejects(reopened.updateSceneProperties(wave.id,{sceneRevision:(await db.getSceneProperties(wave.id)).sceneRevision,interactions:['ripple:0:0']}));
  await reopened.updateSceneProperties(wave.id,{interactionToggle:{id:'position:0',enabled:false}});
  assert.deepEqual((await reopened.getSceneProperties(wave.id)).selectedInteractions,[]);
  const original = fixture([{ effects:[{file:'effects/cursorripple/effect.json',visible:true}] }]);
  const frozen = JSON.stringify(original.scene);
  assert.equal(adaptInteractions(original,['ripple:0:0'],{}),false);
  assert.equal(JSON.stringify(original.scene),frozen,'the author-supplied effect stays unchanged');

  await assert.rejects(reopened.updateSceneProperties(sky.id,{sceneRevision:(await db.getSceneProperties(sky.id)).sceneRevision,interactions:['position:0']}));
  assert.deepEqual((await reopened.getSceneProperties(sky.id)).interactions,[]);
  await reopened.updateSceneProperties(sprite.id,{sceneRevision:(await db.getSceneProperties(sprite.id)).sceneRevision,interactions:[]});
  assert.deepEqual((await db.prepareSelection({id:sprite.id})).scene.interactions,[]);
  await reopened.updateSceneProperties(sprite.id,{sceneRevision:(await db.getSceneProperties(sprite.id)).sceneRevision,interactions:null});
  assert.equal((await db.getSceneProperties(sprite.id)).customInteractions,false);
  await Promise.all([
    db.updateSceneProperties(sprite.id,{interactionToggle:{id:'position:0',enabled:true}}),
    reopened.updateSceneProperties(sprite.id,{interactionToggle:{id:'position:1',enabled:true}})
  ]);
  assert.deepEqual((await reopened.getSceneProperties(sprite.id)).selectedInteractions,['position:0','position:1']);
  await reopened.updateSceneProperties(sprite.id,{sceneRevision:(await db.getSceneProperties(sprite.id)).sceneRevision,interactions:[],interactionToggle:{id:'position:0',enabled:false}});
  assert.deepEqual((await db.getSceneProperties(sprite.id)).selectedInteractions,['position:1']);
  await assert.rejects(reopened.updateSceneProperties(sky.id,{interactionToggle:{id:'position:1',enabled:true}}));
  // The settings page shows same-named effects of several layers as one row: one switch, all ids.
  await db.updateSceneProperties(sprite.id,{interactionToggle:{ids:['position:0','position:1'],enabled:true}});
  assert.deepEqual((await reopened.getSceneProperties(sprite.id)).selectedInteractions,['position:0','position:1']);
  await db.updateSceneProperties(sprite.id,{interactionToggle:{ids:['position:0','position:1'],enabled:false}});
  assert.deepEqual((await reopened.getSceneProperties(sprite.id)).selectedInteractions,[]);
  await assert.rejects(db.updateSceneProperties(sprite.id,{interactionToggle:{ids:['position:0','ripple:0:0'],enabled:true}}));
  assert.deepEqual((await reopened.getSceneProperties(sprite.id)).selectedInteractions,[],'a group with an unknown id changes nothing');
  const drag = await add('drag',[{image:'models/util/solidlayer.json',size:'80 40',origin:{
    script:'export function update(v){return input.cursorLeftDown ? 1 : v;} export function cursorUp(e){}'
  }}]);
  assert.equal(drag.count,2);
  await db.updateState({fixedId:drag.id});
  assert.equal((await reopened.prepareSelection({id:drag.id})).scene.manifest.pointerPress,false);
  await db.updateSceneProperties(drag.id,{sceneRevision:(await db.getSceneProperties(drag.id)).sceneRevision,interactions:['button:0','events:0']});
  const chosen=await reopened.prepareSelection({id:drag.id});
  assert.equal(chosen.scene.manifest.pointerPress,true);
  assert.equal(chosen.images.scenePlayback.pointerClick,true);
  assert.deepEqual(chosen.scene.interactions,['button:0','events:0']);
});

test('native mouse commands coalesce motion, retain a click and stop with the preview', async () => {
  const commands = [], children = [];
  const bridge = nativePointer('C:/engine.exe','ZL-Prelude-Windows-WE-'+'a'.repeat(32),{},(exe,args) => {
    const child = new EventEmitter();
    commands.push(JSON.parse(args.at(-1).slice(5,-5)));
    children.push(child);
    return child;
  });
  const point = (u,click=false) => bridge.update({u,v:0.5,active:true,click});
  point(0);
  await wait(20);
  point(0.2);point(0.4,true);point(0.7);point(1);
  assert.equal(children.length,1);
  children[0].emit('close',0);
  await wait(95);
  assert.equal(commands[1].zlppointercx,Math.round(0.4*65535));
  children[1].emit('close',0);
  await wait(95);
  assert.equal(commands[2].zlppointerx,65535);
  children[2].emit('close',0);
  point(1);
  await wait(95);
  assert.equal(children.length,3);
  bridge.update({cancel:true});
  bridge.close();
  await wait(20);
  assert.equal(children.length,3);
});
