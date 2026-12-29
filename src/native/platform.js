'use strict';
// Local application controller. Only the modules compiled into this binary can
// run in this context. No navigation, network library, filesystem or Node API.
(() => {
  const w = globalThis, D = w.__dom;
  const document = new D.DOMParser().parseFromString(w.__template,'text/html');
  delete w.__template;
  // IDs in the embedded template are stable. Avoid repeatedly walking every
  // track to locate the transport bar, especially during timeupdate events.
  const fixedIds=new Map(Array.from(document.querySelectorAll('[id]'),e=>[e.id,e]));
  const findId=document.getElementById.bind(document);
  const findOne=document.querySelector.bind(document);
  document.getElementById=id=>{
    const node=fixedIds.get(id);
    return node?.isConnected&&node.id===id?node:findId(id);
  };
  document.querySelector=selector=>{
    if(typeof selector==='string'&&selector.startsWith('#')){
      const id=selector.slice(1);
      const node=fixedIds.get(id);
      if(node?.isConnected&&node.id===id)return node;
    }
    return findOne(selector);
  };
  const events = new D.EventTarget();
  w.location=Object.freeze({reload:()=>__reload()});
  Object.assign(w, {window:w, self:w, document, Event:D.Event, CustomEvent:D.CustomEvent,
    EventTarget:D.EventTarget, HTMLElement:D.HTMLElement, Node:D.Node, Element:D.Element,
    addEventListener:events.addEventListener.bind(events), removeEventListener:events.removeEventListener.bind(events),
    dispatchEvent:events.dispatchEvent.bind(events), innerWidth:1150, innerHeight:760, devicePixelRatio:1,
    performance:{ now:__clock }, scrollY:0, scrollX:0,
    console:{log(){},warn(){},error(){}}, queueMicrotask:fn=>Promise.resolve().then(fn),
  });
  const n=w.__native={visible:true, focused:true, dirty:true, clock:0, dialogs:[], geometry:new Map(),
    active:null, hover:null, capture:null, keyboard:false, focus:null, animations:new Map(), scroll:[], media:[],
    nodes:new Map(), batch:0, reduced:false, pending:null};
  const trace = err => __fault(String(err?.stack||err));
  const guard = fn => {try{return fn()}catch(e){trace(e)}};
  n.guard = guard;
  const bind=(proto,name,get,set)=>Object.defineProperty(proto,name,{configurable:true,enumerable:false,get,set});
  const define=(proto,name,value)=>Object.defineProperty(proto,name,{configurable:true,value,writable:true});
  const dirty=n.invalidate=()=>{n.dirty=n.reflow=true;};
  n.clockChanged=()=>{n.dirty=n.newTime=true;};
  n.pointerChanged=()=>{n.dirty=n.newPointer=true;};
  n.editing=new Set();
  n.textChanged=node=>{
    if(!node?._uid||!n.nodes.has(node._uid))return;
    // DirectWrite checks the wrapped height of a message draft. Most edits
    // change just one text run, not the layout of the whole conversation.
    n.editing.add(node);n.dirty=true;
  };
  let nextId=0;
  n.uid=node=>node._uid||(node._uid=++nextId);
  let timer=0, nextFrame=0;
  const timers = new Map(), frames=new Map();
  function delay(fn,ms,repeat,args) {
    if(typeof fn!=='function')throw new TypeError('Expected function');
    ms=Math.max(1,Number(ms)||1);
    timers.set(++timer,{due:__clock()+ms,fn,repeat:repeat?ms:0,args});
    return timer;
  }
  w.setTimeout=(fn,t,...a)=>delay(fn,t,false,a);
  w.setInterval=(fn,t,...a)=>delay(fn,t,true,a);
  w.clearTimeout=w.clearInterval=id=>timers.delete(id);
  w.requestAnimationFrame=fn=>{frames.set(++timer,fn); return timer};
  w.cancelAnimationFrame=id=>frames.delete(id);
  n.runTimers=()=>{
    const now=__clock();
    for(const [id,t] of timers){
      if(t.due>now)continue;
      if(t.repeat)t.due=now+t.repeat;
      else timers.delete(id);
      guard(()=>t.fn(...t.args));
    }
    if(n.visible&&frames.size&&now>=nextFrame){
      nextFrame=now+16;
      const batch=[...frames];frames.clear();
      for(const [,fn] of batch)guard(()=>fn(now));
    }
  };
  n.deadline=()=>{
    if(n.visible&&(n.dirty||n.scroll.length))return 1;
    let due=n.visible&&frames.size?nextFrame:Infinity;
    for(const t of timers.values())due=Math.min(due,t.due);
    return due===Infinity?-1:Math.max(1,Math.ceil(due-__clock()));
  };
  class Signal extends D.EventTarget {
    aborted=false;
    throwIfAborted(){if(this.aborted)throw this.reason}
    static timeout(ms){
      const c=new AbortController();
      setTimeout(()=>c.abort(Object.assign(new Error('Timeout'),{name:'TimeoutError'})),ms);
      return c.signal;
    }
    static any(signals) {
      const c=new AbortController();
      for(const signal of signals) {
        if(signal.aborted){c.abort(signal.reason);break;}
        signal.addEventListener('abort',()=>c.abort(signal.reason),{once:true});
      }
      return c.signal;
    }
  }
  w.AbortSignal=Signal;
  w.AbortController=class AbortController {
    signal=new Signal();
    abort(reason=Object.assign(new Error('Aborted'),{name:'AbortError'})){
      if(!this.signal.aborted){this.signal.aborted=true;this.signal.reason=reason;this.signal.dispatchEvent(new Event('abort'))}
    }
  };
  const oldListen=D.EventTarget.prototype.addEventListener;
  D.EventTarget.prototype.addEventListener=function(type,listener,opts){
    if(opts?.signal?.aborted)return;
    if(opts?.signal)opts.signal.addEventListener('abort',()=>this.removeEventListener(type,listener,opts),{once:true});
    oldListen.call(this,type,listener,opts);
  };
  const enc=x=>encodeURIComponent(String(x)).replace(/%20/g,'+').replace(/[!'()~]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
  const dec=x=>{try{return decodeURIComponent(x.replace(/\+/g,' '))}catch{return x}};
  class Params {
    constructor(input=''){
      if(typeof input==='string')this.arr=input.replace(/^\?/,'').split('&').filter(Boolean).map(s=>{
        const i=s.indexOf('=');return i<0?[dec(s),'']:[dec(s.slice(0,i)),dec(s.slice(i+1))];
      });
      else this.arr=Array.from(input?.[Symbol.iterator]?input:Object.entries(input),p=>[String(p[0]),String(p[1])]);
    }
    append(k,v){this.arr.push([String(k),String(v)])}
    delete(k){this.arr=this.arr.filter(p=>p[0]!==k)}
    get(k){return this.arr.find(p=>p[0]===k)?.[1]??null}
    getAll(k){return this.arr.filter(p=>p[0]===k).map(p=>p[1])}
    set(k,v){this.delete(k);this.append(k,v)}
    has(k){return this.get(k)!==null}
    get size(){return this.arr.length}
    [Symbol.iterator](){return this.arr.values()}
    entries(){return this[Symbol.iterator]()}
    toString(){return this.arr.map(p=>enc(p[0])+'='+enc(p[1])).join('&')}
  }
  w.URLSearchParams=Params;
  w.URL=class {
    constructor(s,base) {
      const data=JSON.parse(__url(String(s),base==null?'':String(base)));
      if(!data)throw new TypeError('Invalid URL');
      Object.assign(this,data);
    }
    get searchParams(){return this._params}
    get search(){const q=this._params.toString();return q?'?'+q:''}
    set search(s){this._params=new Params(s)}
    get host(){return this.hostname+(this.port?':'+this.port:'')}
    get origin(){return this.protocol+'//'+this.host}
    get href(){return this.origin+this.pathname+this.search+this.hash}
    toString(){return this.href}
  };
  const storage=new Map(Object.entries(JSON.parse(__saved)));
  delete w.__saved;
  const persist=()=>__save(JSON.stringify(Object.fromEntries(storage)));
  w.localStorage={
    getItem:k=>storage.get(String(k))??null,
    setItem(k,v){if(storage.get(k)!==String(v)){storage.set(String(k),String(v));persist()}},
    removeItem(k){if(storage.delete(k))persist()}
  };
  const zoomKey='soundwave.zoom.v1';
  const savedZoom=Number(storage.get(zoomKey));
  n.zoom=savedZoom>=80&&savedZoom<=150&&savedZoom%10===0?savedZoom:100;
  __zoom(n.zoom);
  n.zoomApplied=applied=>{
    const label=document.getElementById('scale-reset');
    if(!label)return;
    const value=n.zoom+'%';
    if(label.textContent!==value)label.textContent=value;
    label.setAttribute('aria-label','Масштаб '+value+'. Сбросить до 100%');
    document.getElementById('scale-down').disabled=n.zoom<=80;
    document.getElementById('scale-up').disabled=n.zoom>=150;
    const hint=document.getElementById('scale-hint');
    const text=applied<n.zoom?'В этом окне доступно '+applied+'%. Увеличь окно, чтобы применить '+value+'.':
      'Нажми на процент, чтобы вернуть 100%. Масштаб сохраняется сразу.';
    if(hint.textContent!==text)hint.textContent=text;
  };
  n.changeZoom=step=>{
    const value=step?Math.min(150,Math.max(80,n.zoom+step)):100;
    if(value===n.zoom)return;
    n.closeList?.();
    n.zoom=value;
    __zoom(value);
    n.zoomApplied(value);
    localStorage.setItem(zoomKey,String(value));
    dirty();
  };
  document.addEventListener('DOMContentLoaded',()=>{
    for(const [key,step] of [['down',-10],['reset',0],['up',10]]){
      const button=document.getElementById('scale-'+key);
      if(button)button.onclick=()=>n.changeZoom(step);
    }
    n.zoomApplied(n.zoom);
  });
  w.crypto={getRandomValues(arr){if(!(arr instanceof Uint8Array)||arr.length>4096)throw Error('Unsupported random buffer');
    const s=__random(arr.length);
    if(s.length!==arr.length*2)throw Error('No system random source');
    for(let i=0;i<arr.length;i++)arr[i]=parseInt(s.substr(i*2,2),16);return arr;}};
  w.navigator={language:'ru-RU',clipboard:{async writeText(value){
    if(!__copy(String(value)))throw Error('Не удалось скопировать текст');
  }}};
  w.Headers=class {
    constructor(init={}){this.items={};for(const [k,v] of Object.entries(init))this.set(k,v)}
    set(k,v){this.items[String(k).toLowerCase()]=String(v)}
    get(k){return this.items[String(k).toLowerCase()]??null}
  };
  const pending=new Map();
  let reqId=0;
  w.fetch=(url,options={})=>new Promise((resolve,reject)=>{
    const {signal,method='GET',headers,body=''}=options;
    signal?.throwIfAborted();
    const id=++reqId;
    const abort=()=>{pending.delete(id);reject(signal.reason)};
    signal?.addEventListener('abort',abort,{once:true});
    pending.set(id,{resolve,reject,signal,abort});
    __request(id,String(url),String(method),JSON.stringify(headers?.items||{}),String(body));
  });
  n.reply=(id,status,body)=>{
    const entry=pending.get(id); if(!entry)return;
    pending.delete(id);
    entry.signal?.removeEventListener('abort',entry.abort);
    entry.resolve({ok:status>=200&&status<300,status,json:async()=>JSON.parse(body),text:async()=>body});
  };
  w.ipc={postMessage:s=>__ipc(String(s))};
  w.FormData=class {
    constructor(form){this.entries=[...form.querySelectorAll('input,textarea,select')].filter(e=>e.name&&!e.disabled).map(e=>[e.name,e.value])}
    get(k){return this.entries.find(e=>e[0]===k)?.[1]??null}
    [Symbol.iterator](){return this.entries[Symbol.iterator]()}
  };
  w.TextDecoder=class {
    constructor(format='utf-8',opt={}){this.format=format;this.fatal=!!opt.fatal}
    decode(bytes){if(bytes instanceof ArrayBuffer)bytes=new Uint8Array(bytes);
      const text=__decode(this.format,bytes,this.fatal);
      if(text===null)throw new TypeError('Encoding');return text}
  };
  w.Intl={
    NumberFormat:class {
      constructor(_,o={}){this.places=o.maximumFractionDigits??2}
      format(x){return String(Number(Number(x).toFixed(this.places))).replace('.',',').replace(/\B(?=(\d{3})+(?!\d))/g,'\u00a0')}
    },
    PluralRules:class {
      select(x){return x%1?'other':x%100>=11&&x%100<=14?'many':x%10===1?'one':x%10>=2&&x%10<=4?'few':'many'}
    },
    DateTimeFormat:class {
      constructor(_,o={}){this.o=o}
      format(value=Date.now()){
        const d=new Date(value), opt=this.o, utc=opt.timeZone==='UTC'?'UTC':'';
        const get=k=>d['get'+utc+k]();
        const month=get('Month'), num=x=>String(x).padStart(2,'0');
        const parts=[];
        if(opt.day)parts.push(get('Date'));
        if(opt.month)parts.push((opt.month==='short'?'янв. февр. мар. апр. мая июн. июл. авг. сент. окт. нояб. дек.':
          'января февраля марта апреля мая июня июля августа сентября октября ноября декабря').split(' ')[month]);
        if(opt.year)parts.push(get('FullYear'));
        if(opt.hour)parts.push(num(get('Hours'))+':'+num(get('Minutes')));
        return parts.join(' ');
      }
    }
  };
  Date.prototype.toLocaleTimeString=function(_,opts){return new Intl.DateTimeFormat(_,opts).format(this)};
  w.matchMedia=query=>{
    const known=n.media.find(item=>item.media===query);
    if(known)return known;
    const obj=new EventTarget();
    obj.media=query;
    obj.matches=n.match(query);
    n.media.push(obj);return obj;
  };
  n.match=q=>q.split(',').some(opt=>{
    let ok=true;
    for(const [,kind,axis,num] of opt.matchAll(/(min|max)-(width|height)\s*:\s*([\d.]+)px/g)){
      const v=axis==='width'?innerWidth:innerHeight;
      if(kind==='min'?v<+num:v>+num)ok=false;
    }
    if(opt.includes('prefers-reduced-motion'))ok=ok&&(opt.includes('no-preference')?!n.reduced:n.reduced);
    if(opt.includes('hover: none'))ok=false;
    return ok;
  });
  n.resize=(width,height,scale,reduced)=>{
    // Resize must invalidate layout even when a panel listener fails.
    dirty();
    w.innerWidth=width;w.innerHeight=height;w.devicePixelRatio=scale;n.reduced=reduced;
    for(const obj of n.media){
      const m=n.match(obj.media);
      if(m!==obj.matches){obj.matches=m;obj.dispatchEvent(Object.assign(new Event('change'),{matches:m}))}
    }
    w.dispatchEvent(new Event('resize'));
  };
  n.visibility=(visible,focused)=>{
    if(n.visible!==visible){n.visible=visible;document.dispatchEvent(new Event('visibilitychange'));dirty()}
    // Window activation changes the caret and animation state, not the
    // layout. Mutating listeners still trigger the normal DOM observer.
    if(n.focused!==focused){n.focused=focused;w.dispatchEvent(new Event(focused?'focus':'blur'))}
  };
  bind(document,'hidden',()=>!n.visible);
  bind(document,'visibilityState',()=>n.visible?'visible':'hidden');
  bind(document,'activeElement',()=>n.focus||document.body);
  document.hasFocus=()=>n.focused;
  bind(document,'readyState',()=>n.ready?'complete':'loading');
  const headAppend=document.head.append.bind(document.head);
  document.head.append=(...items)=>{
    for(const node of items) {
      if(node?.localName==='link'||node?.localName==='script'){
        const src=node.src||node.href;
        queueMicrotask(()=>{
          const panel=n.panels?.[src];
          if(typeof panel==='function'){
            try{panel();node.onload?.()}catch(e){trace(e);node.onerror?.()}
          } else node.onerror?.();
        });
      }else headAppend(node);
    }
  };
  n.start=()=>{n.ready=true;document.dispatchEvent(new Event('DOMContentLoaded'));w.dispatchEvent(new Event('load'));dirty()};
  n.define=define;n.bind=bind;
})();
