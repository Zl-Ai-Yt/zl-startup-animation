import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { readPageScript } from '../extension/script-parts.mjs';
import { setImmediate as turn } from 'node:timers/promises';
import inputModule from '../extension/scene-input.js';
import nativeModule from '../native-scene-playback.js';
import timing from '../scene-timing.js';

function pointerHarness(fast) {
  let now=0,id=0,reads=0;
  const handlers=new Map(), timers=new Map(), frames=new Map(), sent=[];
  const view={
    performance:{now:()=>now},
    addEventListener(type, fn){handlers.set(type,fn);}, removeEventListener(type){handlers.delete(type);},
    requestAnimationFrame(fn){frames.set(++id,fn);return id;},cancelAnimationFrame(i){frames.delete(i);},
    setTimeout(fn,delay){timers.set(++id,{fn,due:now+delay});return id;},clearTimeout(i){timers.delete(i);}
  };
  const input=inputModule.createSceneInput({
    ownerDocument:{...view,defaultView:view}, manifest:{canvas:{width:320,height:180}},
    getRect(){reads++;return {left:0,top:0,width:320,height:240};},
    lowLatency:fast,immediateClicks:fast, options:{fps:30,pointerClick:true},
    onPointer:p=>sent.push(p)
  });
  input.setFit('contain');input.setEnabled(true);
  function at(t){
    now=t;
    for(const [i,{fn,due}] of timers) if(due<=now){timers.delete(i);fn();}
  }
  function animationFrame(t){at(t);for(const [i,fn] of [...frames]){frames.delete(i);fn(t);}}
  function send(type,x,y=120,extra={}){
    handlers.get(type)({clientX:x,clientY:y,pointerId:1,button:0,pointerType:'mouse',...extra});
  }
  return {input,at,animationFrame,send,sent,frames,timers,reads:()=>reads};
}

test('the first native move dispatches immediately; a 1 kHz burst only reads layout for dispatched coordinates',()=>{
  const fast=pointerHarness(true), original=pointerHarness(false);
  for(const h of [fast,original]) for(let i=1;i<=17;i++){h.at(i);h.send('pointermove',20+i);}
  assert.equal(fast.sent[0].timestamp,1);
  assert.equal(fast.frames.size,0);
  assert.equal(fast.reads(),1);
  assert.equal(fast.timers.size,1);
  fast.at(18);
  assert.deepEqual(fast.sent.map(p=>p.u),[21/320,37/320]);
  assert.equal(fast.reads(),2);
  original.animationFrame(17);original.animationFrame(33.34);
  assert.equal(original.sent[0].timestamp,33.34);
  assert.equal(original.reads(),17);
});

test('selected native press and drag survive coalescing, exclude controls and clear on blur',()=>{
  const h=pointerHarness(true);
  h.input.updateOptions({pointerPress:true});
  h.send('pointerdown',60,120,{composedPath:()=>[{nodeType:1,matches:()=>true}]});
  assert.equal(h.sent.length,0);
  h.send('pointerdown',60);h.send('pointermove',130);h.send('pointerup',160);
  assert.deepEqual(h.sent.map(p=>[p.u,p.down,!!p.click]),[[60/320,true,false],[130/320,true,false],[160/320,false,false]]);
  h.send('pointerdown',140);h.send('pointerup',141);
  assert.equal(h.sent.at(-1).click,true);
  assert.equal(h.sent.at(-1).down,false);
  h.send('pointerdown',140);h.send('blur');
  assert.equal(h.sent.at(-1).cancel,true);
  assert.equal(h.sent.at(-1).down,false);
});

test('release sends the true click position and does not replay older motion or intercept app controls',()=>{
  const h=pointerHarness(true);
  h.at(1);h.send('pointermove',40);
  h.at(2);h.send('pointermove',80);
  h.at(3);h.send('pointerdown',120);h.send('pointerup',120);
  h.at(20);
  assert.deepEqual(h.sent.map(p=>[p.u,!!p.click]),[[40/320,false],[120/320,true]]);
  const button={nodeType:1,matches:()=>true};
  h.send('pointerdown',150,120,{composedPath:()=>[button]});
  h.send('pointerup',150,120,{composedPath:()=>[button]});
  assert.equal(h.sent.filter(p=>p.click).length,1);
  h.at(21);h.send('pointermove',200);
  h.input.setEnabled(false);h.at(100);
  assert.equal(h.sent.at(-1).cancel,true);
  assert.equal(h.timers.size,0);
  h.input.setEnabled(true);h.send('pointermove',160,5);
  assert.equal(h.sent.at(-1).cancel,true);
  h.input.dispose();
});

