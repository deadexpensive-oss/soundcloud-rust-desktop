'use strict';
(() => {
  const n=__native;
  const rules=new Map(), media=new Map(), anchors=new Map();
  let order=0;
  const add=(keys,weight,query,part,test,properties,required)=>{
    // Missing bits safely exclude whole panels. A collision simply runs
    // the original selector, so no unrelated style can ever leak through.
    if(required&&!anchors.has(required))anchors.set(required,1<<(anchors.size%32));
    const rule={weight:weight*1e5+order++,query,part,test,properties,mask:anchors.get(required)||0};
    for(const key of (Array.isArray(keys)?keys:[keys])){
      let group=rules.get(key);
      if(!group){group=[];rules.set(key,group)}
      group.push(rule);
    }
  };
  const ancestor=(e,f)=>{for(let k=e.p;k;k=k.p)if(f(k))return true;return false};
  const parent=(e,f)=>!!e.p&&f(e.p);
  const prev=(e,f)=>!!e.prev&&f(e.prev);
  const sibling=(e,f)=>{for(let k=e.prev;k;k=k.prev)if(f(k))return true;return false};
  function has(e,text){
    if(text.includes(':focus-visible'))return !!(e.within&&n.keyboard&&n.focus?.localName==='input');
    if(text.includes(':active'))return e.active;
    if(text==='img')return !!e.node.querySelector('img');
    if(text.startsWith('>'))text=text.slice(1).trim();
    try{return !!e.node.querySelector(text)}catch{return false}
  }
  n.rules=[add,has,ancestor,parent,prev,sibling];
  function applies(rule,e){
    if(rule.query){
      if(!media.has(rule.query))media.set(rule.query,n.match(rule.query));
      if(!media.get(rule.query))return false;
    }
    return rule.test(e);
  }
  const resolve=(value,vars)=>{
    if(!value.includes('var('))return value;
    for(let i=0;i<7&&value.includes('var(');i++){
      value=value.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/g,(_,key,fallback)=>vars[key]??fallback??'');
    }
    return value;
  };
  const sides=['top','right','bottom','left'];
  const words=s=>s.match(/(?:[^\s()]+|\((?:[^)(]+|\([^()]*\))*\))+/g)||[];
  function apply(s,k,v) {
    if(k==='padding'||k==='margin'||k==='inset'){
      const [a,b=a,c=a,d=b]=words(v);
      for(let j=0;j<4;j++)s[(k==='inset'?'':k+'-')+sides[j]]=[a,b,c,d][j];
    }else if(/^(padding|margin)-(inline|block)$/.test(k)){
      const [a,b=a]=words(v), prefix=k.split('-')[0]+'-';
      const inline=k.endsWith('inline');
      s[prefix+(inline?'left':'top')]=a;s[prefix+(inline?'right':'bottom')]=b;
    }else if(k==='place-items'){
      const [a,b=a]=words(v);s['align-items']=a;s['justify-items']=b;
    }else if(k==='gap'){
      const [a,b=a]=words(v);s['row-gap']=a;s['column-gap']=b;
    }else if(k==='overflow'){
      const [a,b=a]=words(v);s['overflow-x']=a;s['overflow-y']=b;
    }else if(k==='border'){
      s.border=v;delete s['border-width'];delete s['border-color'];
    }else if(k==='background-color'){s.background=v}
    else if(k==='font'&&v.includes('Manrope')){s['font-size']='14px';s['line-height']='1.45';}
    else if(k==='flex'){
      const vals=words(v);
      s['flex-grow']=vals[0]==='auto'?'1':vals[0]==='none'?'0':vals[0];
      s['flex-shrink']=vals[1]||((v==='none')?'0':'1');
      s['flex-basis']=vals.slice(2).join(' ')||(/^\d/.test(vals[0])?'0px':'auto');
    }else s[k]=v;
  }
  const empty=Object.freeze({});
  const inline=new Set(['a','em','i','span','small','b','strong','button','label','img','svg','u','time','output']);
  const nativeLeaves=new Set(['input','select','textarea','img','progress','svg','canvas','hr','br']);
  const editable=new Set(['input','select','textarea']);
  const disabled=e=>e.disabled||!!e.closest('[inert]');
  // Repeated rows usually resolve to the same set of declarations. Share
  // the result only while laying out one tree and within the same variable
  // scope. Still run the selectors to record each row's hover dependencies.
  let cascade=new WeakMap();
  // A hover selector may affect another node (e.g. the two buttons on a
  // track). Record that dependency as the selector is evaluated. Moving
  // between rows then updates only their ink, without measuring the list.
  const ancestors=node=>{
    const parents=new Set();
    for(let p=node;p;p=p.parentElement)parents.add(p);
    return parents;
  };
  let meta, hovered, pressed, focused, testing;
  const infoPrototype={get hover(){
    if(testing)(this.paintClients??=new Set()).add(testing);
    return hovered.has(this.node);
  }};
  function style(e){
    testing=e;
    const r=[];
    function include(key){
      const g=rules.get(key);
      if(g)for(const rule of g)if((!rule.mask||rule.mask&e.ancestors)&&applies(rule,e))r.push(rule);
    }
    include('*');include(e.t);if(e.i)include('#'+e.i);
    for(const cl of e.c)include('.'+cl);
    testing=null;
    r.sort((a,b)=>a.weight-b.weight);
    for(let i=r.length-1;i>0;i--)if(r[i]===r[i-1])r.splice(i,1);
    let vars=e.p?.vars||empty;
    let memo,key;
    if(!e.a.style&&!e.a.width&&!e.a.height){
      memo=cascade.get(vars);
      if(!memo)cascade.set(vars,memo=new Map());
      key=e.t;
      for(const rule of r)key+=':'+rule.weight;
      const cached=memo.get(key);
      if(cached){
        e.vars=cached.vars;e.s=cached.s;
        e.before=cached.before;e.after=cached.after;
        return e.s.display!=='none';
      }
    }
    const inlineRules=[];
    if(e.a.style){
      for(const declaration of e.a.style.split(';')){
        const p=declaration.indexOf(':');
        if(p>0)inlineRules.push([declaration.slice(0,p).trim(),declaration.slice(p+1).trim()]);
      }
      r.push({part:'',properties:inlineRules});
    }
    for(const rule of r)for(const [k,v] of rule.properties){
      if(k.startsWith('--')){
        if(!e.localVars){e.localVars=true;vars=Object.create(vars)}
        vars[k]=v;
      }
    }
    e.vars=vars;
    const base=e.s={};
    if(e.a.width&&/^[\d.]+$/.test(e.a.width))base.width=e.a.width+'px';
    if(e.a.height&&/^[\d.]+$/.test(e.a.height))base.height=e.a.height+'px';
    if(e.t==='button'){base['text-align']='center';base['white-space']='nowrap';}
    if(e.t==='h1'||e.t==='h2'||e.t==='strong'||e.t==='b'||e.t==='h3')base['font-weight']='700';
    if(e.t==='small')base['font-size']='.86em';
    if(e.t==='a'){base.color='#b3a6ff';base.cursor='pointer'}
    if(e.t==='svg')base['flex-shrink']='0';
    if(e.t==='summary')base.cursor='pointer';
    if(e.t==='dialog'){base['max-width']='98vw';base['max-height']='96vh';}
    if(e.t==='html')base.width='100vw';
    if(e.t==='body')base['min-height']='100vh';
    for(const rule of r) {
      const s=rule.part?(e[rule.part]??={}):base;
      for(const [k,v] of rule.properties)if(k[0]!=='-'
          || k==='-webkit-text-fill-color')apply(s,k,resolve(v,vars));
    }
    if(e.vars['--symbol']&&(base.mask||base['mask-image']))base.symbol=resolve(e.vars['--symbol'],vars);
    for(const prop of ['--nick-a','--nick-b','--slider-level','--snow-opacity','--snow-size','--snow-x']){
      if(e.a.style?.includes(prop))base[prop]=vars[prop]||'';
    }
    if(memo)memo.set(key,{vars,s:base,before:e.before,after:e.after});
    return base.display!=='none';
  }
  function label(s){return s.replace(/^['"]|['"]$/g,'')}
  function pseudo(e,part) {
    const s=e[part];
    if(!s||s.display==='none'||s.content==null||s.content==='none'||e.i==='welcome')return;
    const text=label(s.content);
    if(s.mask&&e.vars['--symbol'])s.symbol=resolve(e.vars['--symbol'],e.vars);
    if(text||s.symbol||s.width||s.height||s.background)return {t:part,s,text};
  }
  function nodeInfo(node,p,index,previous){
    const a={};
    for(const {name,value} of node.attributes)a[name]=value;
    const e={__proto__:infoPrototype,node,t:node.localName.toLowerCase(),i:a.id||'',a,c:new Set((a.class||'').split(/\s+/).filter(Boolean)),
      p,prev:previous,n:index,active:pressed.has(node),
      within:focused.has(node),focus:node===n.focus,keyboard:node===n.focus&&n.keyboard};
    e.ancestors=p?.below||0;
    e.below=e.ancestors|(e.i?anchors.get('#'+e.i):0);
    for(const cl of e.c)e.below|=anchors.get('.'+cl);
    meta.set(node,e);
    return e;
  }
  const hiddenTags=new Set(['title','script','head','style','option','template','source','meta','noscript']);
  const numeric=(value,fallback=0)=>{
    const number=Number(value);
    return Number.isFinite(number)?number:fallback;
  };
  function build(e) {
    const {node,t,i,a}=e;
    if(hiddenTags.has(t)||node.hidden||t==='dialog'&&!node.open||t==='input'&&node.type==='hidden')return null;
    if(!style(e))return null;
    const u=n.uid(node);
    n.nodes.set(u,node);
    const data={t,u,s:e.s};
    if(i==='playing-record')data.reveal=n.animations.get(u)?.[0]||0;
    if(a['data-ink'])data.ink=a['data-ink'];
    if(a['data-playback'])data.playback=a['data-playback'];
    if(t==='body')data.progress=a['data-progress']||'line';
    if(t==='body'||i==='now-playing'||i==='discord-dialog')data.accent=resolve(e.vars['--accent']||'#fafafa',e.vars);
    if(i)data.id=i;
    if(i==='nick-plane')data.s={...data.s,tone:a['data-tone'],saturation:a['data-saturation'],brightness:a['data-brightness']};
    if(a.class)data.c=a.class;
    if(a.title)data.tip=a.title;
    if(a['aria-label'])data.label=a['aria-label'];
    if(node.disabled||node.inert)data.disabled=true;
    if(e.hover)data.hover=true;
    if(e.focus)data.focus=true;
    if(e.keyboard)data.keyboard=true;
    if(e.active)data.down=true;
    if(t==='dialog')data.layer=n.dialogs.indexOf(node)+1;
    if(t==='details'||t==='summary')data.open=!!(t==='details'?node:node.parentElement).open;
    if(t==='input'||t==='textarea'){
      const type=data.kind=t==='input'?(node.type||'text'):'textarea';
      if(type==='checkbox'||type==='radio'){data.on=!!node.checked}
      else if(type==='range'){
        const min=numeric(node.min),value=numeric(node.value,min);
        data.value=String(value);
        data.max=numeric(node.max);
        data.level=Math.min(1,Math.max(0,(value-min)/Math.max(.0001,numeric(node.max||100,100)-min)));
      } else{
        const text=String(node.value||'');
        data.text=type==='password'?'•'.repeat(text.length):text;
        if(!data.text){data.text=node.placeholder||'';data.hint=true}
        if(e.focus){data.sel=[node.selectionStart??text.length,node.selectionEnd??text.length]}
      }
    }else if(t==='progress'){
      data.level=Math.min(1,Math.max(0,numeric(node.value)/Math.max(.0001,numeric(node.max||1,1))));
    }else if(t==='select'){
      data.text=node.selectedOptions[0]?.text||'';
    }else if(t==='img'){
      data.src=node.src||'';
      if(i==='rpc-image'&&node.crossOrigin==='anonymous')data.external=true;
    }else if(t==='svg'){
      data.svg=node.outerHTML.replace(/<path[^>]*class="eye-line"[^>]*\/?>/g,m=>node.parentElement?.getAttribute('aria-pressed')==='false'?'':m);
      // Inline SVGs (e.g. messages) get their presentation from the app's
      // stylesheet. Only pass these paint properties to the icon rasterizer.
      let attributes='';
      for(const key of ['stroke','fill','stroke-width','stroke-linecap','stroke-linejoin']){
        const value=e.s[key];
        if(value&&!a[key]&&/^(?:currentColor|none|round|butt|square|miter|bevel|#[\da-f]{3,8}|[\d.]+)$/i.test(value)){
          attributes+=' '+key+'="'+value+'"';
        }
      }
      if(attributes)data.svg=data.svg.replace('<svg','<svg'+attributes);
    }
    // Layered CSS backgrounds in these two miniature previews use several
    // individually sized masks. Draw the actual controls at miniature scale.
    if(t==='i' && (e.p?.p?.i==='progress-styles'||e.p?.p?.i==='palettes')){
      data.s={...e.s,'sample':e.p.a['data-progress']||'palette',
        'sample-ink':e.vars['--sw-tint']||'#bca9ff',
        'sample-base':e.vars['--sw-base']||'#09090b',
        'sample-chip':e.vars['--sw-chip']||'#353535',
        'sample-bar':e.vars['--sw-bar']||'#222'};
      return data;
    }
    if(!nativeLeaves.has(t)){
      const children=[];
      // The native renderer paints snow at the actual top of the player.
      const before=i==='now-playing'?null:pseudo(e,'before');if(before)children.push(before);
      let previous=null,k=0,allInline=true;
      for(let child=node.firstChild;child;child=child.nextSibling){
        if(child.nodeType===1){
          const info=nodeInfo(child,e,++k,previous);previous=info;
          if(t==='details'&&!node.open&&info.t!=='summary')continue;
          const item=build(info);
          if(!item)continue;
          if(item.s.display==='contents'){
            if(item.kids)children.push(...item.kids);
            allInline=false;
            continue;
          }
          if(item.s.position!=='absolute'&&item.s.position!=='fixed'&&
             (!inline.has(item.t)||['grid','block','flex'].includes(item.s.display)))allInline=false;
          children.push(item);
        }else if(child.nodeType===3){
          const text=child.data;
          if(text.trim())children.push({t:'text',text:/pre/.test(e.s['white-space'])?text:text.trim().replace(/\s+/g,' ')});
        }
      }
      const after=pseudo(e,'after');if(after)children.push(after);
      if(children.length===1&&children[0].t==='text'&&!(e.s.display==='flex'&&e.s['justify-content'])){
        data.text=children[0].text;
      }else if(children.length){
        data.kids=children;
        if(!e.s.display&&allInline){
          data.s={...e.s,display:'flex'};
          data.s['align-items']??='center';data.s['column-gap']??='4px';
        }
      }
    }
    if(t==='button'||t==='a'||editable.has(t)||t==='summary'||node.hasAttribute('tabindex')||node.hasAttribute('for')||node.onclick)data.click=true;
    if(n.tip?.node===node)data.issue=n.tip.text;
    if(typeof node._scrollTop==='number'||typeof node._scrollLeft==='number')data.scroll=[node.scrollLeft,node.scrollTop];
    return data;
  }
  // Replace only the rows entering the overscan window. Keep existing UIDs,
  // focus, event handlers and cascade scopes. Fall back on any other pending
  // layout change, including a second large scroll before Rust consumes this one.
  n.swapRows=(list,old,rows,nodes,offset,step)=>{
    const parent=meta?.get(list);
    if(!parent||!n.watch||n.reflow||n.scroll.length||n.rowPatch||n.active||n.capture||
        n.activeDialog()||n.watch.takeRecords().length)return false;
    const before=n.visibleNodes.indexOf(list);
    if(before<0)return false;
    const keep=new Set(nodes),removed=new Set();
    if(n.focus&&list.contains(n.focus)&&!keep.has(n.focus.closest('.track')))return false;
    let end=before+1;
    if(parent.windowSize!=null)end+=parent.windowSize;
    else for(;end<n.visibleNodes.length;end++){
      let ancestor=meta.get(n.visibleNodes[end])?.p;
      while(ancestor&&ancestor!==parent)ancestor=ancestor.p;
      if(!ancestor)break;
    }
    for(let node=list.firstElementChild,next;node;node=next){
      next=node.nextElementSibling;
      if(!keep.has(node)){
        removed.add(node);
        for(const child of node.querySelectorAll('*'))removed.add(child);
        node.remove();
      }
    }
    let previous=null,cursor=list.firstElementChild;
    const order=[],add=[],visible=[];
    for(const node of nodes){
      if(node===cursor)cursor=cursor.nextElementSibling;
      else list.insertBefore(node,cursor);
    }
    // Only the synchronous list edits above were ours. An older dirty
    // record never gets discarded (the caller schedules a full snapshot).
    n.watch.takeRecords();
    for(const node of removed){
      if(n.hover===node)n.hover=null;
      hovered.delete(node);
      if(node._uid){n.nodes.delete(node._uid);n.geometry.delete(node._uid)}
    }
    for(let e=parent;e;e=e.p)if(e.paintClients){
      for(const client of e.paintClients)if(removed.has(client.node))e.paintClients.delete(client);
    }
    let index=nodes[0].hasAttribute('aria-hidden')?1:0;
    for(const [key,{row}] of rows){
      ++index;
      let info=meta.get(row);
      if(info&&old.get(key)?.row===row){
        info.n=index;info.prev=previous;
      }else{
        info=nodeInfo(row,parent,index,previous);
        const item=build(info);
        if(!item)return false;
        add.push(item);
      }
      previous=info;
      order.push(row._uid);visible.push(row);
      info.tabNodes??=Array.from(row.querySelectorAll('*')).filter(child=>n.nodes.has(child._uid));
      visible.push(...info.tabNodes);
    }
    n.visibleNodes.splice(before+1,end-before-1,...visible);
    parent.windowSize=visible.length;
    n.rowPatch={id:list._uid,offset,step,order,add};
    n.dirty=true;
    return true;
  };
  function paintChanges(){
    const next=ancestors(n.hover);
    const changed=new Set();
    for(const node of [...hovered,...next]){
      if(hovered.has(node)===next.has(node))continue;
      const e=meta.get(node);
      if(!e)continue;
      if(e.paintClients)for(const client of e.paintClients)changed.add(client);
      if(e.t==='input')changed.add(e);
    }
    hovered=next;
    const result=[];
    for(const e of changed){
      const uid=e.node._uid;
      if(!n.nodes.has(uid))continue;
      e.localVars=false;e.before=e.after=null;
      if(!style(e))return null;
      const s=e.s;
      result.push([uid,e.hover,s.background||'',s.color||'',s.opacity||'',s['border-color']||'',s['pointer-events']||'']);
    }
    return result;
  }
  n.snapshot=(force=false)=>{
    if(!force&&!n.dirty&&!n.scroll.length)return '';
    // Audio position can change several times per second while a playlist
    // contains thousands of controls. Its line boxes have fixed dimensions.
    if(!force&&!n.reflow&&!n.scroll.length&&(n.newTime||n.newPointer||n.editing.size||n.rowPatch)&&meta){
      const updates=n.newPointer?paintChanges():[];
      if(updates){
        const slider=n.newTime&&document.getElementById('seek');
        const time=slider&&n.nodes.has(slider._uid)?[numeric(slider.value),numeric(slider.max),
          document.getElementById('elapsed').textContent,document.getElementById('total-time').textContent]:null;
        const volume=time?Math.round(Math.max(0,Math.min(100,numeric(document.getElementById('volume').value)))):null;
        n.dirty=n.newTime=n.newPointer=false;
        const fields=[];
        for(const node of n.editing){
          const value=String(node.value||'');
          const text=node.type==='password'?'•'.repeat(value.length):value;
          fields.push([node._uid,text||node.placeholder||'',!text,
            n.focus===node?[node.selectionStart??value.length,node.selectionEnd??value.length]:null]);
        }
        n.editing.clear();
        const rows=n.rowPatch;
        n.rowPatch=null;
        if(!updates.length&&!time&&!fields.length&&!rows)return '';
        return '@'+JSON.stringify({time,volume,updates,fields,rows});
      }
    }
    n.rowPatch=null;
    n.dirty=n.reflow=n.newTime=n.newPointer=false;n.editing.clear();media.clear();n.nodes=new Map();
    if(n.focus&&!n.focus.isConnected)n.focus=null;
    if(n.hover&&!n.hover.isConnected)n.hover=null;
    if(n.capture&&!n.capture.isConnected)n.capture=null;
    if(n.selectMenu&&(!n.selectMenu.control.isConnected||n.selectMenu.control.disabled||
      n.selectMenu.control.closest('[hidden]')||!n.selectMenu.box.isConnected))n.closeList();
    cascade=new WeakMap();
    meta=new WeakMap();hovered=ancestors(n.hover);pressed=ancestors(n.active);focused=ancestors(n.focus);
    const root=build(nodeInfo(document.documentElement,null,1,null));
    n.visibleNodes=[...n.nodes.values()];
    const result={root,scroll:n.scroll.splice(0),modal:n.activeDialog()?._uid??0,active:n.focus?._uid??0,reduce:n.reduced};
    const preview=document.getElementById('rpc-image');
    if(preview?.src&&preview.hidden&&preview.closest('dialog[open]')&&preview.onload){
      const id=n.uid(preview);n.nodes.set(id,preview);
      result.preview=[id,preview.src];
    }
    return JSON.stringify(result);
  };
})();
