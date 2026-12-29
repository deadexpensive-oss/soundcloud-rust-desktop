'use strict';
(() => {
  const n=__native,D=__dom,w=globalThis,{define,bind,invalidate:dirty}=n;
  const el=D.HTMLElement.prototype;
  const attr=(proto,k,name=k.toLowerCase(),fallback='')=>bind(proto,k,function(){return this.getAttribute(name)??fallback},function(v){if(this.getAttribute(name)!==String(v))this.setAttribute(name,String(v))});
  const flag=(proto,k,name=k.toLowerCase())=>bind(proto,k,function(){return this.hasAttribute(name)},function(v){if(!!v!==this.hasAttribute(name)){this.toggleAttribute(name,!!v);dirty()}});
  for(const key of ['open','checked','disabled','required','readOnly','multiple','inert','selected'])flag(el,key);
  for(const key of ['min','max','step','pattern','name','placeholder','src','alt','type','title','role','target','href','htmlFor']) {
    if(key==='htmlFor')attr(el,key,'for');
    else if(!(key in el))attr(el,key);
  }
  for(const key of ['maxLength','minLength','tabIndex','rows','cols'])bind(el,key,function(){
    return this.hasAttribute(key.toLowerCase())?Number(this.getAttribute(key.toLowerCase())):-1
  },function(v){this.setAttribute(key.toLowerCase(),String(v))});
  for(const k of ['onclose','oncancel','onchange','oninput','onpointerenter','onpointerleave','onpointerdown','onpointerup','onpointermove','onkeydown','onkeyup','onerror','onload','onfocus','ontoggle'])if(!(k in el)){
    const key='_fn_'+k;
    bind(el,k,function(){return this[key]||null},function(fn){
      if(this[key])this.removeEventListener(k.slice(2),this[key]);
      this[key]=fn;if(typeof fn==='function')this.addEventListener(k.slice(2),fn)
    });
  }
  const byTag=tag=>Object.getPrototypeOf(document.createElement(tag));
  const form=byTag('form'),input=byTag('input'),select=byTag('select'),option=byTag('option');
  bind(el,'form',function(){return this.closest('form')});
  bind(el,'valueAsNumber',function(){return this.value===''?NaN:Number(this.value)},function(v){this.value=String(v)});
  for(const p of [input,byTag('textarea')]){
    bind(p,'value',function(){return this._value??(this.localName==='input'?this.getAttribute('value')||'':this.textContent||'')},function(v){
      v=String(v??'');
      if(this.type==='file'&&!v)this.files=[];
      if(v!==this._value){this._value=v;this.selectionStart=this.selectionEnd=v.length;
        if(this.id==='seek'||this.id==='volume')n.clockChanged();
        else if(['range','file','checkbox','radio'].includes(this.type))dirty();
        else n.textChanged(this)}
    });
  }
  bind(select,'options',function(){return Array.from(this.querySelectorAll('option'))});
  bind(select,'selectedIndex',function(){
    const i=this.options.findIndex(o=>o.selected);return i<0?(this.options.length?0:-1):i
  },function(i){
    // linkedom also clears the selected sibling when setting selected=false.
    // Apply the target last, without disturbing it while clearing other rows.
    const options=this.options, target=options[Number(i)];
    for(const o of options)if(o!==target)o.removeAttribute('selected');
    if(target)target.setAttribute('selected','');
    dirty();
  });
  bind(select,'selectedOptions',function(){const selected=this.options[this.selectedIndex];return selected?[selected]:[]});
  bind(select,'value',function(){return this.selectedOptions[0]?.value||''},function(v){this.selectedIndex=this.options.findIndex(o=>o.value===String(v))});
  select.add=function(o){this.append(o);dirty()};
  bind(option,'value',function(){return this.getAttribute('value')??this.textContent},function(v){this.setAttribute('value',String(v))});
  bind(option,'text',function(){return this.textContent},function(v){this.textContent=v});
  w.Option=function(text,value){const o=document.createElement('option');o.text=text;if(value!=null)o.value=value;return o};
  w.Image=function(){return document.createElement('img')};
  const originalCreate=document.createElement.bind(document);
  document.createElement=(tag,...args)=>{
    const e=originalCreate(tag,...args);
    if(tag==='input')e.files=[];
    return e;
  };
  for(const input of document.querySelectorAll('input[type=file]'))input.files=[];
  // Animation of the halftone and progress indicators is handled by Direct2D.
  byTag('canvas').getContext=()=>null;
  el.animate=function(_keys,opts){
    n.animations.set(n.uid(this),[__clock(),opts?.duration||300]);dirty();
    return {cancel:()=>n.animations.delete(n.uid(this)),pause(){},play(){},finish(){}};
  };
  el.getAnimations=()=>[];
  const fire=n.fire=(node,type,opt={},bubble=true)=>{
    if(!node)return true;
    const e=Object.assign(new Event(type,{bubbles:bubble,cancelable:true}),opt);
    const allowed=node.dispatchEvent(e);
    if(bubble&&allowed&&!e.cancelBubble&&node!==document) {
      // Global shortcuts and pointer-capture completion are window listeners.
      if(['keydown','keyup','pointerup','pointermove','pointercancel','click','pointerdown'].includes(type)){
        const we=Object.assign(new Event(type,{cancelable:true}),opt,{sourceTarget:node});
        if(!w.dispatchEvent(we))return false;
      }
    }
    return allowed;
  };
  n.activeDialog=()=>n.dialogs.at(-1);
  n.select=function(node,from,to=from){
    const length=(node.value||'').length;
    node.selectionStart=Math.max(0,Math.min(from,length));
    node.selectionEnd=Math.max(0,Math.min(to,length));
    n.textChanged(node)
  };
  el.select=function(){n.select(this,0,this.value?.length||0)};
  el.setSelectionRange=function(a,b){n.select(this,a,b)};
  el.focus=function(opt){
    if(this.disabled||n.focus===this)return;
    if(n.selectMenu&&n.selectMenu.control!==this)n.closeList();
    const prev=n.focus;
    n.focus=this;
    if(prev){fire(prev,'blur',{relatedTarget:this},false);fire(prev,'focusout',{relatedTarget:this})}
    fire(this,'focus',{relatedTarget:prev},false);fire(this,'focusin',{relatedTarget:prev});
    if(!opt?.preventScroll)this.scrollIntoView({block:'nearest'});
    if(!opt?.defer)dirty();
  };
  el.blur=function(){if(n.focus===this){n.focus=null;fire(this,'blur',{},false);fire(this,'focusout');dirty()}};
  el.showModal=function(){
    if(this.open)return;
    this._returnFocus=n.focus;
    n.closeList();
    this.open=true;n.dialogs.push(this);
    this.focus({preventScroll:true});this.scrollTop=0;
    dirty();fire(this,'toggle',{},false);
  };
  el.show=el.showModal;
  el.close=function(value=''){
    if(!this.open)return;
    n.closeList();
    this.open=false;this.returnValue=String(value);
    n.dialogs=n.dialogs.filter(d=>d!==this);
    if(this.contains(n.focus))n.focus?.blur();
    if(this._returnFocus?.isConnected)this._returnFocus.focus({preventScroll:true});
    this._returnFocus=null;
    dirty();fire(this,'toggle',{},false);queueMicrotask(()=>fire(this,'close',{},false));
  };
  function error(input) {
    if(input.disabled||input.readOnly||input.closest('[hidden]'))return '';
    const v=input.value||'';
    if(input.required&&!v)return 'Заполни это поле';
    if(!v)return '';
    if(input.type==='email'&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))return 'Проверь адрес электронной почты';
    if(input.minLength>=0&&v.length<input.minLength)return 'Минимум символов — '+input.minLength;
    if(input.maxLength>=0&&v.length>input.maxLength)return 'Слишком длинное значение';
    if(input.pattern){
      try{if(!new RegExp('^(?:'+input.pattern+')$','u').test(v))return input.title||'Проверь формат'}catch{}
    }
    return '';
  }
  form.requestSubmit=function(submitter){
    for(const input of this.querySelectorAll('input,textarea,select')){
      const text=error(input);
      if(text){input.focus();n.tip={node:input,text};dirty();return}
    }
    if(fire(this,'submit',{submitter})&&this.getAttribute('method')==='dialog')this.closest('dialog')?.close();
  };
  form.reset=function(){for(const child of this.querySelectorAll('input,textarea'))child.value=child.getAttribute('value')||'';dirty()};
  el.setPointerCapture=function(){n.capture=this};
  el.hasPointerCapture=function(){return n.capture===this};
  el.releasePointerCapture=function(){if(n.capture===this){n.capture=null;fire(this,'lostpointercapture')}};
  const geom=n.rect=node=>n.geometry.get(node?._uid)||[0,0,0,0,0,0,0,0,false];
  const rect=node=>{const [x,y,width,height]=geom(node);return {x,y,left:x,top:y,right:x+width,bottom:y+height,width,height}};
  D.Element.prototype.getBoundingClientRect=function(){return rect(this)};
  D.Element.prototype.getClientRects=function(){return this.offsetWidth?[rect(this)]:[]};
  for(const [key,index] of Object.entries({offsetLeft:0,offsetTop:1,clientWidth:2,clientHeight:3,offsetWidth:2,offsetHeight:3,scrollWidth:4,scrollHeight:5})){
    bind(el,key,function(){return geom(this)[index]||0});
  }
  for(const [key,index] of [['scrollLeft',6],['scrollTop',7]])bind(el,key,function(){
    return this['_'+key]??geom(this)[index]??0;
  },function(v){this['_'+key]=Math.max(0,Number(v)||0);n.scroll.push([n.uid(this),index===6?0:1,this['_'+key]]);dirty()});
  el.scrollBy=function(o){if(o.left)this.scrollLeft+=o.left;if(o.top)this.scrollTop+=o.top};
  el.scrollTo=function(x,y){if(typeof x==='object'){if(x.left!=null)this.scrollLeft=x.left;if(x.top!=null)this.scrollTop=x.top}else{this.scrollLeft=x;this.scrollTop=y}};
  el.scrollIntoView=function(){n.scroll.push([n.uid(this),2,0]);dirty()};
  w.scrollTo=(x,y)=>{w.scrollY=Number(typeof x==='object'?x.top:y)||0;n.scroll.push([0,1,w.scrollY]);dirty()};
  w.getSelection=()=>({selectAllChildren(node){n.selectedText=node.textContent},toString(){return n.selectedText||''}});
  const watchers=new Set();
  function observer(intersection){return class {
    constructor(fn,opts){this.handler=fn;this.intersection=intersection;this.nodes=new Map();this.margin=parseFloat(opts?.rootMargin)||0}
    observe(node){if(node){watchers.add(this);this.nodes.set(node,null)}}
    unobserve(node){this.nodes.delete(node);if(!this.nodes.size)watchers.delete(this)}
    disconnect(){this.nodes.clear();watchers.delete(this)}
  }}
  w.IntersectionObserver=observer(true);
  w.ResizeObserver=observer(false);
  n.pageMoved=(y,raw)=>{
    const rows=JSON.parse(raw);
    for(let i=0;i<rows.length;i++){
      const row=rows[i],g=n.geometry.get(row[0]);
      if(g){g[1]=row[1];g[8]=row[2]}
    }
    const root=n.geometry.get(0);
    if(root)root[7]=y;
    w.scrollY=y;
    notify([w]);
  };
  n.geometryUpdate=(raw,append=false)=>{
    const rows=JSON.parse(raw), next=append?n.geometry:new Map();
    let changed=[];
    // QuickJS used to allocate an iterator and a second array per control,
    // even when a wheel tick only changed the vertical offset.
    for(const g of rows){
      const id=g.shift();
      const old=n.geometry.get(id);next.set(id,g);
      const node=n.nodes.get(id);
      if(node?._scrollTop!=null)delete node._scrollTop;
      if(node?._scrollLeft!=null)delete node._scrollLeft;
      if(!id)w.scrollY=g[7];
      if(old&&(old[6]!==g[6]||old[7]!==g[7]))changed.push(node||w);
    }
    n.geometry=next;
    notify(changed);
  };
  function notify(changed){
    n.updateLibrary();
    for(const elem of changed)if(elem===w)w.dispatchEvent(new Event('scroll'));else fire(elem,'scroll',{},false);
    for(const obs of [...watchers]){
      const entries=[];
      for(const [node,previous] of obs.nodes){
        if(!node.isConnected){obs.unobserve(node);continue}
        const r=rect(node);
        const visible=!!(geom(node)[8] || obs.margin&&r.width&&r.bottom>=-obs.margin&&r.top<innerHeight+obs.margin);
        const stamp=obs.intersection?visible:r.width+','+r.height;
        if(previous===stamp)continue;
        obs.nodes.set(node,stamp);
        entries.push({target:node,isIntersecting:visible,intersectionRatio:visible?1:0,contentRect:r,boundingClientRect:r});
      }
      if(entries.length)guard(()=>obs.handler(entries,obs));
    }
  };
  function guard(fn){return n.guard(fn)}
  const observerClass=document.defaultView.MutationObserver;
  if(observerClass){
    // LinkeDOM reports the observed root for childList records. The removed
    // time label no longer has a parent, so remember just its text node.
    const samples=new WeakSet();
    const clockText=text=>{
      if(text.nodeType!==3)return false;
      const id=text.parentNode?.id;
      if(id==='elapsed'||id==='total-time'||id==='volume-value')samples.add(text);
      return samples.has(text);
    };
    for(const id of ['elapsed','total-time','volume-value']){
      const text=document.getElementById(id)?.firstChild;
      if(text)clockText(text);
    }
    const watch=new observerClass(records=>{
      for(const rec of records){
        if(rec.type==='childList'&&(rec.addedNodes.length||rec.removedNodes.length)
            &&[...rec.addedNodes,...rec.removedNodes].every(clockText)){n.clockChanged();continue}
        if(rec.target===document.head||rec.attributeName==='style'&&rec.target.id==='playing-record')continue;
        const node=rec.target.nodeType===3?rec.target.parentElement:rec.target;
        if(node?.id==='elapsed'||node?.id==='total-time'||node?.id==='volume-value'||
            (node?.id==='seek'||node?.id==='volume')&&rec.attributeName==='aria-valuetext'||
            rec.attributeName==='style'&&(node?.id==='dock-fill'||node?.lastElementChild?.id==='seek'||node?.lastElementChild?.id==='volume')){
          n.clockChanged();continue;
        }
        dirty();
      }
    });
    watch.observe(document.body,{attributes:true,childList:true,characterData:true,subtree:true});
    n.watch=watch;
  }
})();
