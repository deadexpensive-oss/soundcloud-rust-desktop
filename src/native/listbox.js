'use strict';
// A fixed Direct2D layer keeps the option list above the scrolled settings
// pane without starting a second, blocking Win32 message loop.
(() => {
  const n=__native, {fire,invalidate:dirty}=n;
  function available(option) {
    return option && !option.disabled && !option.hidden && !option.parentElement?.closest('optgroup[disabled]');
  }
  function seek(options, start, step) {
    for(let i=start; i>=0 && i<options.length; i+=step) {
      if(available(options[i]))return i;
    }
    return -1;
  }
  function choose(control, option) {
    if(!control.isConnected || control.disabled || !available(option))return;
    const index=control.options.indexOf(option);
    if(index<0 || control.selectedIndex===index)return;
    control.selectedIndex=index;
    fire(control,'input');fire(control,'change');dirty();
  }
  n.stepSelect=(control,step)=>{
    const options=control.options;
    choose(control,options[seek(options,control.selectedIndex+step,step)]);
  };
  const close=n.closeList=()=>{
    const menu=n.selectMenu;
    if(!menu)return;
    n.selectMenu=null;
    if(menu.box.contains(n.hover))n.hover=null;
    if(menu.box.contains(n.active))n.active=null;
    menu.box.remove();
    menu.control.removeAttribute('aria-controls');
    menu.control.removeAttribute('aria-activedescendant');
    menu.control.setAttribute('aria-expanded','false');
    dirty();
  };
  function highlight(menu, next) {
    if(next<0)return;
    menu.rows[menu.index]?.removeAttribute('data-cursor');
    const row=menu.rows[next];
    menu.index=next;
    row.setAttribute('data-cursor','');
    menu.control.setAttribute('aria-activedescendant',row.id);
    const y=next*menu.line, current=menu.box.scrollTop;
    if(y<current)menu.box.scrollTop=y;
    else if(y+menu.line>current+menu.page)menu.box.scrollTop=y+menu.line-menu.page;
    dirty();
  }
  n.openList=control=>{
    close();
    if(control.disabled||!control.isConnected)return;
    const all=control.options,selected=all[control.selectedIndex];
    const options=all.filter(o=>!o.hidden);
    if(!options.length)return;
    const [x,y,w,h]=n.rect(control);
    const edge=8,gap=5,line=36,pad=6;
    const width=Math.min(innerWidth-2*edge,Math.max(230,w));
    const left=Math.max(edge,Math.min(x+w-width,innerWidth-width-edge));
    const above=y-gap-edge,below=innerHeight-y-h-gap-edge;
    const count=Math.max(1,Math.min(options.length,8,Math.floor((Math.max(above,below)-2*pad)/line)));
    const page=count*line, height=page+2*pad;
    const top=Math.max(edge,Math.min(innerHeight-edge-height,below>=height?y+h+gap:y-height-gap));
    const box=document.createElement('div');
    box.id='native-listbox';
    box.setAttribute('role','listbox');
    for(const [prop,v] of Object.entries({top,left,width,height})) box.style[prop]=v+'px';
    const menu={control,options,box,rows:[],index:options.indexOf(selected),page,line};
    for(const [index,option] of options.entries()){
      const row=document.createElement('button');
      row.type='button';row.tabIndex=-1;row.id='native-option-'+index;
      row.setAttribute('role','option');
      row.setAttribute('aria-selected',String(option===selected));
      row.disabled=!available(option);
      const label=document.createElement('span');label.textContent=option.text;
      row.append(label);
      if(option===selected){
        const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
        svg.setAttribute('viewBox','0 0 24 24');
        const path=document.createElementNS(svg.namespaceURI,'path');
        path.setAttribute('d','m5 12 4.5 4.5L19 7');
        svg.append(path);row.append(svg);
      }
      row.onclick=()=>{
        if(n.selectMenu!==menu || row.disabled)return;
        close();choose(control,option);
      };
      menu.rows.push(row);box.append(row);
    }
    control.focus({preventScroll:true});
    control.setAttribute('aria-expanded','true');
    control.setAttribute('aria-controls',box.id);
    (n.activeDialog()||document.body).append(box);
    n.selectMenu=menu;
    if(menu.index>=count)box.scrollTop=(menu.index-count+1)*line;
    if(n.keyboard)highlight(menu,menu.index);
    dirty();
  };
  n.listKey=({key})=>{
    const menu=n.selectMenu;
    if(!menu)return false;
    const {options,index,control}=menu;
    if(key==='Escape'||key==='Tab'){close();return key!=='Tab'}
    if(key==='Enter'||key===' '){close();choose(control,options[index]);return true}
    const step=['ArrowUp','ArrowLeft','PageUp','End'].includes(key)?-1:1;
    let start;
    if(key==='Home'||key==='End')start=step===1?0:options.length-1;
    else if(key==='PageUp'||key==='PageDown')start=Math.min(options.length-1,Math.max(0,index+step*menu.page/menu.line));
    else if(['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(key))start=index+step;
    else return true;
    highlight(menu,seek(options,start,step));
    return true;
  };
  globalThis.addEventListener('resize',close);
  globalThis.addEventListener('blur',close);
  document.addEventListener('visibilitychange',close);
})();
