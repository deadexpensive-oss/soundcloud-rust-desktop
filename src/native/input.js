'use strict';
(() => {
  const n=__native,{fire,uid,rect,invalidate:dirty}=n;
  const w=globalThis;
  w.WheelEvent={DOM_DELTA_PIXEL:0};
  function isText(node){return node?.localName==='textarea'||node?.localName==='input'&&!['range','checkbox','radio','file'].includes(node.type)}
  function range(node,x){
    const [left,,width]=rect(node);
    const min=+node.min||0,max=+node.max||100,step=Number(node.step)||.01;
    const value=String(Math.min(max,Math.max(min,+(min+Math.round((x-left)/Math.max(1,width)*(max-min)/step)*step).toFixed(5))));
    if(value===node.value)return;
    node.value=value;
    fire(node,'input');
    if(node.id!=='seek'&&node.id!=='volume')dirty();
  }
  function buttonFor(node){return node?.closest?.('button,input,textarea,select,a,summary,label,[role="button"],[tabindex]')||node}
  function modalAllowed(node){const d=n.activeDialog();return !!node&&(!d||d.contains(node))&&!node.closest?.('[inert]')}
  function write(node,value){
    if(!node||node.readOnly||node.disabled)return;
    const old=node.value,a=node.selectionStart??old.length,b=node.selectionEnd??a;
    if(node.localName!=='textarea')value=value.replace(/[\r\n]/g,'');
    if(node.maxLength>=0)value=value.slice(0,Math.max(0,node.maxLength-old.length+b-a));
    if(node.type==='number'&&!/^[\d.,-]*$/.test(value))return;
    node.value=old.slice(0,a)+value+old.slice(b);
    n.select(node,a+value.length);n.tip=null;
    fire(node,'input',{data:value});n.textChanged(node)
  }
  function activate(node,opts={}){
    if(!node||node.disabled||node.closest('[inert]'))return;
    const control=buttonFor(node);
    if(!control||control.disabled)return;
    const type=control.type;
    if(!fire(node,'click',opts))return;
    if(control.localName==='a')__navigate(control.href);
    else if(control.localName==='label'){
      const input=document.getElementById(control.getAttribute('for')||'__none')||control.querySelector('input,select,textarea');
      if(input){input.focus();if(!isText(input)&&input.type!=='range')activate(input,opts)}
    }else if(type==='checkbox'||type==='radio'){
      if(type==='radio'){
        for(const r of document.querySelectorAll('input[type=radio]'))if(r.name===control.name&&r.form===control.form)r.checked=r===control;
      }else control.checked=!control.checked;
      fire(control,'input');fire(control,'change');
    }else if(control.localName==='summary'){
      const d=control.closest('details');if(d){d.open=!d.open;fire(d,'toggle',{},false)}
    }else if(control.localName==='button'&&(type==='submit'||!type))control.form?.requestSubmit(control);
    else if(control.localName==='select')n.openList(control);
    else if(type==='file'){
      if(n.chooser||!modalAllowed(control))return;
      // A hidden file input is never present in the scene hit map. Keep its
      // identity across the native chooser's blur, resize and focus events.
      n.chooser={control,dialog:n.activeDialog()};
      __choose(uid(control),JSON.stringify({type}));
    }
    dirty();
  }
  __dom.HTMLElement.prototype.click=function(){activate(this)};
  n.choice=(id,kind,value,bytes)=>{
    const node=n.chooser?.control;
    if(!node||id!==uid(node))return;
    const {dialog}=n.chooser;n.chooser=null;
    if(kind==='cancel'||!node.isConnected||!modalAllowed(node)||node.disabled||dialog!==n.activeDialog())return;
    if(kind==='error'){fire(node,'error');dirty();return}
    if(node.type==='file'&&kind==='file'){
      node.value=value;
      node.files=[{name:value,size:bytes.byteLength,arrayBuffer:async()=>bytes.buffer}];
    }else return;
    fire(node,'input');fire(node,'change');dirty()
  };
  const step=(text,i,dir)=>dir<0?Math.max(0,i-(i>1&&text.codePointAt(i-2)>65535?2:1)):
    Math.min(text.length,i+(text.codePointAt(i)>65535?2:1));
  function edit(node,key,ctrl,shift){
    const text=node.value||'',start=node.selectionStart??text.length,end=node.selectionEnd??start;
    const lower=key.toLowerCase();
    if(ctrl){
      if(lower==='a'){node.select();return}
      if(lower==='v'){const copied=__paste();if(copied)write(node,copied);return}
      if(lower==='c'||lower==='x'){
        if(node.type!=='password'&&start!==end&&__copy(text.slice(start,end))&&lower==='x')write(node,'');
        return;
      }
    }
    if(key==='Backspace'||key==='Delete'){
      if(start===end){
        if(key==='Backspace')n.select(node,step(text,start,-1),start);
        else n.select(node,start,step(text,end,1));
      }
      write(node,'');return;
    }
    if(key==='Enter'){
      if(node.localName==='textarea')write(node,'\n');
      else node.form?.requestSubmit();
      return;
    }
    if(['ArrowLeft','ArrowRight','End','Home'].includes(key)){
      const left=key==='ArrowLeft'||key==='Home',pos=left?start:end;
      let next=key==='Home'?0:key==='End'?text.length:start!==end&&!shift?pos:step(text,pos,left?-1:1);
      if(ctrl&&key.startsWith('Arrow')){
        if(left)next=text.slice(0,pos).trimEnd().lastIndexOf(' ')+1;
        else{const m=/\s+\S/.exec(text.slice(pos));next=m?pos+m.index+m[0].length-1:text.length}
      }
      if(shift)n.select(node,Math.min(next,start),Math.max(next,end));else n.select(node,next);
    }
  }
  function tab(shift){
    const list=n.visibleNodes.filter(e=>!e.disabled&&modalAllowed(e)&&e.getAttribute('tabindex')!=='-1'
      &&e.matches('button,input,select,a[href],textarea,summary,[tabindex]')&&rect(e)[2]&&rect(e)[3]);
    const i=list.indexOf(n.focus);
    if(list.length)list[(i+(shift?(i<0?-2:-1):1)+list.length)%list.length].focus();
  }
  function dismiss(dialog) {
    if(dialog===n.activeDialog() && fire(dialog,'cancel',{},false) && dialog.open)dialog.close();
  }
  function outside(dialog,node,x,y) {
    if(!dialog || node!==dialog)return false;
    const [left,top,width,height]=rect(dialog);
    return width>0&&height>0&&(x<left||x>=left+width||y<top||y>=top+height);
  }
  function keyInput(event){
    const node=n.focus?.isConnected?n.focus:n.activeDialog()||document.body;
    const {key,ctrlKey,shiftKey}=event;
    n.keyboard=true;
    if(ctrlKey&&!event.altKey&&!event.metaKey){
      if(['Equal','NumpadAdd'].includes(event.code)||key==='+'||key==='=')return n.changeZoom(10);
      if(['Minus','NumpadSubtract'].includes(event.code)||key==='-')return n.changeZoom(-10);
      if(['Digit0','Numpad0'].includes(event.code)||key==='0')return n.changeZoom(0);
    }
    if(n.listKey(event))return;
    if(node.localName==='select' && (key==='F4'||(event.altKey&&key==='ArrowDown')))return n.openList(node);
    if(!fire(node,'keydown',event))return;
    if(key==='Tab')return tab(shiftKey);
    if(key==='Escape'){
      if(n.tip){n.tip=null;dirty();return}
      const dialog=n.activeDialog();
      if(dialog)dismiss(dialog);
      else if(node.type==='search'&&node.value){node.value='';fire(node,'input');dirty()}
      return;
    }
    if(isText(node)){
      if(event.text && modalAllowed(node))return write(node,event.text);
      return edit(node,key,ctrlKey,shiftKey);
    }
    if(key==='Enter'||key===' ')return activate(node);
    if(['ArrowDown','ArrowUp','ArrowLeft','ArrowRight'].includes(key)){
      const dir=['ArrowLeft','ArrowDown'].includes(key)?-1:1;
      if(node.type==='range'){
        node.value=String(Math.max(+node.min||0,Math.min(+node.max||100,+node.value+dir*(+node.step||1))));
        fire(node,'input');fire(node,'change');dirty();return;
      }
      if(node.localName==='select'){
        return n.stepSelect(node,key==='ArrowDown'||key==='ArrowRight'?1:-1);
      }
    }
    if(['PageUp','PageDown','ArrowUp','ArrowDown','Home','End'].includes(key)){
      const target=n.activeDialog()||document.body;
      const amount=key==='Home'?-1e7:key==='End'?1e7:(key.startsWith('Page')?innerHeight*.78:52)*(key.endsWith('Up')?-1:1);
      n.scroll.push([uid(target),3,amount]);dirty();
    }
  }
  n.input=encoded=>{
    const a=JSON.parse(encoded);
    const {kind,x,y,button=0,at}=a;
    const node=a.id?n.nodes.get(a.id):n.activeDialog()||document.body;
    const opts={clientX:x,clientY:y,x,y,button,buttons:a.buttons||0,pointerType:'mouse',pointerId:1,
      ctrlKey:!!a.ctrl,altKey:!!a.alt,shiftKey:!!a.shift,metaKey:false,key:a.key||'',code:a.code||'',repeat:!!a.repeat};
    if(kind==='key')return keyInput({...opts,text:a.text});
    if(kind==='text'){if(isText(n.focus)&&modalAllowed(n.focus))write(n.focus,a.text);return}
    if(kind==='leave'||kind==='cancel'){
      n.backdrop=null;
      if(n.hover)fire(n.hover,'pointerleave',opts,false);
      n.hover=null;
      if(kind==='cancel'){
        n.closeList();
        if(n.capture||n.active){
          fire(n.capture||n.active,'pointercancel',opts);
          n.active=n.capture=null;dirty();
        }
      }
      n.pointerChanged();
      return;
    }
    if(kind==='down')n.backdrop=null;
    if(kind==='up'&&n.backdrop){
      // A complete left click on the same backdrop dismisses one layer.
      // Don't pass the release through to controls underneath.
      const dialog=n.backdrop;
      n.backdrop=null;
      if(button===0&&outside(dialog,node,x,y))dismiss(dialog);
      return;
    }
    if(n.selectMenu){
      const menu=n.selectMenu, inside=menu.box.contains(node);
      if(kind==='wheel'&&!inside)return false;
      if(kind==='down'&&(!inside||button!==0)){
        n.closeList();n.active=n.capture=null;return;
      }
      if(kind==='move' && inside && n.keyboard) {
        menu.rows[menu.index]?.removeAttribute('data-cursor');
        n.keyboard=false;dirty();
      }
    }
    if(!modalAllowed(node))return;
    if(kind==='down'&&button===0&&outside(n.activeDialog(),node,x,y)){
      n.tip=n.active=n.capture=null;
      n.backdrop=node;
      return;
    }
    if(kind==='move'){
      if(n.hover!==node){
        const old=n.hover;n.hover=node;
        for(let p=old;p&&!p.contains(node);p=p.parentElement)fire(p,'pointerleave',opts,false);
        for(let p=node;p&&!p.contains(old);p=p.parentElement)fire(p,'pointerenter',opts,false);
        n.pointerChanged();
      }
      fire(n.capture||node,'pointermove',opts);
      if(n.active?.type==='range')range(n.active,x);
      if(isText(n.active)&&n.active===node&&at!=null)n.select(node,Math.min(n.anchor,at),Math.max(n.anchor,at));
    }else if(kind==='down'){
      const redrawFocus=n.keyboard||!!n.tip||isText(n.focus);
      n.keyboard=false;n.tip=null;
      if(!fire(node,'pointerdown',opts))return;
      const control=buttonFor(node);n.active=control;
      if(control?.disabled){n.active=null;return}
      // A button already has hover ink, and its command will refresh on
      // release. Avoid laying out a whole playlist between press and click.
      const defer=!redrawFocus&&control?.localName==='button';
      if(n.selectMenu?.box.contains(control))return; // preserve the select's keyboard focus
      if(control?.matches('input,button,select,textarea,[tabindex],a,summary'))control.focus({preventScroll:true,defer});
      else if(n.focus&&!n.focus.contains(node))n.focus.blur();
      if(isText(control)){
        n.anchor=at??control.value.length;
        if(a.double)control.select();
        else n.select(control,n.anchor);
      }
      if(button===0&&control?.type==='range'){n.capture=control;range(control,x)}
      if(!defer)dirty();
    }else if(kind==='up'){
      const was=n.active, captured=n.capture;
      n.capture=n.active=null;
      fire(captured||node,'pointerup',opts);
      if(button===2)fire(node,'contextmenu',opts);
      else if(button===0&&was?.type==='range'){range(was,x);fire(was,'change')}
      else if(button===0&&was&&was===buttonFor(node)&&!captured)activate(node,opts);
      dirty();
    }else if(kind==='wheel')return fire(node,'wheel',{...opts,deltaY:a.delta,deltaMode:0});
  };
  n.imageDone=(id,src,success)=>{
    const image=n.nodes.get(id);
    if(!image||image.src!==src)return;
    if(success){image.naturalWidth=1;image.naturalHeight=1}
    fire(image,success?'load':'error',{},false);
  };
  n.emit=(channel,value)=>{
    const obj=JSON.parse(value);
    if(channel==='audio')w.soundwaveAudio?.receive(obj);
    if(channel==='link')w.soundwaveOpenLink?.(obj);
    if(channel==='update')w.soundwaveUpdate?.(obj);
  };
})();
