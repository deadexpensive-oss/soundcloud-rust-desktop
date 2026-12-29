import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source=readFileSync(new URL('../src/overview.js',import.meta.url),'utf8');

function fixture() {
  const callbacks=new Map(), listeners=new Map();
  let resize, intersection, now=0, next=0, draws=0, allocations=0, image;
  const events={addEventListener:(name,fn)=>listeners.set(name,fn)};
  const media={...events,matches:false};
  const state={focus:true,open:false};
  const context={
    createImageData(width,height){
      allocations++;
      return {width,height,data:new Uint8ClampedArray(width*height*4)};
    },
    putImageData(value){image=value;draws++;},
  };
  const canvas={getContext:()=>context};
  const document={...events,hidden:false,hasFocus:()=>state.focus,querySelectorAll:()=>[events]};
  runInNewContext(source+'\nanimateHalftone();',{
    document,window:{...events,devicePixelRatio:1},performance:{now:()=>now},
    matchMedia:()=>media,$:key=>key==='#wave-halftone'?canvas:state.open,
    ResizeObserver:class {constructor(cb){resize=cb;} observe(){}},
    IntersectionObserver:class {constructor(cb){intersection=cb;} observe(){}},
    requestAnimationFrame(fn){callbacks.set(++next,fn);return next;},
    cancelAnimationFrame(id){callbacks.delete(id);},
  });
  const size=(width=150,height=84)=>resize([{contentRect:{width,height}}]);
  const visible=isIntersecting=>intersection([{isIntersecting}]);
  size();
  visible(true);
  return {
    size,visible,emit:name=>listeners.get(name)(),state,document,media,
    get frames(){return draws;},get queued(){return callbacks.size;},
    get allocations(){return allocations;},get image(){return image;},
    step(dt) {
      now+=dt;
      const batch=[...callbacks.values()];
      callbacks.clear();
      for (const fn of batch) fn(now);
    },
  };
}

test('the wave follows whole display refreshes while keeping its real-time speed',()=>{
  let reference;
  for (const [hz,fps] of [[60,60],[75,75],[120,60],[144,72],[165,82.5],[200,200/3],[240,80]]) {
    const w=fixture(), start=w.frames, buffer=w.image.data;
    for(let i=0;i<hz;i++) w.step(1000/hz);
    assert.ok(Math.abs((w.frames-start)-fps)<1,hz+' Hz');
    assert.equal(w.queued,1);
    assert.equal(w.allocations,1);
    assert.equal(w.image.data,buffer);
    if(hz===60) reference=buffer.slice();
    if(hz===120 || hz===144 || hz===240) assert.deepEqual(buffer,reference);
  }
});

test('the wave stops on blur, hidden pages, dialogs, zero size and reduced motion',()=>{
  const w=fixture();
  w.step(17);
  const pause=(off,on)=>{
    off();
    assert.equal(w.queued,0);
    const previous=w.frames;
    w.step(15_000);
    assert.equal(w.frames,previous);
    on();
    w.emit('focus');
    w.emit('visibilitychange');
    assert.equal(w.queued,1);
    const before=w.frames;
    w.step(17);
    assert.equal(w.frames,before+1);
  };
  pause(()=>{w.state.focus=false;w.emit('blur');},()=>{w.state.focus=true;w.emit('focus');});
  pause(()=>{w.document.hidden=true;w.emit('visibilitychange');},
        ()=>{w.document.hidden=false;w.emit('visibilitychange');});
  pause(()=>{w.state.open=true;w.emit('toggle');},()=>{w.state.open=false;w.emit('toggle');});
  pause(()=>w.visible(false),()=>w.visible(true));
  pause(()=>w.size(0,0),()=>w.size());
  pause(()=>{w.media.matches=true;w.emit('change');},()=>{w.media.matches=false;w.emit('change');});
  assert.equal(w.allocations,2);
});

test('cached pixels match a complete redraw and inactive time never advances the wave',()=>{
  const a=fixture(),b=fixture();
  for(let i=0;i<30;i++)a.step(1000/60);
  b.visible(false);
  b.step(60_000);
  b.visible(true);
  for(let i=0;i<30;i++)b.step(1000/60);
  assert.deepEqual(a.image.data,b.image.data);
  b.size(197,101);
  b.size();
  assert.deepEqual(a.image.data,b.image.data);
  const alpha=a.image.data.filter((_,i)=>i%4===3);
  assert.ok(alpha.includes(0) && alpha.includes(255) && alpha.some(n=>n>0 && n<255));
});
