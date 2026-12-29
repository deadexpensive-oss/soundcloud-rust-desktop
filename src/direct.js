'use strict';

// Loaded on the first click. Keep the music screen and its playback state
// intact. All peer and message data are transient, never in Web storage.
window.createDirectView = function createDirectView({request,errors,displayName,unread,names,prepareChat,lookup,requestCount,joinFriendRoom,showAvatar}) {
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
    personAdd:'M14 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM3 20v-1a7 5 0 0 1 14 0v1M20 8v6m-3-3h6',
    personRemove:'M14 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM3 20v-1a7 5 0 0 1 14 0v1M17 11h6',
    note:'M9 17V5l11-2v12M9 9l11-2M9 17a3.5 3 0 1 1-7 0 3.5 3 0 1 1 7 0Zm11-2a3.5 3 0 1 1-7 0 3.5 3 0 1 1 7 0Z',
    listen:'M3 14v-3a9 9 0 1 1 18 0v3M3 14a2 2 0 0 1 2-2h2v9H5a2 2 0 0 1-2-2zm18 0a2 2 0 0 0-2-2h-2v9h2a2 2 0 0 0 2-2z',
    play:'M7 4.8a1 1 0 0 1 1.5-.86l12 7.2a1 1 0 0 1 0 1.72l-12 7.2A1 1 0 0 1 7 19.2Z',
    pause:'M5 5h5v14H5zm9 0h5v14h-5z',stop:'M5 5h14v14H5z',
    bars:'M3 11v2m3-6v10m3-14v18m3-12v6m3-10v14m3-11v8m3-5v2',
    arrow:'m9 5 7 7-7 7',
    more:'M5 11.8v.4m7-.4v.4m7-.4v.4',
    lock:'M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Zm1 0V7a5 5 0 1 1 10 0v3m-5 4v3',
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
    return showAvatar(face,peer);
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
    if (err.status===404 && err.code==='not_found') return 'На сервере soundwave ещё нет этой версии сообщений.';
    return errors[err.code]||'Нет связи с сервером soundwave.';
  }
  function nonce() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
  }
  // The attachment is inside the existing encrypted message. Never include a
  // private URL, CDN address, stream key or cover URL. The preview resolves
  // the public URN with the recipient's own SoundCloud session on click.
  function trackText(track) {
    if (!track?.public || !canShareTrack(track)) return null;
    const line=value=>Array.from(String(value||'').replace(/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]+/gu,' ')
      .replace(/\s+/gu,' ').trim()).slice(0,200).join('');
    return '♫ '+(line(track.title)||'Трек')+'\n'+(line(track.artist)||'SoundCloud')+'\n'+track.urn;
  }
  function readTrack(message) {
    if (message.protection!=='encrypted' || !message.text.startsWith('♫ ')) return null;
    const [title,artist,urn,extra]=message.text.split('\n',4);
    if (extra!==undefined || !artist || title.length<3 || title.length>402 || artist.length>400 ||
        !/^soundcloud:tracks:[1-9]\d{0,18}$/.test(urn)) return null;
    return {title:title.slice(2),artist,urn};
  }
  function trackLabel(track) {
    const text=el('span','dm-song-name');
    text.append(el('strong','',track.title),el('span','',track.artist));
    return text;
  }
  async function deliverTrack(peer,text,key,current) {
    const reply=await request('direct/recipient',{peer:peer.id});
    if (!current()) return;
    if (reply.peer?.id!==peer.id || reply.peer.canWrite!==true || reply.peer.blocked)
      throw Object.assign(Error(),{code:'chat_restricted'});
    if (reply.peer.protection!=='encrypted')
      throw Object.assign(Error(),{code:reply.peer.protection==='changed'?'key_conflict':'peer_update_required'});
    const result=await request('direct/send',{peer:peer.id,text,nonce:key});
    if (result.sent!==true) throw Object.assign(Error(),{code:'message_changed'});
  }

  let sharing;
  function closeShare() {
    if (!sharing) return;
    const {modal,timer,controller}=sharing;
    sharing=null;
    clearTimeout(timer);
    controller.abort();
    if (modal.open) modal.close();
    modal.remove();
    names.cleanup();
  }
  function share(track) {
    if (!canShareTrack(track) || sharing || $('dialog[open]')) return;
    const modal=el('dialog');
    modal.id='dm-share';
    modal.setAttribute('aria-labelledby','dm-share-title');
    const state=sharing={modal,query:0,controller:new AbortController(),sending:false,selected:null,keys:new Map()};
    const current=()=>sharing===state && modal.open;
    const titleBar=el('header','dm-safe-bar');
    const heading=el('h3','','Поделиться треком');
    heading.id='dm-share-title';
    const dismiss=button('Закрыть',closeShare,'dm-round','close');
    titleBar.append(heading,dismiss);
    const song=el('div','dm-share-song');
    const art=el('span','dm-note');
    art.append(icon('note'));
    if (track.artwork) {
      const img=el('img');
      img.alt='';
      art.append(img);
      setCoverImage(img,track.artwork);
    }
    song.append(art,trackLabel(track));
    if (track.duration) song.append(el('span','dm-song-duration',durationText(track.duration)));
    const filter=el('div','dm-find');
    const input=el('input');
    input.placeholder='Найти по нику soundwave';
    input.setAttribute('aria-label',input.placeholder);
    input.maxLength=33;
    input.autocomplete='off';
    input.spellcheck=false;
    input.disabled=true;
    const clearQuery=button('Очистить поиск',()=>{input.value='';findPeople();input.focus();},'dm-round','close');
    clearQuery.hidden=true;
    filter.append(icon('search'),input,clearQuery);
    const results=el('div','dm-rows');
    results.setAttribute('role','group');
    results.setAttribute('aria-label','Выбери получателя');
    const hint=el('div','dm-share-hint');
    hint.setAttribute('role','status');
    const footer=el('footer','dm-share-footer');
    const send=button('Отправить',sendTrack,'dm-primary');
    send.disabled=true;
    footer.append(hint,send);
    modal.append(titleBar,song,filter,results,footer);
    document.body.append(modal);
    modal.oncancel=event=>{if (state.sending) event.preventDefault();};
    modal.onclose=()=>{if (state===sharing) closeShare();};
    modal.showModal();
    function note(text,error=false) {
      hint.classList.toggle('dm-error',error);
      hint.replaceChildren();
      if (!error) hint.append(icon('lock'));
      hint.append(el('span','',text));
      hint.title=text;
    }
    function rows(...items) {
      results.replaceChildren(...items);
      results.scrollTop=0;
      names.cleanup();
    }
    function chooseRecipient(peer,cell) {
      if (state.sending || !current()) return;
      for (const other of results.querySelectorAll('[aria-pressed="true"]')) other.setAttribute('aria-pressed','false');
      state.selected=peer;
      cell.setAttribute('aria-pressed','true');
      send.disabled=false;
      note('Для '+peer.username);
    }
    function recipient(peer) {
      const cell=button('',()=>chooseRecipient(peer,cell),'dm-recipient');
      cell.setAttribute('aria-pressed','false');
      cell.setAttribute('aria-label','Выбрать '+peer.username);
      cell.append(avatar(peer),nickname(peer),icon('sent'));
      return cell;
    }
    function findPeople() {
      if (state.sending || !current()) return;
      const version=++state.query;
      clearTimeout(state.timer);
      const query=input.value.trim().replace(/^@/,'');
      clearQuery.hidden=!input.value;
      state.selected=null;
      send.disabled=true;
      note('Сквозное шифрование');
      if (!query) {
        const nodes=[];
        const seen=new Set();
        for (const [source,label] of [['friends','Друзья'],['recent','Недавние диалоги']]) {
          const peers=state.directory[source].filter(peer=>{
            if (!peer.canWrite || peer.blocked || seen.has(peer.id)) return false;
            seen.add(peer.id);
            return true;
          });
          if (peers.length) nodes.push(el('div','dm-section',label),...peers.map(recipient));
        }
        if (!nodes.length) nodes.push(el('p','dm-empty','Найди человека по нику, чтобы отправить ему трек.'));
        rows(...nodes);
        return;
      }
      if (query.length<2) return rows(el('p','dm-empty','Введи хотя бы две буквы ника.'));
      rows(el('p','dm-empty','Ищем…'));
      state.timer=setTimeout(async()=>{
        try {
          const data=await request('direct/search',{query});
          if (!current() || version!==state.query) return;
          const people=data.people.filter(peer=>peer.canWrite && !peer.blocked);
          if (!people.length) rows(el('p','dm-empty','Никого не нашли. Проверь ник soundwave.'));
          else rows(...people.map(recipient));
        } catch (error) {
          if (current() && version===state.query) rows(el('p','dm-empty',errorMessage(error)),button('Повторить',findPeople));
        }
      },240);
    }
    input.oninput=findPeople;
    input.onkeydown=event=>{
      if (event.isComposing || !['Enter','ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      const first=results.querySelector('.dm-recipient');
      if (event.key==='Enter') first?.click();
      first?.focus();
    };
    async function load() {
      rows(el('p','dm-empty','Загружаем получателей…'));
      note('Сквозное шифрование');
      try {
        await prepareChat();
        if (!current()) return;
        let publicTrack=track;
        if (!track.public) {
          try { publicTrack=await lookup(track.urn,state.controller.signal); }
          catch { throw Object.assign(Error(),{code:'share_unavailable'}); }
        }
        if (!current()) return;
        state.text=trackText(publicTrack);
        if (!state.text || publicTrack.urn!==track.urn) throw Object.assign(Error(),{code:'share_unavailable'});
        rememberSong(publicTrack);
        state.directory=await request('direct/friends',{view:'share'});
        if (!current()) return;
        modal.classList.toggle('dm-short',state.directory.friends.length+state.directory.recent.length<3);
        input.disabled=false;
        findPeople();
        input.focus();
      } catch (error) {
        if (!current()) return;
        const locked=error.code==='recovery_required';
        const action=locked?button('Открыть сообщения',()=>{closeShare();open();}):button('Повторить',load);
        rows(el('p','dm-empty',errorMessage(error)),action);
        note('Трек не отправлен',true);
      }
    }
    async function sendTrack() {
      const peer=state.selected;
      if (state.sending || !current() || !peer || !state.text || send.disabled) return;
      // Reuse the operation ID if confirmation was lost. Never retry on our own.
      const key=state.keys.get(peer.id)??nonce();
      state.keys.set(peer.id,key);
      state.sending=send.disabled=input.disabled=dismiss.disabled=clearQuery.disabled=results.inert=true;
      note('Отправляем…');
      try {
        await deliverTrack(peer,state.text,key,current);
        if (!current()) return;
        state.sending=dismiss.disabled=false;
        heading.textContent='Трек отправлен';
        filter.remove();
        results.remove();
        note('Для '+peer.username);
        send.textContent='Открыть чат';
        send.onclick=()=>{closeShare();open(peer);};
        send.disabled=false;
        dismiss.focus();
        refresh(false);
      } catch (error) {
        if (!current()) return;
        state.sending=send.disabled=input.disabled=dismiss.disabled=clearQuery.disabled=results.inert=false;
        note(errorMessage(error),true);
      }
    }
    load();
  }

  let chat,dialogs=[],more=false,musicY=0,lastPeer=null;
  let inboxVersion=0,queryVersion=0,inboxBusy=false,needInbox=false;
  let searchTimer,refreshTimer,disconnected=false;
  let unlocked=false,opening=0,privateTimer,privateVersion=0;
  let friendsActive=false,friendVersion=0,friendData=null,needFriends=false,refreshAfterSearch=false;
  const friendWrites=new Set();
  const rail=el('aside','dm-rail');
  const title=el('header','dm-title');
  const compose=button('Новый диалог',startSearch,'dm-round','write');
  const security=button('Защита переписки',()=>openSecurity(unlocked?'info':'restore'),'dm-round','lock');
  title.append(el('h2','','Сообщения'),security,compose);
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
  const tabs=el('div','dm-tabs');
  const inboxTab=button('Диалоги',()=>switchTab(false));
  const friendsTab=button('Друзья',()=>switchTab(true));
  const requests=el('span','dm-count');
  friendsTab.append(requests);
  tabs.append(inboxTab,friendsTab);
  const friendNotice=el('div','dm-network');
  friendNotice.setAttribute('role','status');
  friendNotice.hidden=true;
  const listLabel=el('div','dm-section','Диалоги');
  const list=el('div','dm-rows');
  const network=el('p','dm-network','Восстанавливаем связь…');
  network.hidden=true;
  rail.append(title,find,tabs,network,friendNotice,listLabel,list);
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
  const contactTools=el('div','dm-friend-tools');
  const options=button('Действия с диалогом',toggleOptions,'dm-round dm-more','more');
  options.setAttribute('aria-expanded','false');
  header.append(back,identity,contactTools,options);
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
  field.className='dm-editor';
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
  const safe=el('dialog','dm-security');
  safe.setAttribute('aria-labelledby','dm-security-title');
  pane.append(rail,panel,safe);
  function clearSecurity() {
    privateVersion++;
    clearTimeout(privateTimer);
    for (const input of safe.querySelectorAll('input,textarea')) input.value='';
    safe.replaceChildren();
  }
  function closeSecurity() {
    clearSecurity();
    if (safe.open) safe.close();
  }
  safe.addEventListener('close',()=>{if (!safe.open) clearSecurity();});
  function openSecurity(mode) {
    clearSecurity();
    const version=privateVersion;
    const restoring=mode==='restore', info=mode==='info';
    const label=restoring?'Восстановить переписку':info?'Защита переписки':'Личный код';
    const heading=el('h3','',label);
    heading.id='dm-security-title';
    const bar=el('header','dm-safe-bar');
    bar.append(heading,button('Закрыть',closeSecurity,'dm-round','close'));
    safe.append(bar);
    if (info) {
      safe.append(el('p','','Новые сообщения шифруются на этом ПК. Сервер хранит зашифрованный текст и данные о том, кто и когда писал.'),
        el('p','','Для переноса на другой ПК сохрани личный код в менеджере паролей. Без него и доступа к этому ПК восстановить переписку не получится.'),
        button('Показать личный код',()=>openSecurity('export'),'dm-primary'));
    } else {
      const copy=el('p','',restoring
        ?'На старом ПК открой «Сообщения» → замок → «Показать личный код». Введи его здесь. Код останется на этом ПК.'
        :'Введи пароль soundwave, чтобы показать код для переноса переписки.');
      const entry=el('form','dm-safe-form');
      const input=el('input');
      input.type='password';
      input.autocomplete='off';
      input.required=true;
      input.spellcheck=false;
      input.maxLength=restoring?64:256;
      input.placeholder=restoring?'Личный код SW2-…':'Пароль soundwave';
      input.setAttribute('aria-label',input.placeholder);
      const action=button(restoring?'Восстановить':'Показать код',null,'dm-primary');
      action.type='submit';
      const problem=el('p','dm-safe-error');
      problem.setAttribute('role','alert');
      entry.append(input,problem,action);
      safe.append(copy,entry);
      entry.onsubmit=async event=>{
        event.preventDefault();
        if (version!==privateVersion || action.disabled) return;
        if (restoring && !/^SW2-[A-Za-z0-9_-]{43}$/.test(input.value.trim())) {
          problem.textContent=errors.invalid_recovery;
          return;
        }
        action.disabled=true;
        const pending=restoring?request('direct/restore',{code:input.value.trim()}):request('direct/export',{password:input.value});
        input.value='';
        input.disabled=true;
        problem.textContent='';
        try {
          const result=await pending;
          if (version!==privateVersion || !safe.open || document.hidden) return;
          if (restoring && result.ready) {
            closeSecurity();
            unlock(lastPeer);
            return;
          }
          if (restoring || !/^SW2-[A-Za-z0-9_-]{43}$/.test(result.code)) throw Error();
          copy.textContent='Сохрани код в менеджере паролей. Любой, у кого есть этот код и доступ к аккаунту, сможет читать переписку. Через минуту окно закроется.';
          const code=el('textarea','dm-backup-code');
          code.setAttribute('aria-label','Личный код восстановления');
          code.spellcheck=false;
          code.readOnly=true;
          code.value=result.code;
          result.code='';
          entry.replaceChildren(code,button('Выделить код',()=>code.select()),button('Готово',closeSecurity,'dm-primary'));
          privateTimer=setTimeout(closeSecurity,60000);
        } catch (err) {
          if (version!==privateVersion) return;
          problem.textContent=errorMessage(err);
          action.disabled=input.disabled=false;
          input.focus();
        }
      };
    }
    if (!safe.open) safe.showModal();
    safe.querySelector('input')?.focus();
  }

  function syncTabs() {
    const pending=requestCount();
    requests.hidden=!pending;
    requests.textContent=String(pending);
    inboxTab.setAttribute('aria-pressed',String(!friendsActive));
    friendsTab.setAttribute('aria-pressed',String(friendsActive));
    inboxTab.disabled=friendsTab.disabled=!unlocked;
  }
  function switchTab(friends) {
    if (!unlocked) return;
    friendsActive=friends;
    refreshAfterSearch=false;
    friendNotice.hidden=true;
    syncTabs();
    clearSearch();
    list.scrollTop=0;
    if (friends) loadFriends();
    else loadInbox();
  }
  function friendActions(peer,container) {
    container.replaceChildren();
    if (!peer.canWrite) return;
    const status=peer.friendship?.status;
    function add(label,action,symbol,cls='') {
      const control=button(label,()=>{
        if (action==='remove') {
          const no=button('Отмена',()=>friendActions(peer,container),'dm-round','close');
          const yes=button('Удалить из друзей',()=>editFriend(peer,action),'dm-danger');
          container.replaceChildren(yes,no);
          no.focus();
        } else editFriend(peer,action);
      },'dm-round '+cls,symbol);
      control.disabled=friendWrites.has(peer.id);
      control.dataset.friendAction=action;
      container.append(control);
    }
    if (status==='incoming') {
      add('Принять заявку','accept','sent','dm-accept');
      add('Отклонить заявку','decline','close');
    } else if (status==='outgoing') add('Отозвать заявку','cancel','close');
    else if (status==='friends') {
      if (peer.openRoom && joinFriendRoom) {
        const play=button('Присоединиться к комнате '+peer.username,()=>joinFriendRoom(peer),'dm-round dm-listen','listen');
        play.disabled=friendWrites.has(peer.id);
        container.append(play);
      }
      add('Удалить из друзей','remove','personRemove');
    }
    else add('Добавить в друзья','request','personAdd','dm-accept');
  }
  async function editFriend(peer,action) {
    if (!unlocked || friendWrites.has(peer.id)) return;
    const version=opening;
    friendWrites.add(peer.id);
    let applied=false;
    friendNotice.hidden=true;
    try {
      const result=await request('direct/friend',{peer:peer.id,action,ticket:peer.friendship?.ticket??null});
      if (version!==opening) return;
      applied=true;
      peer.friendship=result.friendship;
      if (chat?.peer.id===peer.id) chat.peer.friendship=result.friendship;
    } catch (error) {
      if (version!==opening) return;
      if (chat?.peer.id===peer.id) tell(errorMessage(error));
      else {
        friendNotice.hidden=false;
        friendNotice.textContent=errorMessage(error);
      }
    } finally {
      if (version===opening) {
        friendWrites.delete(peer.id);
        if (chat?.peer.id===peer.id) friendActions(chat.peer,contactTools);
        if (applied) {
          if (friendData) {
            for (const group of ['friends','outgoing','incoming'])
              friendData[group]=friendData[group].filter(p=>p.id!==peer.id);
            if (peer.friendship) friendData[peer.friendship.status].unshift(peer);
            showFriends();
          }
          if (search.value.trim()) {
            const item=Array.from(list.querySelectorAll('.dm-row')).find(n=>n.dataset.peer===peer.id);
            item?.closest('.dm-contact')?.replaceWith(contactRow(peer));
            names.cleanup();
          }
        } else {
          if (friendsActive) loadFriends();
          if (search.value.trim()) searchNames();
        }
      }
    }
  }
  function contactRow(peer) {
    const wrapper=el('div','dm-contact');
    const tools=el('div','dm-friend-tools');
    friendActions(peer,tools);
    const item=row(peer);
    if (peer.canWrite && peer.openRoom && peer.friendship?.status==='friends') {
      wrapper.classList.add('dm-hosting');
      item.querySelector('.dm-preview').textContent='Открытая комната';
    } else if (peer.canWrite) item.querySelector('.dm-preview').textContent=({
      incoming:'Хочет дружить',outgoing:'Заявка отправлена',friends:'В друзьях'
    })[peer.friendship?.status]||'Написать сообщение';
    wrapper.append(item,tools);
    return wrapper;
  }
  function showFriends() {
    if (pane.hidden || !friendsActive || search.value.trim()) return;
    listLabel.hidden=true;
    if (!friendData) return setList(el('p','dm-empty','Загружаем друзей…'));
    const old=list.scrollTop;
    const nodes=[];
    for (const [field,label] of [['incoming','Заявки'],['friends','Мои друзья'],['outgoing','Отправленные']]) {
      const group=friendData[field];
      if (group.length) nodes.push(el('div','dm-section',label+' · '+group.length),...group.map(contactRow));
    }
    if (!nodes.length) nodes.push(el('p','dm-empty','Введи ник в поиске выше и нажми на значок с плюсом, чтобы добавить друга.'));
    setList(...nodes);
    list.scrollTop=old;
  }
  async function loadFriends() {
    if (!unlocked || pane.hidden || !friendsActive) return;
    const version=++friendVersion;
    try {
      const data=await request('direct/friends',{view:'list'});
      if (version!==friendVersion || pane.hidden) return;
      friendData=data;
      showFriends();
    } catch (error) {
      if (version!==friendVersion || !friendsActive || search.value.trim()) return;
      setList(el('p','dm-empty',errorMessage(error)),button('Повторить',loadFriends,'dm-previous'));
    }
  }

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
    const preview=last?.protection==='encrypted' && last.text.startsWith('♫ ')
      ?last.text.split(' soundcloud:tracks:')[0]:last?.text;
    let copy=last ? (last.mine?'Вы · ':'')+preview : 'Написать сообщение';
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
    if (refreshAfterSearch) {
      refreshAfterSearch=false;
      if (friendsActive) loadFriends();
      else loadInbox();
    }
    if (friendsActive) return showFriends();
    listLabel.hidden=true;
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
    if (pane.hidden || !unlocked) return;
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
      if (version===inboxVersion && !friendsActive && !search.value.trim()) setList(el('p','dm-empty',errorMessage(error)),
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
  function searchNames(quiet=false) {
    const version=++queryVersion;
    clearTimeout(searchTimer);
    const query=search.value.trim().replace(/^@/,'');
    clear.hidden=!search.value;
    if (!search.value.trim()) return showInbox();
    listLabel.hidden=false;
    listLabel.textContent='Люди в soundwave';
    if (query.length<2) return setList(el('p','dm-empty','Введи хотя бы две буквы ника.'));
    if (quiet!==true) setList(el('p','dm-empty','Ищем…'));
    searchTimer=setTimeout(async()=>{
      try {
        const {people}=await request('direct/search',{query});
        if (version!==queryVersion) return;
        const top=quiet===true?list.scrollTop:0;
        if (!people.length) setList(el('p','dm-empty','Никого не нашли. Проверь ник soundwave.'));
        else setList(...people.map(contactRow));
        list.scrollTop=top;
      } catch (error) {
        if (version===queryVersion) setList(el('p','dm-empty',errorMessage(error)),button('Повторить',searchNames,'dm-previous'));
      }
    },240);
  }
  search.oninput=()=>searchNames();
  search.onkeydown=event=>{
    if (event.key==='Enter' && !event.isComposing) list.querySelector('.dm-row')?.click();
  };
  list.onscroll=()=>{
    if (!friendsActive && !inboxBusy && more && !search.value.trim() && list.scrollTop+list.clientHeight>list.scrollHeight-60) loadInbox(true);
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
    friendActions(peer,contactTools);
    identity.replaceChildren(avatar(peer),nickname(peer));
    options.hidden=!chat.rows.length || (!peer.canWrite && !peer.blocked);
    const encrypted=peer.protection==='encrypted';
    form.hidden=!peer.canWrite || !encrypted;
    unavailable.hidden=!form.hidden;
    unavailable.replaceChildren();
    if (peer.blocked) {
      unavailable.append(el('span','','Собеседник заблокирован.'),button('Разблокировать',toggleOptions));
    } else if (!peer.canWrite) unavailable.textContent='Отправка сообщений недоступна.';
    else if (!encrypted) unavailable.append(el('span','',peer.protection==='changed'
      ? errors.key_conflict : 'Собеседнику нужно открыть новую версию soundwave.'),
      button('Проверить',()=>loadChat(chat,'latest')));
    names.cleanup();
  }
  // Covers only come from the local player or a verified public SoundCloud
  // response. Reading a conversation never starts a per-message API lookup.
  const sharedCovers=new Map();
  let pendingSong=null;
  function rememberSong(song) {
    if (!song?.public || song.private || !song.urn || !song.artwork) return;
    sharedCovers.delete(song.urn);
    sharedCovers.set(song.urn,song.artwork);
    if (sharedCovers.size>maxRows) sharedCovers.delete(sharedCovers.keys().next().value);
  }
  function songArt(card) {
    const cover=sharedCovers.get(card.dataset.urn);
    const art=card.querySelector('.dm-note');
    if (!cover || art.dataset.cover===cover) return;
    art.dataset.cover=cover;
    const img=el('img');
    img.alt='';
    img.loading='lazy';
    art.append(img);
    setCoverImage(img,cover);
  }
  function syncSongs() {
    if (!chat || pane.hidden) return;
    const now=playback.queue[playback.index];
    rememberSong(now);
    for (const card of transcript.querySelectorAll('.dm-song')) {
      const urn=card.dataset.urn;
      const selected=now?.urn===urn && !now.private;
      const state=pendingSong?.urn===urn?'loading':!selected?'idle':
        playback.wantsPlay?'playing':playback.attempt?'paused':'idle';
      songArt(card);
      if (card.dataset.state===state) continue;
      card.dataset.state=state;
      const toggle=card.querySelector('.dm-listen');
      const label=state==='loading'?'Отменить':state==='playing'?'Пауза':state==='paused'?'Продолжить':'Прослушать';
      toggle.setAttribute('aria-label',label+' · '+card.querySelector('strong').textContent);
      toggle.title=state==='loading'?'Отменить загрузку':label;
      toggle.replaceChildren(icon(state==='loading'?'stop':state==='playing'?'pause':'play'),el('span','',label));
    }
  }
  window.soundwaveDirectPlayback=syncSongs;
  function cancelSong() {
    pendingSong?.controller.abort();
    pendingSong=null;
  }
  async function listen(urn,card) {
    const cancel=pendingSong?.urn===urn;
    cancelSong();
    card.querySelector('.dm-song-error').hidden=true;
    if (cancel) {syncSongs();return;}
    const current=playback.queue[playback.index];
    if (current?.urn===urn && !current.private) {
      $('#toggle-play').click();
      syncSongs();
      return;
    }
    const task=pendingSong={urn,controller:new AbortController()};
    const controller=playback.controller, queue=playback.queue;
    syncSongs();
    try {
      const track=await lookup(urn,task.controller.signal);
      // A late lookup must not interrupt a newer choice in the player.
      if (pendingSong!==task || !card.isConnected || pane.hidden || controller!==playback.controller ||
          playback.queue!==queue || current!==queue[playback.index]) return;
      if (!track?.public || track.urn!==urn || track.private || !isFullTrack(track)) throw new Error();
      rememberSong(track);
      pendingSong=null;
      // Play immediately in the existing queue, including its shuffle order.
      const order=playbackOrder(),next=order[order.indexOf(current)+1];
      if (next?.urn===urn && !next.private && isFullTrack(next)) {
        void playAt(queue.indexOf(next));
      } else {
        const index=playback.index+1;
        enqueueTrack(track);
        void playAt(index);
      }
    } catch (error) {
      if (pendingSong===task && card.isConnected) {
        const note=card.querySelector('.dm-song-error');
        note.textContent=error.status===401?'Нужно войти в SoundCloud.':'Трек недоступен. Попробуй ещё раз.';
        note.hidden=false;
      }
    } finally {
      if (pendingSong===task)pendingSong=null;
      syncSongs();
    }
  }
  function songCard(track,date) {
    const card=el('div','dm-song');
    card.dataset.urn=track.urn;
    const link=button('',()=>window.soundwaveOpenLink?.({urn:track.urn}),'dm-song-link');
    link.title='Открыть трек · '+track.title+' — '+track.artist;
    link.setAttribute('aria-label',link.title);
    const cover=el('span','dm-note');
    cover.append(icon('bars'));
    link.append(cover,trackLabel(track),icon('arrow'));
    const row=el('div','dm-song-row');
    const play=button('',()=>listen(track.urn,card),'dm-listen');
    const error=el('span','dm-song-error');
    error.setAttribute('role','status');
    error.hidden=true;
    row.append(play,date);
    card.append(link,row,error);
    return card;
  }
  function messageRow(message,grouped) {
    const bubble=el('div','dm-bubble'+(message.mine?' dm-mine':'')+(grouped?' dm-grouped':''));
    bubble.dataset.id=message.id;
    bubble.dataset.protection=message.protection;
    const text=el('span','dm-text',message.text);
    const track=readTrack(message);
    const invite=!track && message.protection==='encrypted' && message.text.length>8 && listeningRoomCode(message.text);
    if (invite) {
      text.replaceChildren(el('strong','','Слушать вместе'), button('Открыть комнату · '+invite,
        ()=>window.soundwaveOpenLink?.({room:invite}),'dm-invite'));
    }
    text.dir='auto';
    const date=el('time','',time.format(message.at));
    date.title=fullDate.format(message.at)+' · '+date.textContent;
    date.dateTime=new Date(message.at).toISOString();
    if (message.protection==='legacy') date.prepend(el('span','dm-legacy','До шифрования'));
    if (message.protection==='encrypted') date.prepend(icon('lock'));
    if (message.mine) date.append(icon('sent'));
    if (track) {
      bubble.classList.add('dm-attachment');
      bubble.append(songCard(track,date));
    } else bubble.append(text,date);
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
    syncSongs();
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
    if (!current || current!==chat || !current.unread || current.reading || current.newer || !canRead()
        || current.rows.some(m=>m.protection==='invalid' && !m.mine)) return;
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
    if(counter.hidden!==(length<800))counter.hidden=length<800;
    if(length>=800){
      const label=length+'/1000';
      if(counter.textContent!==label)counter.textContent=label;
      counter.classList.toggle('dm-over',length>1000);
    }
    const disabled=!chat.ready || chat.peer.protection!=='encrypted' || !chat.peer.canWrite ||
      chat.draft.sending || !field.value.trim() || length>1000;
    if(submit.disabled!==disabled)submit.disabled=disabled;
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
    if (!chat || submit.disabled || !chat.peer.canWrite || chat.peer.protection!=='encrypted') return;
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
      refresh(false);
    } catch (err) {
      if (draft.nonce===key) draft.error=errorMessage(err);
      if (chat?.draft===draft && draft.error) {
        tell(draft.error,()=>form.requestSubmit());
        if (['chat_restricted','chat_missing','key_conflict','peer_update_required'].includes(err.code)) loadChat(chat);
      }
    } finally {
      draft.sending=false;
      if (chat?.draft===draft) updateComposer();
    }
  };

  function releaseChat() {
    resize.disconnect();
    cancelSong();
    chat=null;
    closeOptions();
    pane.classList.remove('dm-selected');
    intro.hidden=false;
    talk.hidden=true;
    bottom.hidden=true;
    identity.replaceChildren();
    contactTools.replaceChildren();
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
    if (!unlocked) return;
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
    form.hidden=true;
    field.value=draft.text;
    if (draft.error) tell(draft.error,()=>form.requestSubmit());
    updateComposer();
    loadChat(current,'latest');
  }
  function close(focus=true) {
    if (pane.hidden) return;
    opening++;
    unlocked=false;
    friendVersion++;
    friendWrites.clear();
    friendsActive=false;
    needFriends=false;
    refreshAfterSearch=false;
    friendData=null;
    friendNotice.hidden=true;
    closeSecurity();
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
      if (!unlocked) unlock(peer);
      else if (peer) choose(peer,true);
      return;
    }
    closeTrackMenu();
    musicY=window.scrollY;
    main.hidden=true;
    pane.hidden=false;
    document.body.classList.add('direct-open');
    nav.setAttribute('aria-expanded','true');
    listLabel.hidden=true;
    network.hidden=!disconnected;
    unlock(peer);
  }
  async function unlock(peer) {
    const version=++opening;
    if (peer) lastPeer=peer;
    syncTabs();
    security.disabled=search.disabled=compose.disabled=true;
    setList(el('p','dm-empty','Открываем защищённую переписку…'));
    try { await prepareChat(); }
    catch (err) {
      if (version!==opening || pane.hidden) return;
      const locked=err.code==='recovery_required';
      security.disabled=!locked;
      setList(el('p','dm-empty',errorMessage(err)),button(locked?'Ввести код':'Повторить',
        ()=>locked?openSecurity('restore'):unlock(peer),'dm-previous'));
      if (locked && !document.hidden) openSecurity('restore');
      return;
    }
    if (version!==opening || pane.hidden) return;
    unlocked=true;
    syncTabs();
    security.disabled=search.disabled=compose.disabled=false;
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
  function refresh(contacts=true) {
    disconnected=false;
    network.hidden=true;
    if (pane.hidden || document.hidden || !unlocked) return;
    needFriends ||= contacts;
    if (refreshTimer) return;
    refreshTimer=setTimeout(()=>{
      refreshTimer=null;
      if (pane.hidden || document.hidden) return;
      syncTabs();
      if (search.value.trim()) {
        // While searching, refresh only visible matches. The full list can
        // wait until the user clears the query.
        refreshAfterSearch ||= !friendsActive || needFriends;
        if (needFriends && list.querySelector('.dm-contact')) searchNames(true);
      } else if (friendsActive) {
        if (needFriends) loadFriends();
      } else loadInbox();
      needFriends=false;
      if (chat) loadChat(chat);
    },100);
  }
  window.addEventListener('focus',checkScroll);
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden) closeSecurity();
    if (!document.hidden && !pane.hidden) {checkScroll(); refresh();}
  });
  document.addEventListener('toggle',event=>{
    if (event.target.matches?.('dialog:not([open])')) checkScroll();
  },true);
  return {
    open,refresh,share,
    offline() { disconnected=true;network.hidden=false; },
    reset() { closeShare();close(false);lastPeer=null;drafts.clear();sharedCovers.clear(); },
  };
};
