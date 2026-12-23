'use strict';

// Loaded on demand from the packaged application. The native worker holds
// the temporary credential and the server authorizes every operation.
window.createSoundwaveAdmin = function createSoundwaveAdmin(request, errors) {
  const box = document.getElementById('admin-dialog');
  const errorText = {
    ...errors, admin_password:'Неверный пароль soundwave.',
    admin_locked:'Доступ закрыт. Введи пароль ещё раз.',
    forbidden:'У этого аккаунта нет доступа к панели.',
    account_missing:'Аккаунт уже удалён. Обнови список.',
    admin_conflict:'Аккаунт уже изменён. Проверь актуальные данные.',
    already_lifetime:'Уже действует бессрочная подписка.',
    paid_period:'Этот срок уже оплачен. Выбери более позднюю дату.',
  };
  const labels = {
    extend:'Продлить «вейп»', set:'Изменить срок', lifetime:'Выдать «вейп» навсегда',
    revoke:'Отозвать «вейп»', block:'Заблокировать аккаунт',
    unblock:'Разблокировать аккаунт', signout:'Завершить все сеансы',
  };
  const entries = {
    extend:'Добавлены дни', set:'Изменён срок', lifetime:'Выдан бессрочный «вейп»',
    revoke:'Отозван «вейп»', block:'Аккаунт заблокирован',
    unblock:'Аккаунт разблокирован', signout:'Завершены все сеансы',
  };
  const fmt = new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'});
  const shortTime = time => new Date(time).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'});
  const plural = new Intl.PluralRules('ru-RU');
  const lengthInDays = n => n + ' ' + ({one:'день',few:'дня',many:'дней'})[plural.select(n)];
  const day = 86_400_000;
  let deadline = 0, timer, searchTimer, epoch = 0, loading = 0, busy = false;
  let query = '', filter = 'all', page = 0, selectedId, detail, note, list, pager, detailBack;
  let serverOffset = 0;
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  function button(text, onClick, cls = '') {
    const node = el('button',cls,text);
    node.type = 'button';
    node.onclick = onClick;
    return node;
  }
  function icon(cls) {
    const node = el('i','adm-icon adm-' + cls);
    node.setAttribute('aria-hidden','true');
    return node;
  }
  function closeButton() {
    const close = button('',()=>{ if (!busy || !deadline) box.close(); },'adm-close');
    close.setAttribute('aria-label','Закрыть панель');
    return close;
  }
  function notify(text = '', warn = false) {
    note.textContent = text;
    note.title = text;
    note.hidden = !text;
    note.classList.toggle('adm-warning',warn);
  }
  function message() {
    note = el('p','adm-message');
    note.setAttribute('role','status');
    note.hidden = true;
    return note;
  }
  function clean() {
    epoch++;
    loading++;
    clearTimeout(searchTimer);
    box.replaceChildren();
    box.classList.remove('adm-selected');
    busy = false;
    list = detail = note = pager = detailBack = undefined;
  }
  function endAccess(reason = '') {
    clearTimeout(timer);
    deadline = 0;
    selectedId = undefined;
    query = '';
    page = 0;
    filter = 'all';
    clean();
    if (box.open) showLock(reason);
  }
  function lock() {
    endAccess();
    request('admin/lock',{}).catch(()=>{});
  }
  function failed(error) {
    const text = errorText[error.code] || 'Нет связи с сервером. Проверь подключение.';
    if (error.code === 'admin_locked' || error.code === 'forbidden') {
      endAccess(text);
    } else {
      const seconds = Number(error.data?.retryAfter);
      notify(text + (seconds > 0 ? ' Повтори через ' + seconds + ' с.' : ''),true);
    }
  }
  function showLock(reason = '') {
    box.className = 'adm-locked';
    const form = el('form','adm-auth');
    form.autocomplete = 'off';
    const heading = el('h2','', 'Админ-панель');
    heading.id = 'admin-heading';
    const label = el('label','', 'Пароль soundwave');
    const input = el('input');
    input.type = 'password';
    input.maxLength = 256;
    input.required = true;
    input.autocomplete = 'off';
    input.id = 'admin-password';
    label.htmlFor = input.id;
    input.placeholder = 'Введи пароль';
    const submit = el('button','adm-primary','Открыть панель');
    submit.type = 'submit';
    form.append(icon('lock'), heading, el('p','','Подтверди вход для доступа на 10 минут.'),
      label,input,message(),submit);
    box.replaceChildren(closeButton(),form);
    notify(reason,!!reason);
    form.onsubmit = async event => {
      event.preventDefault();
      if (busy) return;
      const snapshot = epoch;
      busy = submit.disabled = true;
      notify();
      submit.textContent = 'Проверяем…';
      const started = Date.now();
      const unlock = request('admin/unlock',{password:input.value});
      input.value = '';
      try {
        const {serverTime,expiresAt} = await unlock;
        if (snapshot !== epoch) return;
        const duration = expiresAt - serverTime;
        if (!Number.isSafeInteger(duration) || duration <= 0 || duration > 600000) throw Error();
        deadline = started + duration;
        timer = setTimeout(()=>endAccess('Прошло 10 минут. Введи пароль ещё раз.'),Math.max(0,deadline-Date.now()));
        dashboard();
      } catch (error) {
        if (snapshot !== epoch) return;
        busy = submit.disabled = false;
        submit.textContent = 'Открыть панель';
        failed(error);
        input.focus();
      }
    };
    if (box.open) input.focus();
  }
  function dashboard() {
    clean();
    box.className = 'adm-open';
    const top = el('header','adm-heading');
    const heading = el('h2','','Админ-панель');
    heading.id = 'admin-heading';
    const lockButton = button('Закрыть доступ',lock,'adm-end');
    lockButton.title = 'Закрыть доступ к панели';
    lockButton.setAttribute('aria-label','Закрыть доступ');
    lockButton.prepend(icon('lock'));
    top.append(heading,el('small','','Доступ до ' + shortTime(deadline)),lockButton,closeButton());
    const tabs = el('div','adm-tabs');
    const people = button('Аккаунты',()=>changeTab(false));
    const history = button('Журнал',()=>changeTab(true));
    const reload = button('Обновить',()=>changeTab(history.getAttribute('aria-pressed') === 'true'),'adm-refresh');
    tabs.append(people,history,message(),reload);
    const main = el('div','adm-body');
    box.replaceChildren(top,tabs,main);
    function changeTab(log) {
      if (busy) return;
      clearTimeout(searchTimer);
      epoch++;
      loading++;
      notify();
      box.classList.remove('adm-selected');
      people.setAttribute('aria-pressed',String(!log));
      history.setAttribute('aria-pressed',String(log));
      main.replaceChildren();
      if (log) journal(main); else accounts(main);
    }
    changeTab(false);
    people.focus({preventScroll:true});
  }
  function switchPage(node,previous,next,text) {
    const prev = button('‹',previous,'adm-page');
    prev.setAttribute('aria-label','Предыдущая страница');
    const more = button('›',next,'adm-page');
    more.setAttribute('aria-label','Следующая страница');
    prev.disabled = !previous;
    more.disabled = !next;
    node.hidden = !previous && !next;
    node.replaceChildren(prev,el('span','',text),more);
  }
  function accounts(main) {
    const side = el('section','adm-list');
    const fields = el('div','adm-filters');
    const search = el('input');
    search.type = 'search';
    search.placeholder = 'Найти по нику';
    search.setAttribute('aria-label','Найти по нику');
    search.autocomplete = 'off';
    search.maxLength = 32;
    search.value = query;
    const select = el('select');
    select.setAttribute('aria-label','Фильтр аккаунтов');
    for (const [value,name] of [['all','Все'],['vape','С «вейпом»'],['blocked','Заблокированы']]) {
      const option = el('option','',name);
      option.value = value;
      select.append(option);
    }
    select.value = filter;
    const result = el('div','adm-count');
    list = el('div','adm-rows');
    pager = el('div','adm-pager');
    fields.append(search,select);
    side.append(fields,result,list,pager);
    const right = el('section','adm-card');
    detailBack = button('‹  К аккаунтам',()=>box.classList.remove('adm-selected'),'adm-back');
    detail = el('div','adm-detail');
    right.append(detailBack,detail);
    main.append(side,right);
    function applySearch(delay) {
      if (busy) return;
      query = search.value;
      filter = select.value;
      page = 0;
      selectedId = undefined;
      notify();
      clearTimeout(searchTimer);
      loading++;
      list.replaceChildren();
      pager.hidden = true;
      detail.replaceChildren();
      result.textContent = 'Поиск…';
      searchTimer = setTimeout(()=>fetchUsers(),delay);
    }
    search.oninput = () => applySearch(210);
    select.onchange = () => applySearch(0);
    async function fetchUsers(feedback, warn = false) {
      if (busy) return;
      const ticket = ++loading;
      if (!feedback) notify();
      list.replaceChildren();
      result.textContent = 'Загрузка…';
      pager.hidden = true;
      detail.replaceChildren();
      try {
        const response = await request('admin/users',{query,filter,page});
        if (ticket !== loading) return;
        page = response.page;
        serverOffset = response.serverTime - Date.now();
        const {users,total,pageSize} = response;
        result.textContent = 'Аккаунтов ' + total.toLocaleString('ru-RU');
        if (feedback) notify(feedback,warn);
        const pages = Math.ceil(total / pageSize);
        const go = n => { if (!busy) {page=n; selectedId=undefined; fetchUsers();} };
        switchPage(pager,page ? ()=>go(page-1) : null,page + 1 < pages ? ()=>go(page+1) : null,(page+1) + ' из ' + pages);
        if (!users.length) {
          list.append(el('p','adm-empty','Нет совпадений'));
          detail.append(el('p','adm-empty','Попробуй другой ник или фильтр.'));
          box.classList.remove('adm-selected');
          return;
        }
        const rows = new Map();
        const choose = (row,focus) => {
          if (busy) return;
          selectedId = row.id;
          for (const [id,node] of rows) node.setAttribute('aria-pressed',String(id === row.id));
          if (focus) { box.classList.add('adm-selected'); notify(); }
          showAccount(row,fetchUsers);
        };
        for (const row of users) {
          const btn = button('',()=>choose(row,true),'adm-user');
          const line = el('span','adm-lines');
          line.append(el('strong','',row.username),el('small','',row.owner ? 'Администратор' :
            row.blocked ? 'Заблокирован' : row.soundcloud || 'SoundCloud не привязан'));
          btn.append(avatar(row),line);
          if (row.blocked) btn.append(icon('lock'));
          else if (active(row)) btn.append(el('span','vape-badge','вейп'));
          rows.set(row.id,btn);
          list.append(btn);
        }
        const selected = users.find(row=>row.id === selectedId) || users.find(row=>!row.owner) || users[0];
        choose(selected,false);
        rows.get(selected.id).scrollIntoView({block:'nearest'});
      } catch (error) {
        if (ticket === loading) {result.textContent = 'Список недоступен';failed(error);}
      }
    }
    fetchUsers();
  }
  function active(row) {return row.lifetime || row.until > 0 || row.paidUntil > 0;}
  function avatar(row) {
    const mark = el('span','adm-avatar',Array.from(row.username)[0]?.toUpperCase());
    mark.setAttribute('aria-hidden','true');
    return mark;
  }
  function showAccount(row,refresh) {
    detail.replaceChildren();
    detail.scrollTop = 0;
    const identity = el('div','adm-identity');
    const line = el('div','adm-lines');
    const title = el('div','sw-name');
    const name = el('strong','',row.username);
    name.title = row.username;
    title.append(name);
    if (active(row)) title.append(el('span','vape-badge','вейп'));
    const subtitle = el('small','',row.soundcloud ? 'SoundCloud · ' + row.soundcloud : 'SoundCloud не привязан');
    subtitle.title = subtitle.textContent;
    line.append(title,subtitle);
    identity.append(avatar(row),line);
    const status = el('div','adm-status');
    status.append(el('span',row.blocked ? 'adm-blocked' : 'adm-active',
      row.blocked ? 'Заблокирован' : row.owner ? 'Администратор' : 'Доступ открыт'),
      el('small','','Активных сеансов ' + row.sessions));
    const sub = el('section','adm-sub');
    const end = Math.max(row.until,row.paidUntil);
    sub.append(el('h3','','Подписка «вейп»'),
      el('p','',row.lifetime ? 'Бессрочно' : end ? 'До ' + fmt.format(end) : 'Нет активной подписки'));
    if (row.paidUntil) sub.append(el('p','adm-paid','Оплачено до ' + fmt.format(row.paidUntil) +
      '. Изменения затронут только выданный вручную доступ.'));
    detail.append(identity,status,sub);
    if (row.owner) {
      detail.append(el('p','adm-hint','Твой аккаунт защищён от изменений в этой панели.'));
      return;
    }
    const edit = (action,days=0) => confirmation(row,action,days,refresh);
    let kind = row.lifetime ? 'set' : 'extend';
    if (!row.lifetime && (row.until || row.paidUntil)) {
      const mode = el('div','adm-mode');
      const choose = next => {
        kind = next;
        add.setAttribute('aria-pressed',String(kind === 'extend'));
        set.setAttribute('aria-pressed',String(kind === 'set'));
        redraw();
      };
      const add = button('К текущему сроку',()=>choose('extend'));
      const set = button('С сегодняшнего дня',()=>choose('set'));
      add.setAttribute('aria-pressed','true');
      set.setAttribute('aria-pressed','false');
      mode.append(add,set);
      sub.append(mode);
    }
    const options = el('div','adm-periods');
    const presets = [7,30,90,365].map(n=>button(n + ' дн.',()=>{
      duration.value = String(n);
      redraw();
    }));
    options.append(...presets);
    const lineDays = el('label','adm-days');
    const duration = el('input');
    duration.type = 'number';
    duration.setAttribute('aria-label','Количество дней');
    duration.min = 1;
    duration.max = 3650;
    duration.step = 1;
    duration.value = '30';
    duration.inputMode = 'numeric';
    duration.oninput = redraw;
    const hint = el('small');
    lineDays.append('Дней',duration,hint);
    const submit = button('',()=>edit(kind,duration.valueAsNumber),'adm-primary');
    const buttons = el('div','adm-actions');
    buttons.append(submit);
    if (!row.lifetime) buttons.append(button('Бессрочно',()=>edit('lifetime'),'adm-forever'));
    sub.append(options,lineDays,buttons);
    if (row.lifetime || row.until) sub.append(button('Отозвать подписку',()=>edit('revoke'),'adm-revoke'));
    function redraw() {
      const days = duration.valueAsNumber;
      const valid = Number.isSafeInteger(days) && days > 0 && days <= 3650;
      presets.forEach((preset,i)=>preset.setAttribute('aria-pressed',String(days === [7,30,90,365][i])));
      const until = valid ? proposedEnd(row,kind,days) : 0;
      const overlap = until && until <= row.paidUntil;
      hint.textContent = !valid ? 'От 1 до 3650' : overlap ? 'Этот срок уже оплачен' : 'До ' + fmt.format(until);
      submit.textContent = kind === 'set' ? 'Изменить срок' : end ? 'Продлить' : 'Выдать «вейп»';
      submit.disabled = !valid || !!overlap;
    }
    redraw();
    const tools = el('div','adm-tools');
    const signout = button('Завершить сеансы',()=>edit('signout'));
    signout.disabled = !row.sessions;
    tools.append(signout, row.blocked ? button('Разблокировать',()=>edit('unblock'),'adm-restore')
      : button('Заблокировать',()=>edit('block'),'adm-danger'));
    detail.append(tools);
  }
  function proposedEnd(row,action,days) {
    return Math.max(Date.now()+serverOffset,action === 'extend' ? Math.max(row.until,row.paidUntil) : 0) + days*day;
  }
  function confirmation(row,action,days,refresh) {
    const title = action === 'extend' && !active(row) ? 'Выдать «вейп»' : labels[action];
    const copy = {
      lifetime:'Подписка будет действовать без ограничения срока и без оплаты.',
      revoke:'Значок и дополнительные темы станут недоступны.' ,
      signout:'Пользователь выйдет из комнат и должен будет войти заново на всех устройствах.',
      block:'Все сеансы завершатся. Пользователь не сможет войти, пока ты не снимешь блокировку. Срок подписки продолжит идти.',
      unblock:'Пользователь снова сможет войти в soundwave. Прежние сеансы останутся закрытыми.',
    };
    if (row.paidUntil) copy.revoke = 'Выданный доступ будет отозван. Оплаченный срок сохранится до ' + fmt.format(row.paidUntil) + '.';
    const panel = el('div','adm-confirm');
    const who = el('strong','',row.username);
    const cancel = button('Отмена',()=>showAccount(row,refresh));
    const submit = button('Подтвердить',commit, ['block','revoke','signout'].includes(action) ? 'adm-danger' : 'adm-primary');
    const controls = el('div','adm-actions');
    controls.append(cancel,submit);
    const warning = row.lifetime && action === 'set' ? 'Бессрочная подписка станет временной. ' : '';
    const description = days ? warning + (action === 'extend' && active(row) ? 'Добавить ' : 'Доступ на ') +
      lengthInDays(days) + '. Подписка будет действовать до ' + fmt.format(proposedEnd(row,action,days)) + '.' : copy[action];
    panel.append(avatar(row),who,el('h3','',title + '?'),el('p','',description),controls);
    detail.replaceChildren(panel);
    detail.scrollTop = 0;
    cancel.focus({preventScroll:true});
    async function commit() {
      if (busy) return;
      const previous = epoch;
      busy = true;
      const surface = box.querySelector('.adm-body');
      surface.inert = true;
      submit.textContent = 'Применяем…';
      notify();
      let feedback, warn = false;
      try {
        const {account:result} = await request('admin/edit',{id:row.id,version:row.version,action,days});
        if (previous !== epoch) return;
        feedback = result.username + ' · ' + (days ? '«вейп» до ' + fmt.format(result.until) : entries[action]);
      } catch (error) {
        if (previous !== epoch) return;
        warn = true;
        feedback = errorText[error.code] || 'Ответ не получен. Проверь журнал перед повтором.';
        if (['admin_locked','forbidden'].includes(error.code)) return failed(error);
      } finally {
        if (previous === epoch) {
          busy = false;
          surface.inert = false;
        }
      }
      if (previous === epoch) refresh(feedback,warn);
    }
  }
  function journal(main) {
    const section = el('section','adm-history');
    const rows = el('div','adm-rows');
    const nav = el('div','adm-pager');
    const pages = [0];
    section.append(rows,nav);
    main.append(section);
    async function load() {
      const ticket = ++loading;
      nav.hidden = true;
      rows.replaceChildren(el('p','adm-empty','Загрузка…'));
      try {
        const {events,more} = await request('admin/history',{before:pages.at(-1)});
        if (ticket !== loading) return;
        rows.replaceChildren();
        if (!events.length) rows.append(el('p','adm-empty','Здесь появятся изменения подписок и доступа к аккаунтам.'));
        for (const event of events) {
          const line = el('div','adm-entry');
          const body = el('span','adm-lines');
          const info = event.days ? '«вейп» до ' + fmt.format(event.nextUntil) + ' · ' + event.days + ' дн.' : entries[event.action];
          body.append(el('strong','',event.target || 'Удалённый аккаунт'),el('small','',info));
          const by = el('div','adm-by');
          by.append(el('time','',fmt.format(event.stamp)),el('small','',event.actor || 'Администратор'));
          line.append(icon(['block','unblock','signout'].includes(event.action)?'lock':'wave'),body,by);
          rows.append(line);
        }
        rows.scrollTop = 0;
        switchPage(nav,pages.length>1 ? ()=>{pages.pop();load();} : null,
          more ? ()=>{pages.push(events.at(-1).seq);load();} : null,'Страница ' + pages.length);
      } catch (error) {
        if (ticket === loading) {rows.replaceChildren();failed(error);}
      }
    }
    load();
  }
  box.addEventListener('close',()=>{
    if (box.open) return;
    if (busy && !deadline) request('admin/lock',{}).catch(()=>{});
    clean();
    query = '';
    selectedId = undefined;
    page = 0;
    filter = 'all';
  });
  box.addEventListener('cancel',e=>{ if (busy) e.preventDefault(); });
  function checkTime() {
    if (deadline && Date.now() >= deadline) endAccess('Введи пароль ещё раз.');
  }
  window.addEventListener('focus',checkTime);
  document.addEventListener('visibilitychange',checkTime);
  return {
    open() {
      if (box.open) return;
      checkTime();
      if (deadline) dashboard(); else showLock();
      box.showModal();
      box.querySelector('input')?.focus({preventScroll:true});
    },
    reset() {
      if (box.open) box.close();
      endAccess();
    },
  };
};