test('active pointers suppress an extra captured frame but preserve decode overlap',async()=>{
  let now=100,id=0,move;
  const timers=new Map(),capture=[],requests=[],decodes=[],draws=[],points=[];
  const view={
    performance:{now:()=>now},location:{protocol:'app:'},innerWidth:320,innerHeight:180,
    setTimeout(fn,ms){timers.set(++id,{fn,ms});return id;},clearTimeout(i){timers.delete(i);},
    addEventListener(){},removeEventListener(){},
    Image:class{width=320;height=180;decode(){return new Promise(resolve=>decodes.push(resolve));}}
  };
  const canvas={getContext:()=>({drawImage(image){draws.push(image.src);}})};
  const player=nativeModule.createNativeScenePlayer({
    canvas,ownerDocument:{defaultView:view},timing,options:{fps:60},manifest:{canvas:{width:320,height:180},pointerInteractions:true},
    nativePointer(point){points.push(point);},
    createInput({onPointer,lowLatency,immediateClicks}) {
      assert.ok(lowLatency&&immediateClicks);move=onPointer;
      return {setFit(){},setEnabled(){},dispose(){}};
    },
    nativeFrame({width:w,height:h,stop,local,pointer:point}) {
      if(stop)return Promise.resolve();
      requests.push(point);
      return new Promise(resolve=>capture.push(()=>resolve({url:'app://fs/mock.bmp'})));
    }
  });
  function tick(){const [i,{fn,ms}]=timers.entries().next().value;timers.delete(i);now+=Math.ceil(ms);fn();}
  player.start();tick();await turn();
  capture.shift()();await turn();
  assert.equal(requests.length,2);
  move({active:true,u:.4,v:.5});
  capture.shift()();await turn();
  decodes.shift()();await turn();
  assert.equal(draws.length,1);
  assert.equal(requests.length,2,'no second future frame');
  tick();await turn();
  assert.equal(requests.length,3);
  assert.equal(requests[2],undefined);
  assert.equal(points.at(-1).u,.4);
  capture.shift()();await turn();
  while(decodes.length){decodes.shift()();await turn();}
  player.dispose();
});

test('grouped outlines retain all 2150 original subpaths and their transformed coordinates',async()=>{
  const code=await readPageScript(fileURLToPath(new URL('..',import.meta.url)),'animation.js');
  const method=code.slice(code.indexOf('  async function preparePaths('),code.indexOf('  // Fragments for the main-thread fallback'));
  class Path2D {
    ops=[];
    moveTo(x,y){this.ops.push(['M',x,y]);}
    lineTo(x,y){this.ops.push(['L',x,y]);}
    addPath(other,m){for(const [op,x,y] of other.ops)this.ops.push([op,x*m.a,y*m.d]);}
  }
  const pen=n=>Math.max(0,Math.min(3,Math.floor(n*4)));
  const methodFn=new Function('Path2D','classOf',method+'\nreturn preparePaths')(Path2D,pen);
  // Deterministic paths of varied lengths in all four pen classes, independent of the user's library.
  const fixture={
    contours:Array.from({length:2150},(_,i)=>Array.from({length:2+i%53},(_,j)=>[
      ((i*97+j*5)%6144)/4, ((i*71+j*13)%4096)/4
    ])),
    contourWeights:Array.from({length:2150},(_,i)=>(i%101)/100)
  };
  const {paths,outlines}=await methodFn(fixture.contours,fixture.contourWeights,4,()=>null);
  assert.equal(paths.length,2150);
  assert.equal(outlines.length,4);
  for(const [a,d] of [[1,1],[3840/1536,2160/1024],[1800/1536,1100/1024]]){
    const old=Array.from({length:4},()=>new Path2D()),matrix={a,d};
    for(const [i,contour] of fixture.contours.entries()){
      const path=new Path2D();
      contour.forEach(([x,y],k)=>k?path.lineTo(x,y):path.moveTo(x,y));
      old[pen(fixture.contourWeights[i])].addPath(path,matrix);
    }
    assert.deepEqual(outlines.map(outline=>{const path=new Path2D();path.addPath(outline,matrix);return path;}),old);
  }
});

test('GPU playback leaves the two 2D canvases unallocated; GPU failure draws the same frame through the fallback',async()=>{
  const workerSource=await readFile(new URL('../animation-worker.js',import.meta.url),'utf8');
  const geometry=await readFile(new URL('../contour-geometry.js',import.meta.url),'utf8');
  const allocations=[],presentations=[],replies=[];
  const scope={postMessage:r=>replies.push(r)};
  const context={clearRect(){},save(){},beginPath(){},rect(){},clip(){},drawImage(){},restore(){}};
  const make=(width,height)=>({width,height,getContext:k=>k==='bitmaprenderer'
    ? {transferFromImageBitmap(b){presentations.push([b.width,b.height]);}} : context,
    transferToImageBitmap(){return {width:this.width,height:this.height,close(){}};}
  });
  const offscreen=function(w,h){allocations.push([w,h]);return make(w,h);};
  const run=new Function('self','OffscreenCanvas','performance',geometry+'\n'+workerSource+
    '\nreturn value=>{ gpu = value; };');
  const setGpu=run(scope,offscreen,{now:()=>0});
  const send=(id,data)=>{scope.onmessage({data:{id,...data}});assert.deepEqual(replies.at(-1),{id});};
  const size={width:2733,height:1537,outputWidth:3840,outputHeight:2160,scaleX:1,scaleY:1,pixel:1};
  send(1,{type:'canvas',canvas:make(1,1),...size});
  assert.deepEqual(allocations,[]);
  const gpu={surface:make(3840,2160),render(){},size(){},dispose(){}};
  setGpu(gpu);
  send(2,{type:'render',progress:1,drift:0});
  assert.deepEqual(allocations,[]);
  assert.deepEqual(presentations,[[3840,2160]]);
  gpu.render=()=>{throw new Error('synthetic GPU loss');};
  send(3,{type:'render',progress:0,drift:0});
  assert.deepEqual(allocations,[[3840,2160],[2733,1537]]);
  assert.deepEqual(presentations,[[3840,2160],[3840,2160]]);
});
