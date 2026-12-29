'use strict';

// Public profile presentation. Only allow the same small set of values as the
// account service. Text and CSS never come from remote markup.
function createNameStyles() {
  const valid = color => typeof color === 'string' && /^#[\da-f]{6}$/i.test(color);
  const modes = new Set(['solid','gradient','wave','shine','pulse']);
  const animated = new Set(['wave','shine','pulse']);
  const normalize = style => style && modes.has(style.mode) && valid(style.from) && valid(style.to)
    ? {mode:style.mode,from:style.from.toLowerCase(),to:style.to.toLowerCase()} : null;
  const same = (a,b) => a?.mode === b?.mode && a?.from === b?.from && a?.to === b?.to;
  // Preserve hue but keep custom text legible against all dark palettes.
  function visible(color) {
    const channels = color.slice(1).match(/../g).map(c=>parseInt(c,16));
    const luminance = ([r,g,b])=>.2126*r + .7152*g + .0722*b;
    const light = luminance(channels);
    if (light >= 137) return color;
    const mix = (137-light)/(255-light);
    return '#' + channels.map(n=>Math.round(n+(255-n)*mix).toString(16).padStart(2,'0')).join('');
  }

  let observer, cleanupQueued=false;
  const moving = new Set();
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  function stop(node) {
    if (moving.delete(node)) observer.unobserve(node);
    node.classList.remove('nick-running');
  }
  function sweep() {
    cleanupQueued=false;
    for (const node of moving) if (!node.isConnected) stop(node);
  }
  function cleanup() {
    if (!cleanupQueued && moving.size) {
      cleanupQueued=true;
      queueMicrotask(sweep);
    }
  }
  function paint(node,raw) {
    if (!node) return;
    const value = normalize(raw);
    stop(node);
    if (!value) {
      delete node.dataset.ink;
      node.style.removeProperty('--nick-a');
      node.style.removeProperty('--nick-b');
      return;
    }
    node.style.setProperty('--nick-a',visible(value.from));
    node.style.setProperty('--nick-b',visible(value.to));
    node.dataset.ink = value.mode;
    if (animated.has(value.mode)) {
      observer ??= new IntersectionObserver(entries=>{
        for (const entry of entries) if (moving.has(entry.target)) {
          entry.target.classList.toggle('nick-running',entry.isIntersecting);
        }
      });
      moving.add(node);
      observer.observe(node);
      cleanup();
    }
  }
  function motionState() {
    document.body.classList.toggle('nick-sleep',document.hidden || motion.matches);
    sweep();
  }
  document.addEventListener('visibilitychange',motionState);
  motion.addEventListener('change',motionState);
  motionState();

  const colors = [
    ['Сирень','#b6a1ff','#ff9dd8'],['Океан','#78b8ff','#71f4df'],
    ['Персик','#ff927d','#ffda7c'],['Мята','#81ebb6','#c0ee75'],
    ['Ягоды','#ff91bc','#ff715b'],['Лёд','#e6fbff','#79bdff'],
    ['Сумерки','#9686ff','#679bff'],['Солнце','#ffd468','#ff91cd'],
  ];
  const base = {mode:'solid',from:colors[0][1],to:colors[0][2]};
  const editor = $('#name-options'), preview = $('#nick-preview');
  const first = $('#nick-from'), second = $('#nick-to');
  const kind = [...document.querySelectorAll('#name-kind button')];
  const effects = [...document.querySelectorAll('#name-motion button')];
  const iconOptions = $('#icon-options');
  const presets = [];
  let account, saved = null, draft = null, dirty, write, eligible = false;
  let iconList, appliedIcon = 'classic', savedIcon = 'classic', draftIcon = 'classic';
  const isGradient = () => draft && draft.mode !== 'solid';
  const iconKey = () => 'soundwave.icon.v1.'+account;
  const changed = () => eligible && (!same(saved,draft) || draftIcon!==savedIcon);
  const hasChoices = Number(iconOptions.dataset.options) > 1;

  // HSV is kept while dragging so the hue survives both black and white.
  const panel=$('#nick-picker'), plane=$('#nick-plane'), hue=$('#nick-hue'), hex=$('#nick-hex');
  let endpoint=null, h=0, s=0, v=0, fromPicker=false,typing=false;
  const bound=n=>Math.min(1,Math.max(0,n));
  function decode(color) {
    const [r,g,b]=color.slice(1).match(/../g).map(c=>parseInt(c,16)/255);
    const top=Math.max(r,g,b), d=top-Math.min(r,g,b);
    if (d) h=(((top===r?(g-b)/d:top===g?(b-r)/d+2:(r-g)/d+4)*60)+360)%360;
    s=top?d/top:0;
    v=top;
  }
  function encode(saturation,brightness) {
    const part=k=>{
      const t=(k+h/60)%6;
      const n=brightness*(1-saturation*Math.max(0,Math.min(t,4-t,1)));
      return Math.round(n*255).toString(16).padStart(2,'0');
    };
    return '#'+part(5)+part(3)+part(1);
  }
  function pickerView() {
    panel.hidden=!endpoint;
    for(const [which,node] of [['from',first],['to',second]]){
      const color=(draft||base)[which];
      node.setAttribute('aria-expanded',String(which===endpoint));
      node.style.setProperty('--dot',color);
      $('#nick-'+which+'-hex').textContent=color.toUpperCase();
    }
    if(!endpoint)return;
    const color=(draft||base)[endpoint];
    if(!fromPicker)decode(color);
    plane.dataset.tone=encode(1,1);
    plane.dataset.saturation=String(s);
    plane.dataset.brightness=String(v);
    hue.value=String(Math.round(h));
    if(!typing)hex.value=color.toUpperCase();
    hex.setAttribute('aria-invalid','false');
  }
  function togglePicker(which) {
    if(!eligible)return;
    endpoint=endpoint===which?null:which;
    pickerView();
    if(endpoint)panel.scrollIntoView({block:'nearest'});
  }
  function pick(color) {
    if(!endpoint||!eligible)return;
    const style=draft||base;
    fromPicker=true;
    try{
      if(color===style[endpoint] && draft)pickerView();
      else choose({...style,[endpoint]:color});
    }finally{fromPicker=false;}
  }
  function point(e) {
    if(!endpoint || !eligible)return;
    const r=plane.getBoundingClientRect();
    if(!r.width||!r.height)return;
    s=bound((e.clientX-r.left)/r.width);
    v=bound(1-(e.clientY-r.top)/r.height);
    pick(encode(s,v));
  }
  first.onclick=()=>togglePicker('from');
  second.onclick=()=>{if(isGradient())togglePicker('to');};
  plane.onpointerdown=e=>{
    if(e.button!==0||!endpoint)return;
    plane.setPointerCapture(e.pointerId);
    point(e);
  };
  plane.onpointermove=e=>{if(plane.hasPointerCapture(e.pointerId))point(e);};
  plane.onpointerup=e=>{if(e.button===0)point(e);};
  plane.onkeydown=e=>{
    const d=e.shiftKey ? .1 : .01;
    if(e.key==='ArrowLeft')s=bound(s-d);
    else if(e.key==='ArrowRight')s=bound(s+d);
    else if(e.key==='ArrowUp')v=bound(v+d);
    else if(e.key==='ArrowDown')v=bound(v-d);
    else return;
    e.preventDefault();
    pick(encode(s,v));
  };
  hue.oninput=()=>{
    h=bound(Number(hue.value)/360)*360;
    pick(encode(s,v));
  };
  function parseField(short) {
    let code=hex.value.trim().replace(/^#/,'').toLowerCase();
    if(short && code.length===3)code=code.replace(/./g,'$&$&');
    if(!valid('#'+code))return false;
    decode('#'+code);
    pick('#'+code);
    return true;
  }
  hex.oninput=()=>{
    typing=true;
    try{hex.setAttribute('aria-invalid',String(!parseField(false)));}
    finally{typing=false;}
  };
  function done() {
    const button=endpoint==='to'?second:first;
    if(!parseField(true)){hex.focus();hex.select();return;}
    endpoint=null;
    pickerView();
    button.focus({preventScroll:true});
  }
  $('#nick-done').onclick=done;
  panel.onkeydown=e=>{
    if(e.key==='Enter'&&e.target===hex){e.preventDefault();done();}
    if(e.key==='Escape'){
      e.preventDefault();
      const button=endpoint==='to'?second:first;
      endpoint=null;
      pickerView();
      button.focus({preventScroll:true});
    }
  };

  function redraw() {
    const value = draft || base, gradient = !!isGradient();
    paint(preview,draft);
    $('#nick-reset').disabled = !draft;
    if(!gradient && endpoint==='to')endpoint=null;
    second.hidden = $('#nick-swap').hidden = $('#name-motion').hidden = !gradient;
    pickerView();
    for (const node of kind) node.setAttribute('aria-pressed',String(node.dataset.kind === (gradient?'gradient':'solid')));
    for (const node of effects) node.setAttribute('aria-pressed',String(value.mode===node.dataset.motion));
    for (const [i,node] of presets.entries()) {
      const [,from,to] = colors[i];
      node.dataset.gradient = String(gradient);
      node.setAttribute('aria-pressed',String(!!draft && value.from===from && (!gradient || value.to===to)));
    }
    const adjusted = !!draft && (visible(value.from)!==value.from || gradient && visible(value.to)!==value.to);
    $('#nick-note').textContent = animated.has(value.mode) && motion.matches
      ? 'Анимация отключена в настройках движения системы.' : adjusted
      ? 'Для читаемости тёмные оттенки станут немного светлее.'
      : 'Этот цвет виден в профиле, чатах и комнатах.';
  }
  function choose(value) {
    if (!eligible) return;
    draft=normalize(value);
    redraw();
    dirty?.();
  }
  for (const [name,from,to] of colors) {
    const button=document.createElement('button');
    button.type='button';
    button.title=name;
    button.setAttribute('aria-label',name);
    button.style.setProperty('--sample-a',from);
    button.style.setProperty('--sample-b',to);
    button.onclick=()=>choose({...draft||base,from,to});
    presets.push(button);
    $('#name-presets').append(button);
  }
  for (const node of kind) node.onclick=()=>{
    if (isGradient() && node.dataset.kind==='gradient') return;
    choose({...draft||base,mode:node.dataset.kind});
  };
  for (const node of effects) node.onclick=()=>choose({...draft||base,mode:node.dataset.motion});
  $('#nick-reset').onclick=()=>{endpoint=null;choose(null);};
  $('#nick-swap').onclick=()=>{if(isGradient())choose({...draft,from:draft.to,to:draft.from});};

  function applyIcon(key) {
    if (!hasChoices || appliedIcon===key || !window.ipc || !iconList?.some(([id])=>id===key)) return;
    window.ipc.postMessage(JSON.stringify({icon:key,token:$('meta[name="soundwave-token"]').content}));
    appliedIcon=key;
  }
  function previewIcon(key) {
    draftIcon = key;
    for (const button of $('#app-icons').children) {
      button.setAttribute('aria-pressed',String(button.dataset.id===key));
    }
    applyIcon(key);
  }
  async function loadIcons() {
    if (!hasChoices) return;
    if (!eligible) {
      iconOptions.hidden=true;
      savedIcon='classic';
      previewIcon('classic');
      return;
    }
    const owner=account;
    if (!iconList) {
      const response=await playerFetch('/app-icons/list.json');
      if (!response.ok) return;
      const pairs=await response.json();
      if (!eligible || owner!==account || !Array.isArray(pairs)) return;
      iconList=pairs.filter(entry=>Array.isArray(entry) && /^[a-z0-9-]{1,32}$/.test(entry[0]) && typeof entry[1]==='string');
      $('#app-icons').replaceChildren();
      for (const [id,label] of iconList) {
        const button=document.createElement('button'), image=document.createElement('img');
        button.type='button';
        button.title=label;
        button.dataset.id=id;
        image.alt=label;
        image.loading='lazy';
        image.src=id==='classic'?'/soundwave-icon.svg':'/app-icons/'+id+'.ico';
        button.append(image);
        button.onclick=()=>{ if (eligible) {previewIcon(id); dirty?.();} };
        $('#app-icons').append(button);
      }
    }
    let choice;
    try {choice=localStorage.getItem(iconKey());} catch {}
    savedIcon=iconList.some(([key])=>key===choice)?choice:'classic';
    previewIcon(savedIcon);
    iconOptions.hidden=iconList.length<2;
  }
  function paintProfile() {
    for (const id of ['#profile-name','#settings-username']) paint($(id),eligible ? saved : null);
  }
  function update(user) {
    const next = !!user && window.soundwaveVape.enabled();
    const switched = account!==user?.id || eligible!==next;
    const remote = next?normalize(user.nameStyle):null;
    const untouched = same(draft,saved);
    if (!switched && same(saved,remote)) return;
    eligible=next;
    account=user?.id;
    saved=remote;
    if (switched){endpoint=null;h=0;}
    if (switched || untouched) draft=saved;
    editor.hidden=!eligible;
    preview.textContent=eligible?user.username:'';
    if (switched) loadIcons().catch(()=>{iconOptions.hidden=true;});
    paintProfile();
    redraw();
    if ($('#discord-dialog').open) dirty?.();
  }
  window.addEventListener('soundwave-vape-expired',()=>update(null));
  return {
    paint,cleanup,update,changed,
    bind:fn=>{write=fn;},
    connect:fn=>{dirty=fn;},
    current:()=>eligible?saved:null,
    cancel() {
      if (endpoint){endpoint=null;pickerView();}
      if (!changed()) return;
      draft=saved;
      if (hasChoices) previewIcon(savedIcon);
      redraw();
    },
    async save() {
      if(endpoint){endpoint=null;pickerView();}
      if (!changed()) return;
      if (!same(saved,draft)) {
        const owner=account;
        const chosen=draft;
        const result=await write(chosen);
        if (!eligible || owner!==account) return;
        saved=draft=normalize(result.style);
        paintProfile();
        redraw();
      }
      if (savedIcon!==draftIcon) {
        localStorage.setItem(iconKey(),draftIcon);
        savedIcon=draftIcon;
      }
    },
  };
}
window.soundwaveNames=createNameStyles();
