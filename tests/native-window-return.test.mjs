import { fileURLToPath } from 'node:url';
import { readPageScript } from '../extension/script-parts.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const source = await readPageScript(packageRoot, 'tools/library-settings.js');
const previewCode = source.slice(source.indexOf(source.includes('  function optionsPoster(') ? '  function optionsPoster(' : '  function disposeOptionsPreview('), source.indexOf('  function applyOptions('));
const nativeCode = source.slice(source.indexOf('  function showNativeClose('), source.indexOf("  $('options-native-window').addEventListener"));
const fixture = new Function('transport', `
  const services={model:{get options(){return options;},get state(){return state;},get browseToken(){return browseToken;},get draft(){return null;},get busy(){return false;},get saving(){return false;}}};
  const item={id:'first'}, state={mode:'fixed',fixedId:item.id,revision:1};
  let options={item,generation:0,controller:null,player:null,nativeWindowPaused:false}, browseToken;
  const byId=new Map(), players=[], trace=[];
  const $=name=>{if(!byId.has(name))byId.set(name,{});return byId.get(name);};
  const node=type=>({type,style:{},addEventListener(){},remove(){const ix=stage.nodes.indexOf(this);if(ix>=0)stage.nodes.splice(ix,1);}});
  const stage=$('options-stage');
  stage.nodes=[];
  stage.append=n=>stage.nodes.push(n);
  stage.replaceChildren=(...n)=>stage.nodes=[...n];
  Object.defineProperty(stage,'firstElementChild',{get(){return stage.nodes[0];}});
  const document={createElement:node}, devicePixelRatio=1, mergedOptions=()=>null;
  const window={ZLPreludeWindowsCompatLoader:{ensure:async()=>({createPlayer(){
    const player={canvas:node('canvas'),resize(){},dispose(){trace.push('dispose');},
      prepare:()=>transport.prepare?.()??Promise.resolve(), getStatus:()=>({frames:0}),
      handoff(){},start(){trace.push('start');}};
    players.push(player);
    return player;
  }})}};
  const mutate=fn=>fn(), status=(s,e)=>trace.push([s,e]), previewStatus=status;
  const media=id=>id, setInterval=()=>1, clearInterval=()=>{}, clearTimeout=()=>{};
  const call=async(route,body)=>{
    if(route.startsWith('library/selection?')) {
      trace.push('selection');
      return {images:{scene:{manifest:{rendererProfile:'wallpaper-engine-native-v1'},nativeEndpoint:{},assets:[]},scenePlayback:{}}};
    }
    return transport[body.action]();
  };
  ${previewCode}
  ${nativeCode}
  return {open:()=>openNativeWindow(item),close:closeNativeWindow,stage,trace,players,start:startOptionsPreview,
    current:()=>options,changeDialog:newPreview=>{options=newPreview;}};
`);

const flush=()=>new Promise(resolve=>setImmediate(resolve));
const accepted=async()=>({requested:true}), closed=async()=>({closed:true});

test('definite native-open failure leaves the already healthy embedded preview running', async () => {
  const p=fixture({open:async()=>{throw Error('engine not running');},close:closed});
  await p.start();
  const player=p.current().player;
  await p.open();
  assert.equal(p.current().player,player);
  assert.equal(p.stage.firstElementChild.type,'canvas');
  assert.equal(p.trace.includes('dispose'),false);
  assert.ok(p.trace.some(x=>Array.isArray(x)&&x[0]==='engine not running'&&x[1]===true));
});

test('accepted native open preserves poster and successful close resumes only that scene', async () => {
  const p=fixture({open:accepted,close:closed});
  await p.start();
  await p.open();
  assert.equal(p.current().nativeWindowPaused,true);
  assert.equal(p.stage.firstElementChild.type,'img');
  assert.equal(p.current().player,null);
  await p.start(); // An options update must not start capture while original preview is active.
  assert.equal(p.players.length,1);
  await p.close();
  await flush();
  assert.equal(p.current().nativeWindowPaused,false);
  assert.equal(p.stage.firstElementChild.type,'canvas');
  assert.equal(p.players.length,2);
  assert.equal(p.trace.filter(x=>x==='selection').length,2,'reload the latest selection on return');
});

test('a late original window result cannot stop a newly selected dialog', async () => {
  const reply=Promise.withResolvers();
  const p=fixture({open:()=>reply.promise,close:closed});
  await p.start();
  const pending=p.open();
  p.changeDialog({item:{id:'second'},generation:0,selection:null,nativeWindowPaused:false});
  await p.start();
  reply.resolve({requested:true});
  await pending;
  assert.equal(p.current().nativeWindowPaused,false);
  assert.equal(p.stage.firstElementChild.type,'canvas');
});

test('late embedded prepare and failed close leave the poster in place', async () => {
  const reply=Promise.withResolvers();
  const p=fixture({open:accepted,close:async()=>({closed:false}),prepare:()=>reply.promise});
  const preparing=p.start();
  await flush();
  await p.open();
  reply.resolve();
  await preparing;
  assert.equal(p.stage.firstElementChild.type,'img');
  assert.equal(p.trace.includes('start'),false);
  await p.close();
  assert.equal(p.current().nativeWindowPaused,true);
  assert.equal(p.stage.firstElementChild.type,'img');
});
