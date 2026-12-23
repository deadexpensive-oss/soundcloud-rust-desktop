'use strict';

// Loaded on the first click. Keep the music screen and its playback state
// intact. All peer and message data are transient, never in Web storage.
window.createDirectView = function createDirectView({request,errors,displayName,unread,names}) {
  const pane=$('#direct-pane'), nav=$('#direct-open'), main=$('main');
  const compact=matchMedia('(max-width:925px)');
  const time=new Intl.DateTimeFormat('ru-RU',{hour:'2-digit',minute:'2-digit'});
  const shortDate=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'short'});
  const fullDate=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'long',year:'numeric'});
  const drafts=new Map();
  const maxRows=96;
  const paths={
    write:'M13 5H6a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-7M15 5l3-3 4 4-3 3m-4-4-6.5 6.5L8 16l4.5-.5L19 9m-4-4 4 4',
    back:'m14 5-7 7 7 7',close:'m6 6 12 12M18 6 6 18',down:'M12 4v15m-7-7 7 7 7-7',
    search:'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5',
    bubbles:'M20 10.5C20 15.2 16.3 18 11.6 18a10 10 0 0 1-3.7-.7L3 19l1.5-4A7.4 7.4 0 0 1 3 10.5C3 6.2 6.7 3 11.6 3S20 6.2 20 10.5Zm-12-1.6h7M8 12.4h4.5',
    send:'M12 20V4m-7 7 7-7 7 7',sent:'m5 12 4 4L19 6',
    more:'M5 11.8v.4m7-.4v.4m7-.4v.4',
  };
  function el(tag,cls,text) {
    const node=document.createElement(tag);
    if (cls) node.className=cls;
    if (text!==undefined) node.textContent=text;
    return node;
  }
  function icon(key) {
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 24 24');
    svg.setAttribute('aria-hidden','true');
    const path=document.createElementNS(svg.namespaceURI,'path');
    path.setAttribute('d',paths[key]);
    svg.append(path);
    return svg;
  }
  function button(label,fn,cls='',symbol) {
    const node=el('button',cls);
    node.type='button';
    if (symbol) {
      node.append(icon(symbol));
      node.title=label;
      node.setAttribute('aria-label',label);
    } else node.textContent=label;
    node.onclick=fn;
    return node;
  }
  function avatar(peer) {
    const face=el('span','dm-avatar',Array.from(peer.username)[0]?.toLocaleUpperCase());
    face.dataset.tone=String(Array.from(peer.username).reduce((n,c)=>n+c.charCodeAt(0),0)%5);
    face.setAttribute('aria-hidden','true');
    return face;
  }
  function nickname(peer) {
    return displayName(peer.username,peer.vape===true,peer.nameStyle);
  }
  function dayLabel(stamp,short=false) {
    const day=new Date(stamp).toDateString(), today=new Date();
    if (today.toDateString()===day) return short?time.format(stamp):'Сегодня';
    today.setDate(today.getDate()-1);
    if (today.toDateString()===day) return 'Вчера';
    return short?shortDate.format(stamp):fullDate.format(stamp);
  }
  function errorMessage(err) {
    const seconds=Number(err.data?.retryAfter);
    if (seconds>0) return 'Попробуй ещё раз через '+seconds+' с.';
    return errors[err.code]||'Нет связи с сервером soundwave.';
  }
  function nonce() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
  }

  let chat,dialogs=[],more=false,musicY=0,lastPeer=null;
  let inboxVersion=0,queryVersion=0,inboxBusy=false,needInbox=false;
  let searchTimer,refreshTimer,disconnected=false;
  const rail=el('aside','dm-rail');
  const title=el('header','dm-title');
  const compose=button('Новый диалог',startSearch,'dm-round','write');
  title.append(el('h2','','Сообщения'),compose);
  const find=el('div','dm-find');
  const search=el('input');
  search.setAttribute('aria-label','Найти по нику soundwave');
  search.placeholder='Найти по нику';
  search.maxLength=32;
  search.autocomplete='off';
  search.spellcheck=false;
  const clear=button('Очистить поиск',()=>clearSearch(true),'dm-round','close');
  clear.hidden=true;
  find.append(icon('search'),search,clear);
  const listLabel=el('div','dm-section','Диалоги');
  const list=el('div','dm-rows');
  const network=el('p','dm-network','Восстанавливаем связь…');
  network.hidden=true;
  rail.append(title,find,network,listLabel,list);
  const panel=el('section','dm-conversation');
  panel.setAttribute('aria-label','Переписка');
  const intro=el('div','dm-intro');
  const symbol=el('div','dm-symbol');
  symbol.append(icon('bubbles'));
  intro.append(symbol,el('h3','','Личные сообщения'),
    el('p','','Найди друга по нику в soundwave или выбери диалог слева.'),
    button('Найти собеседника',startSearch,'dm-primary'));
  const talk=el('div','dm-talk');
  talk.hidden=true;
  const header=el('header','dm-heading');
  const back=button('К диалогам',backToList,'dm-round dm-back','back');
  const identity=el('div','dm-person');
  const options=button('Действия с диалогом',toggleOptions,'dm-round dm-more','more');
  options.setAttribute('aria-expanded','false');
  header.append(back,identity,options);
  const privacy=el('div','dm-privacy');
  privacy.hidden=true;
  const history=el('div','dm-scroll');
  history.tabIndex=0;
  history.setAttribute('aria-label','История переписки');
  const previous=button('Загрузить предыдущие',()=>loadChat(chat,'older'),'dm-previous');
  const transcript=el('div','dm-log');
  transcript.setAttribute('role','log');
  transcript.setAttribute('aria-label','Сообщения диалога');
  const notice=el('p','dm-empty');
  const bottom=button('К новым сообщениям',()=>jumpToLatest(),'dm-jump');
  bottom.prepend(icon('down'));
  bottom.hidden=true;
  history.append(previous,transcript,notice);
  const logWrapper=el('div','dm-timeline');
  logWrapper.append(history,bottom);
  const status=el('div','dm-status');
  status.setAttribute('role','status');
  status.hidden=true;
  const footer=el('div','dm-compose');
  const form=el('form','dm-form');
  const field=el('textarea');
  field.rows=1;
  field.setAttribute('aria-label','Текст сообщения');
  field.placeholder='Сообщение…';
  field.autocomplete='off';
  field.maxLength=2000;
  const counter=el('small','dm-length');
  const submit=button('Отправить сообщение',null,'dm-send','send');
  submit.type='submit';
  const unavailable=el('div','dm-unavailable');
  unavailable.hidden=true;
  form.append(field,counter,submit);
  footer.append(form,unavailable);
  talk.append(header,privacy,logWrapper,status,footer);
  panel.append(intro,talk);
  pane.append(rail,panel);

  function row(peer,last,count=0) {
    const item=button('',()=>choose(peer,true),'dm-row');
    item.dataset.peer=peer.id;
    item.setAttribute('aria-label','Диалог с '+peer.username);
    item.title=peer.username;
    if (chat?.peer.id===peer.id) item.setAttribute('aria-current','true');
    const info=el('span','dm-info');
    const top=el('span','dm-line');
    top.append(nickname(peer));
    if (last) top.append(el('time','',dayLabel(last.at,true)));
    const snippet=el('span','dm-line');
    let copy=last ? (last.mine?'Вы · ':'')+last.text : 'Написать сообщение';
    if (peer.blocked) copy='Вы заблокировали собеседника';
    else if (!peer.canWrite) copy='Переписка недоступна';
    else if (drafts.get(peer.id)?.text) copy='Черновик · '+drafts.get(peer.id).text;
    snippet.append(el('span','dm-preview',copy));
    if (count) snippet.append(el('span','dm-count',count>99?'99+':count));
    info.append(top,snippet);
    item.append(avatar(peer),info);
    return item;
  }
  function setList(...nodes) {
    list.replaceChildren(...nodes);
    names.cleanup();
  }
  function showInbox() {
    if (search.value.trim() || pane.hidden) return;
    listLabel.textContent='Диалоги';
    const old=list.scrollTop;
    if (!dialogs.length) setList(el('p','dm-empty','Пока нет диалогов. Введи ник, чтобы начать переписку.'));
    else {
      const rows=dialogs.map(entry=>row(entry.peer,entry.last,entry.unread));
      if (more) rows.push(button('Ещё диалоги',()=>loadInbox(true),'dm-previous'));
      setList(...rows);
    }
    list.scrollTop=old;
  }
  async function loadInbox(append=false) {
    if (pane.hidden) return;
    if (inboxBusy) { if (!append) needInbox=true; return; }
    const version=++inboxVersion;
    inboxBusy=true;
    const before=append?dialogs.at(-1)?.last.id||0:0;
    try {
      const result=await request('direct/inbox',{before});
      if (version!==inboxVersion || pane.hidden) return;
      if (append) dialogs.push(...result.dialogs);
      else {
        const last=result.dialogs.at(-1)?.last.id;
        const remember=dialogs.length>result.dialogs.length && result.more;
        const next=remember?dialogs.filter(d=>d.last.id<last && !result.dialogs.some(a=>a.peer.id===d.peer.id)):[];
        dialogs=[...result.dialogs,...next];
      }
      more=result.more && (append || dialogs.length===result.dialogs.length || more);
      unread(result.unread);
      showInbox();
    } catch (error) {
      if (version===inboxVersion && !search.value.trim()) setList(el('p','dm-empty',errorMessage(error)),
        button('Повторить',()=>loadInbox(),'dm-previous'));
    } finally {
      if (version===inboxVersion) {
        inboxBusy=false;
        if (needInbox) {needInbox=false;loadInbox();}
      }
    }
  }
  function clearSearch(focus=false) {
    clearTimeout(searchTimer);
    queryVersion++;
    search.value='';
    clear.hidden=true;
    showInbox();
    if (focus) search.focus();
  }
  function searchNames() {
    const version=++queryVersion;
    clearTimeout(searchTimer);
    const query=search.value.trim().replace(/^@/,'');
    clear.hidden=!search.value;
    if (!search.value.trim()) return showInbox();
    listLabel.textContent='Люди в soundwave';
    if (query.length<2) return setList(el('p','dm-empty','Введи хотя бы две буквы ника.'));
    setList(el('p','dm-empty','Ищем…'));
    searchTimer=setTimeout(async()=>{
      try {
        const {people}=await request('direct/search',{query});
        if (version!==queryVersion) return;
        if (!people.length) setList(el('p','dm-empty','Никого не нашли. Проверь ник soundwave.'));
        else setList(...people.map(peer=>row(peer)));
        list.scrollTop=0;
      } catch (error) {
        if (version===queryVersion) setList(el('p','dm-empty',errorMessage(error)),button('Повторить',searchNames,'dm-previous'));
      }
    },240);
  }
  search.oninput=searchNames;
  search.onkeydown=event=>{
    if (event.key==='Enter' && !event.isComposing) list.querySelector('.dm-row')?.click();
  };
  list.onscroll=()=>{
    if (!inboxBusy && more && !search.value.trim() && list.scrollTop+list.clientHeight>list.scrollHeight-60) loadInbox(true);
  };
  function startSearch() {
    backToList();
    search.focus({preventScroll:true});
    search.select();
  }

  function tell(message='',retry=null) {
    status.replaceChildren();
    status.hidden=!message;
    if (message) status.append(el('span','',message));
    if (retry) status.append(button('Повторить',retry));
  }
  function closeOptions() {
    const refocus=privacy.contains(document.activeElement);
    options.setAttribute('aria-expanded','false');
    privacy.hidden=true;
    privacy.replaceChildren();
    if (refocus && !options.hidden) options.focus({preventScroll:true});
  }
  function toggleOptions() {
    if (!privacy.hidden) {closeOptions();return;}
    const current=chat;
    if (!current || current.blocking) return;
    const blocked=!current.peer.blocked;
    const copy=blocked?'Заблокировать собеседника? Вы не сможете писать друг другу. История останется.':
      'Разблокировать собеседника и разрешить сообщения?';
    const cancel=button('Отмена',closeOptions);
    const commit=button(blocked?'Заблокировать':'Разблокировать',async()=>{
      if (current!==chat || current.blocking) return;
      commit.disabled=current.blocking=true;
      try {
        const result=await request('direct/block',{peer:current.peer.id,blocked});
        if (chat!==current) return;
        closeOptions();
        unread(result.unread);
        renderPeer(result.peer);
        refresh();
      } catch (err) {
        if (chat===current) tell(errorMessage(err));
      } finally {current.blocking=commit.disabled=false;}
    },blocked?'dm-danger':'dm-primary');
    privacy.replaceChildren(el('span','',copy),cancel,commit);
    options.setAttribute('aria-expanded','true');
    privacy.hidden=false;
    cancel.focus();
  }
  function renderPeer(peer) {
    chat.peer=peer;
    identity.replaceChildren(avatar(peer),nickname(peer));
    options.hidden=!chat.rows.length || (!peer.canWrite && !peer.blocked);
    form.hidden=!peer.canWrite;
    unavailable.hidden=!!peer.canWrite;
    unavailable.replaceChildren();
    if (peer.blocked) {
      unavailable.append(el('span','','Собеседник заблокирован.'),button('Разблокировать',toggleOptions));
    } else if (!peer.canWrite) unavailable.textContent='Отправка сообщений недоступна.';
    names.cleanup();
  }
  function messageRow(message,grouped) {
    const bubble=el('div','dm-bubble'+(message.mine?' dm-mine':'')+(grouped?' dm-grouped':''));
    bubble.dataset.id=message.id;
    const text=el('span','dm-text',message.text);
    text.dir='auto';
    const date=el('time','',time.format(message.at));
    date.title=fullDate.format(message.at)+' · '+date.textContent;
    date.dateTime=new Date(message.at).toISOString();
    if (message.mine) date.append(icon('sent'));
    bubble.append(text,date);
    return bubble;
  }
  function renderHistory(current,stick,append=0) {
    // Keep the first visible message at the same pixel when prepending a page.
    let anchor, offset;
    if (!stick && !append) {
      const top=history.getBoundingClientRect().top;
      for (const node of transcript.children) {
        if (node.dataset.id && node.getBoundingClientRect().bottom>top) {
          anchor=node.dataset.id;
          offset=node.getBoundingClientRect().top;
          break;
        }
      }
    }
    const fragment=document.createDocumentFragment();
    const start=append?current.rows.length-append:0;
    let prior=current.rows[start-1];
    for (const message of current.rows.slice(start)) {
      const day=dayLabel(message.at);
      const sameDay=prior && day===dayLabel(prior.at);
      if (!sameDay) fragment.append(el('div','dm-day',day));
      fragment.append(messageRow(message,sameDay && prior.mine===message.mine && message.at-prior.at<180_000));
      prior=message;
    }
    if (append) transcript.append(fragment);
    else transcript.replaceChildren(fragment);
    previous.hidden=!current.older;
    notice.hidden=!!current.rows.length;
    if (!current.rows.length) notice.textContent='Начни диалог с '+current.peer.username+'.';
    if (stick) history.scrollTop=history.scrollHeight;
    else if (anchor) {
      const node=[...transcript.children].find(n=>n.dataset.id===anchor);
      if (node) history.scrollTop+=node.getBoundingClientRect().top-offset;
    }
    checkScroll();
  }
  const atEnd=()=>history.scrollHeight-history.clientHeight-history.scrollTop<45;
  function canRead() {
    return !pane.hidden && !document.hidden && document.hasFocus() && !$('dialog[open]') &&
      talk.getClientRects().length && atEnd();
  }
  async function read(current) {
    if (!current || current!==chat || !current.unread || current.reading || current.newer || !canRead()) return;
    const through=current.rows.at(-1)?.id;
    if (!through || through<=current.acknowledged) return;
    current.reading=true;
    try {
      const result=await request('direct/read',{peer:current.peer.id,through});
      if (chat!==current) return;
      current.acknowledged=through;
      if (current.rows.at(-1)?.id===through) current.unread=result.remaining;
      unread(result.unread);
      const item=dialogs.find(d=>d.peer.id===current.peer.id);
      if (item) {item.unread=result.remaining;showInbox();}
    } catch { /* A later focus or update retries the same monotonically increasing receipt. */ }
    finally {
      current.reading=false;
      if (current===chat && current.rows.at(-1)?.id>through) read(current);
    }
  }
  function checkScroll() {
    if (!chat || pane.hidden) return;
    const end=atEnd();
    chat.follow=end && !chat.newer;
    bottom.hidden=!chat.newer && (end || !chat.rows.length);
    if (end && !chat.newer) read(chat);
  }
  // Follow the tail when the player opens, the window shrinks or a draft
  // wraps to another line. Never move a reader who scrolled back in time.
  const resize=new ResizeObserver(()=>{
    if (!chat || pane.hidden || !history.clientHeight) return;
    if (chat.follow && !chat.newer) history.scrollTop=history.scrollHeight;
    checkScroll();
  });
  history.onscroll=()=>{
    if (!chat || pane.hidden) return;
    checkScroll();
    if (history.scrollTop<22 && chat.older && !chat.loading) loadChat(chat,'older');
  };
  function jumpToLatest() {
    if (!chat) return;
    if (chat.newer) loadChat(chat,'latest');
    else {history.scrollTop=history.scrollHeight;checkScroll();}
  }
  async function loadChat(current,mode='update') {
    if (!current || chat!==current || pane.hidden) return;
    if (current.loading) {
      if (mode==='latest' || current.queued!=='latest') current.queued=mode;
      return;
    }
    if (mode==='update' && current.newer) {bottom.hidden=false;return;}
    current.loading=true;
    previous.disabled=true;
    const before=mode==='older'?current.rows[0]?.id||0:0;
    const after=mode==='update'?current.rows.at(-1)?.id||0:0;
    try {
      const data=await request('direct/history',{peer:current.peer.id,before,after});
      if (chat!==current) return;
      const stick=!before && (!after || atEnd());
      const incoming=data.messages;
      const changed=!!incoming.length || (!before && !after);
      const append=after && current.rows.length+incoming.length<=maxRows ? incoming.length : 0;
      if (before) {
        const combined=[...incoming,...current.rows];
        current.older=data.more;
        if (combined.length>maxRows) current.newer=true;
        current.rows=combined.slice(0,maxRows);
      } else if (after) {
        if (data.more && stick) { current.queued='latest'; return; }
        if (data.more || (!stick && current.rows.length+incoming.length>maxRows)) {
          current.newer=true;
          bottom.hidden=false;
          return;
        }
        current.rows.push(...incoming);
        if (current.rows.length>maxRows) { current.older=true; current.rows=current.rows.slice(-maxRows); }
      } else {
        current.rows=incoming;
        current.older=data.more;
        current.newer=false;
      }
      current.unread=data.unread;
      if (!current.ready || JSON.stringify(data.peer)!==JSON.stringify(current.peer) ||
          (options.hidden && current.rows.length && data.peer.canWrite)) renderPeer(data.peer);
      current.ready=true;
      if (!current.draft.error) tell();
      if (changed) renderHistory(current,stick,append);
      else checkScroll();
      updateComposer();
      if (current.focus && data.peer.canWrite && !search.value.trim()) field.focus({preventScroll:true});
      current.focus=false;
    } catch (err) {
      if (chat!==current) return;
      if (err.code==='chat_missing') {
        backToList();
        lastPeer=null;
        loadInbox();
        return;
      }
      notice.hidden=true;
      tell(errorMessage(err),()=>loadChat(current,mode));
    } finally {
      current.loading=false;
      if (chat===current) {
        previous.disabled=false;
        const next=current.queued;
        current.queued=null;
        if (next) loadChat(current,next);
      }
    }
  }
  function updateComposer() {
    if (!chat) return;
    const length=Array.from(field.value).length;
    counter.hidden=length<800;
    counter.textContent=length+'/1000';
    counter.classList.toggle('dm-over',length>1000);
    submit.disabled=!chat.ready || chat.draft.sending || !field.value.trim() || length>1000;
    field.style.height='auto';
    if (length) field.style.height=Math.min(105,field.scrollHeight)+'px';
  }
  field.oninput=()=>{
    if (!chat) return;
    const draft=chat.draft;
    draft.text=field.value;
    draft.nonce=null;
    if (draft.error) {draft.error='';tell();}
    updateComposer();
  };
  field.onkeydown=event=>{
    if (event.key!=='Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (!submit.disabled) form.requestSubmit();
  };
  form.onsubmit=async event=>{
    event.preventDefault();
    if (!chat || submit.disabled || !chat.peer.canWrite) return;
    const current=chat, {draft}=current;
    const key=draft.nonce??=nonce();
    const text=draft.text;
    draft.error='';
    draft.sending=true;
    updateComposer();
    tell();
    try {
      await request('direct/send',{peer:current.peer.id,nonce:key,text});
      if (draft.nonce===key) {
        draft.text='';
        draft.nonce=null;
        if (chat?.draft===draft) field.value='';
      }
      if (chat?.draft===draft) {
        field.focus({preventScroll:true});
        if (chat.newer) loadChat(chat,'latest');
        else history.scrollTop=history.scrollHeight;
      }
      refresh();
    } catch (err) {
      if (draft.nonce===key) draft.error=errorMessage(err);
      if (chat?.draft===draft && draft.error) {
        tell(draft.error,()=>form.requestSubmit());
        if (err.code==='chat_restricted' || err.code==='chat_missing') loadChat(chat);
      }
    } finally {
      draft.sending=false;
      if (chat?.draft===draft) updateComposer();
    }
  };

  function releaseChat() {
    resize.disconnect();
    chat=null;
    closeOptions();
    pane.classList.remove('dm-selected');
    intro.hidden=false;
    talk.hidden=true;
    bottom.hidden=true;
    identity.replaceChildren();
    transcript.replaceChildren();
    field.value='';
    notice.textContent='';
    tell();
    names.cleanup();
  }
  function backToList() {
    releaseChat();
    lastPeer=null;
    showInbox();
    search.focus({preventScroll:true});
  }
  function choose(peer,focus) {
    releaseChat();
    lastPeer=peer;
    const draft=drafts.get(peer.id)||{text:'',error:'',nonce:null,sending:false};
    drafts.delete(peer.id);
    drafts.set(peer.id,draft);
    if (drafts.size>24) drafts.delete(drafts.keys().next().value);
    const current=chat={peer,rows:[],draft,focus,acknowledged:0,unread:0};
    clearSearch();
    for (const cell of list.children) {
      if (cell.dataset.peer===peer.id) cell.scrollIntoView({block:'nearest'});
    }
    pane.classList.add('dm-selected');
    talk.hidden=false;
    resize.observe(history);
    intro.hidden=true;
    identity.append(avatar(peer),nickname(peer));
    options.hidden=true;
    notice.hidden=false;
    notice.textContent='Загружаем переписку…';
    previous.hidden=unavailable.hidden=true;
    form.hidden=false;
    field.value=draft.text;
    if (draft.error) tell(draft.error,()=>form.requestSubmit());
    updateComposer();
    loadChat(current,'latest');
  }
  function close(focus=true) {
    if (pane.hidden) return;
    clearTimeout(refreshTimer);
    refreshTimer=null;
    clearTimeout(searchTimer);
    inboxVersion++;
    queryVersion++;
    inboxBusy=needInbox=false;
    dialogs=[];
    more=false;
    releaseChat();
    search.value='';
    clear.hidden=true;
    list.replaceChildren();
    pane.hidden=true;
    main.hidden=false;
    document.body.classList.remove('direct-open');
    nav.setAttribute('aria-expanded','false');
    window.scrollTo(0,musicY);
    syncListEnd();
    if (focus) nav.focus({preventScroll:true});
  }
  function open(peer) {
    if (!pane.hidden) {
      if (peer) choose(peer,true);
      return;
    }
    closeTrackMenu();
    musicY=window.scrollY;
    main.hidden=true;
    pane.hidden=false;
    document.body.classList.add('direct-open');
    nav.setAttribute('aria-expanded','true');
    listLabel.textContent='Диалоги';
    network.hidden=!disconnected;
    setList(el('p','dm-empty','Загрузка…'));
    loadInbox();
    if (peer) choose(peer,true);
    else if (lastPeer && !compact.matches) choose(lastPeer,false);
    else search.focus({preventScroll:true});
  }
  title.prepend(button('Вернуться к музыке',()=>close(),'dm-round dm-exit','back'));
  document.addEventListener('click',event=>{
    if (!pane.hidden && event.target.closest('.sidebar [data-view],.sidebar [data-account-section],#home-brand')) close(false);
  },true);
  document.addEventListener('keydown',event=>{
    if (pane.hidden || event.defaultPrevented || event.isComposing || $('dialog[open]')) return;
    if (event.key==='Escape') {
      if (event.target.closest('.track-menu')) return;
      if (!privacy.hidden) closeOptions();
      else if (search.value) clearSearch(true);
      else if (compact.matches && chat) backToList();
      else close();
    } else if (event.ctrlKey && !event.altKey && !event.shiftKey && ['KeyF','KeyK'].includes(event.code)) {
      if (compact.matches && chat) backToList();
      search.focus();
      search.select();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  },true);
  function refresh() {
    disconnected=false;
    network.hidden=true;
    if (pane.hidden || document.hidden || refreshTimer) return;
    refreshTimer=setTimeout(()=>{
      refreshTimer=null;
      if (pane.hidden || document.hidden) return;
      loadInbox();
      if (chat) loadChat(chat);
    },100);
  }
  window.addEventListener('focus',checkScroll);
  document.addEventListener('visibilitychange',()=>{
    if (!document.hidden && !pane.hidden) {checkScroll(); refresh();}
  });
  document.addEventListener('toggle',event=>{
    if (event.target.matches?.('dialog:not([open])')) checkScroll();
  },true);
  return {
    open,refresh,
    offline() { disconnected=true;network.hidden=false; },
    reset() { close(false);lastPeer=null;drafts.clear(); },
  };
};
