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

  function redraw() {
    const value = draft || base, gradient = !!isGradient();
    paint(preview,draft);
    $('#nick-reset').disabled = !draft;
    first.value = value.from;
    second.value = value.to;
    first.nextElementSibling.textContent = first.value.toUpperCase();
    second.nextElementSibling.textContent = second.value.toUpperCase();
    $('#nick-end').hidden = $('#nick-swap').hidden = $('#name-motion').hidden = !gradient;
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
  $('#nick-reset').onclick=()=>choose(null);
  $('#nick-swap').onclick=()=>choose({...draft,from:second.value,to:first.value});
  first.oninput=second.oninput=()=>choose({...draft||base,from:first.value,to:second.value});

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
      if (!changed()) return;
      draft=saved;
      if (hasChoices) previewIcon(savedIcon);
      redraw();
    },
    async save() {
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
