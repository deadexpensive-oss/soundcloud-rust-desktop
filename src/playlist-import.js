'use strict';

// Import only metadata. Source files never leave this renderer. Searches and the
// final, explicit creation go through the same authenticated queue as the library.
window.soundwaveImportPlan = (() => {
  function query(track) {
    const artist = [...track.artist], title = [...track.title];
    const share = Math.min(artist.length, Math.max(70, 159 - title.length));
    return (artist.slice(0,share).join('') + ' ' + title.slice(0,159-share).join('')).trim();
  }

  function parts(name, rows) {
    name = name.trim();
    const seen = new Set(), batches = [];
    if (!name || [...name].length > 80 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) return [];
    for (const row of rows) {
      // Only accept an actual option from this row, never an arbitrary form value.
      if (/^soundcloud:tracks:[1-9]\d{0,19}$/.test(row.selected)
          && row.options?.some(t => t.urn === row.selected)) seen.add(row.selected);
    }
    const ids = [...seen], count = Math.ceil(ids.length / 500);
    for (let i=0; i<count; i++) {
      const suffix = count > 1 ? ' (' + (i+1) + '/' + count + ')' : '';
      const title = [...name].slice(0,80-suffix.length).join('').trimEnd() + suffix;
      batches.push({title, tracks:ids.slice(i*500, (i+1)*500)});
    }
    return batches;
  }

  function decode(buffer) {
    const bytes = new Uint8Array(buffer);
    const bom = bytes[0]*256+bytes[1];
    if (bom === 0xfffe || bom === 0xfeff) {
      return new TextDecoder(bom === 0xfffe ? 'utf-16le' : 'utf-16be').decode(bytes);
    }
    try { return new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
    catch { return new TextDecoder('windows-1251').decode(bytes); }
  }

  async function search(source, term, signal, ownerScope) {
    const params = new URLSearchParams({kind:'tracks',q:term});
    const result = await api('/api/catalog?' + params, {signal, background:true, ownerScope});
    signal.throwIfAborted();
    if (!Array.isArray(result?.tracks)) throw Error('SoundCloud не вернул список треков.');
    const candidates = [];
    for (const raw of result.tracks) {
      const t = normalizeTrack(raw);
      if (!t || !isFullTrack(t) || !t.public || t.private || !/^soundcloud:tracks:[1-9]\d{0,19}$/.test(t.urn)) continue;
      const {urn,artist,title,duration} = t;
      candidates.push({urn,artist,title,duration});
    }
    return window.soundwaveImportMatches.rank(source,candidates);
  }
  return {query, parts, decode, search};
})();

window.soundwavePlaylistImport = (() => {
  const plan = window.soundwaveImportPlan;
  const get = name => $('#import-' + name);
  const panel = $('#playlist-import'), dialog = $('#discord-dialog');
  const source = get('source'), review = get('review'), outcome = get('outcome');
  const file = get('file'), text = get('text'), info = get('file-info'), title = get('title');
  const defaultInfo = info.textContent;
  const list = get('list'), which = get('which'), find = get('find'), save = get('save');
  const pageSize = 8;
  let rows = [], done = 0, page = 0, scope, task, reading = 0, saving = false;
  let reviewIndices = null;

  function active() { return dialog.open && !panel.hidden; }
  function sameOwner() {
    return account.connected && scope && scope === waveScope &&
      (!window.soundwaveAccess || window.soundwaveAccess.ready);
  }
  function warning(message = '') {
    get('alert').hidden = !message;
    get('alert').textContent = message;
    if (message && active()) get('alert').scrollIntoView({block:'nearest'});
  }
  function screen(current) {
    for (const element of [source,review,outcome]) element.hidden = element !== current;
    $('.settings-scroll').scrollTop = 0;
    warning();
  }
  function clearArchive() {
    which.replaceChildren();
    get('archive').hidden = true;
  }
  function invalidateFile() {
    reading++;
    get('parse').disabled = false;
    clearArchive();
    warning();
  }
  function reset() {
    pause();
    if (saving) return;
    invalidateFile();
    scope = waveScope;
    file.value = text.value = title.value = '';
    info.textContent = defaultInfo;
    rows = [];
    reviewIndices = null;
    page = done = 0;
    list.replaceChildren();
    get('count').textContent = get('summary').textContent = get('plan').textContent = '';
    get('result').textContent = get('description').textContent = '';
    screen(source);
  }
  function open() {
    if (!scope || scope !== waveScope) reset();
    if (!account.connected) warning('Сначала подключи SoundCloud в настройках.');
  }
  function close() {
    if (saving) return;
    reset();
    scope = null;
  }
  get('browse').onclick = () => file.click();
  file.onerror = () => {
    invalidateFile();
    file.value = '';
    info.textContent = defaultInfo;
    warning('Не удалось прочитать файл. Выбери доступный файл или вставь список треков.');
  };
  file.onchange = () => {
    invalidateFile();
    const item = file.files[0];
    if (item) text.value = '';
    info.textContent = item?.name || defaultInfo;
  };
  text.oninput = () => {
    invalidateFile();
    file.value = '';
    info.textContent = defaultInfo;
  };
  get('parse').onclick = async () => {
    if (!active() || saving || source.hidden) return;
    const token = ++reading;
    get('parse').disabled = true;
    warning();
    try {
      const item = file.files[0];
      if (item && item.size > 5 * 1024 * 1024) throw Error('Файл больше 5 МБ. Раздели его на несколько списков.');
      const raw = item ? plan.decode(await item.arrayBuffer()) : text.value;
      if (token !== reading || !active()) return;
      const formats = window.soundwaveImportFormats;
      if (get('archive').hidden) {
        const names = formats.names(raw);
        if (names.length > 1) {
          which.replaceChildren(...names.map((name,i) => new Option(name,String(i))));
          get('archive').hidden = false;
          which.focus();
          return;
        }
      }
      const parsed = formats.parse(raw, item?.name || '', Number(which.value));
      title.value = [...(parsed.title || 'Новый плейлист')].slice(0,80).join('');
      rows = parsed.tracks.map(track => ({source:track,selected:'',options:null}));
      reviewIndices = null;
      page = done = 0;
      scope = waveScope;
      get('count').textContent = ['В списке ' + rows.length,
        parsed.duplicates && 'повторов ' + parsed.duplicates, parsed.skipped && 'пропущено строк ' + parsed.skipped]
        .filter(Boolean).join(' · ');
      screen(review);
      drawPage();
      update();
    } catch (error) {
      if (token === reading) warning(error.name === 'NotReadableError'
        ? 'Не удалось прочитать файл. Выбери его заново.' : error.message);
    } finally {
      if (token === reading) get('parse').disabled = false;
    }
  };
  get('back').onclick = () => {
    if (saving) return;
    pause();
    rows = [];
    list.replaceChildren();
    screen(source);
  };
  get('swap').onclick = () => {
    if (done || task || saving) return;
    for (const {source:track} of rows) [track.artist,track.title] = [track.title,track.artist];
    drawPage();
  };
  get('skipped').onclick = () => {
    // Keep a stable snapshot so a manual choice doesn't move the next row under the pointer.
    reviewIndices = reviewIndices ? null : rows.flatMap((row,i)=>row.selected ? [] : [i]);
    page = 0;
    drawPage();
    update();
  };

  function label(track) {
    return track.artist + ' — ' + track.title + (track.duration ? ' · ' + durationText(track.duration) : '');
  }
  function drawRow(index) {
    const row = rows[index];
    const item = document.createElement('li');
    const original = document.createElement('span');
    original.textContent = (index+1) + '. ' + label(row.source);
    original.title = original.textContent;
    item.append(original);
    if (!row.options) return item;
    const select = document.createElement('select');
    select.setAttribute('aria-label','Вариант SoundCloud для ' + label(row.source));
    select.add(new Option(row.options.length ? 'Пропустить' : 'Нет совпадений · пропустить',''));
    for (const option of row.options) select.add(new Option(label(option),option.urn));
    select.value = row.selected;
    select.title = select.selectedOptions[0].text;
    item.classList.toggle('skipped', !row.selected);
    select.onchange = () => {
      row.selected = select.value;
      select.title = select.selectedOptions[0].text;
      item.classList.toggle('skipped', !row.selected);
      update();
    };
    item.append(select);
    return item;
  }
  function drawPage() {
    const length = reviewIndices?.length ?? rows.length;
    const start = page * pageSize, pages = Math.ceil(length/pageSize);
    const elements = [];
    for (let i=start; i<Math.min(start+pageSize,length); i++) elements.push(drawRow(reviewIndices?.[i] ?? i));
    list.replaceChildren(...elements);
    get('pager').hidden = pages <= 1;
    get('page').textContent = (page+1) + ' / ' + pages;
    get('prev').disabled = !page;
    get('next').disabled = page+1 >= pages;
  }
  function move(delta) {
    if (page + delta < 0 || (page + delta)*pageSize >= (reviewIndices?.length ?? rows.length)) return;
    page += delta;
    drawPage();
    get('summary').scrollIntoView({block:'start'});
  }
  get('prev').onclick = () => move(-1);
  get('next').onclick = () => move(1);

  function update() {
    const complete = done === rows.length;
    find.hidden = complete;
    find.textContent = task ? 'Приостановить' : done ? 'Продолжить поиск' : 'Найти в SoundCloud';
    get('swap').hidden = Boolean(task || done);
    get('skipped').hidden = true;
    get('progress').hidden = !task && !done;
    get('progress').max = rows.length || 1;
    get('progress').value = done;
    get('summary').textContent = !done && !task
      ? 'Проверь исходный список. После поиска можно выбрать версии треков.'
      : 'Проверено ' + done + ' из ' + rows.length + '. ' +
        (complete ? 'Проверь выбранные версии треков.' : 'Поиск можно приостановить, пока открыты настройки.');
    save.hidden = get('confirm').hidden = !complete;
    if (!complete) return;
    const batches = plan.parts(title.value,rows);
    const count = batches.reduce((n,part) => n + part.tracks.length,0);
    save.disabled = !count || saving;
    save.textContent = batches.length > 1 ? 'Создать плейлисты в SoundCloud' : 'Создать в SoundCloud';
    const picked = rows.filter(r=>r.selected).length;
    get('skipped').hidden = !reviewIndices && picked === rows.length;
    get('skipped').textContent = reviewIndices ? 'Все треки' : 'Пропуски · ' + (rows.length-picked);
    if (reviewIndices) get('summary').textContent = 'Для этих треков можно выбрать версию вручную или пропустить их.';
    get('plan').textContent = !title.value.trim() ? 'Укажи название плейлиста.'
      : !batches.length && picked ? 'Проверь название плейлиста.'
      : !count ? (rows.some(row=>row.options.length) ? 'Выбери хотя бы один трек из доступных вариантов.'
          : 'Полных треков не найдено. Проверь имена артистов и названия.')
      : 'Выбрано ' + count + ' из ' + rows.length + (picked>count ? ' · Повторы убраны' : '') + '. ' +
        (batches.length > 1 ? 'Новых приватных плейлистов ' + batches.length + ', до 500 треков в каждом.'
          : 'Новый приватный плейлист. Порядок треков сохранится.');
  }
  title.oninput = update;

  function pause() {
    reading++;
    get('parse').disabled = false;
    if (!task) return;
    task.abort();
    task = null;
    update();
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });
  find.onclick = async () => {
    if (task) return pause();
    if (!active() || review.hidden || saving || !rows.length || done === rows.length) return;
    warning();
    if (!sameOwner()) return warning('Профиль SoundCloud изменился или недоступен. Открой список заново.');
    const current = task = new AbortController();
    update();
    try {
      while (done < rows.length && task === current && active() && sameOwner()) {
        const row = rows[done];
        const match = await plan.search(row.source, plan.query(row.source), current.signal, scope);
        if (current.signal.aborted || !sameOwner()) return;
        row.options = match.options;
        row.selected = match.selected;
        const index = done++;
        list.children[index-page*pageSize]?.replaceWith(drawRow(index));
        update();
        // One small metadata request at a time. Leave the queue free for playback.
        if (done < rows.length) await new Promise(resolve => setTimeout(resolve,250));
      }
    } catch (error) {
      if (!current.signal.aborted) warning(error.message || 'Поиск прерван. Можно продолжить с этого трека.');
    } finally {
      if (task === current) {
        task = null;
        update();
      }
    }
  };

  function invalidateLibrary() {
    playlistPages.delete('playlists');
    libraryChangedForWave();
    if (discovery.active) return;
    if (view.name === 'discover') showOverview();
    else if (playlistGridOpen() && !account.selected) loadAccountSection(playlistGridSection);
  }
  save.onclick = async () => {
    if (!active() || saving || task || review.hidden || !rows.length || done !== rows.length) return;
    if (!sameOwner()) return warning('Нужно снова проверить список для текущего профиля SoundCloud.');
    const batches = plan.parts(title.value,rows);
    if (!batches.length) return;
    saving = true;
    let created = 0, count = 0, errorText = '';
    screen(outcome);
    get('new').hidden = get('open').hidden = true;
    get('description').textContent = 'Дождись ответа SoundCloud.';
    try {
      for (const part of batches) {
        if (!sameOwner()) throw Error('Профиль изменился. Перенос остановлен.');
        get('result').textContent = 'Сохраняем в SoundCloud · ' + (created+1) + ' / ' + batches.length;
        const result = await api('/api/playlist-tracks',{method:'POST',ownerScope:scope,
          headers:{'Content-Type':'application/json'},body:JSON.stringify(part)});
        if (!result?.added) throw Error('SoundCloud не подтвердил создание плейлиста.');
        created++;
        count += part.tracks.length;
      }
    } catch (error) {
      // A timeout may arrive after the server committed the POST. Never replay it.
      errorText = error.message || 'SoundCloud не ответил.';
    } finally {
      saving = false;
      get('result').textContent = errorText ? 'Перенос остановлен'
        : created > 1 ? 'Плейлисты созданы' : 'Плейлист создан';
      get('description').textContent = 'Плейлистов ' + created + ' из ' + batches.length + ' · Треков ' + count +
        (errorText ? '. ' + errorText + ' Перед повтором проверь плейлисты в SoundCloud.' : '');
      get('new').hidden = get('open').hidden = false;
      if (sameOwner()) invalidateLibrary();
      if (!dialog.open || !sameOwner()) close();
    }
  };
  get('new').onclick = reset;
  return {open, pause, close};
})();
