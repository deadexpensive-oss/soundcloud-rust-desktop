'use strict';

// Only visual preferences are stored locally. Entitlement comes from the
// authenticated account and is never read back from local settings.
function createVapeThemes() {
  const options = [...document.querySelectorAll('#palettes button')];
  const styles = [...document.querySelectorAll('#progress-styles button')];
  const fill = $('#dock-fill');
  const badges = [...document.querySelectorAll('[data-my-vape]')];
  const nav = $('[data-panel="appearance"]');
  let accountId, expiryTimer, dirty, current, deadline = 0;
  let saved = 'classic', draft = 'classic';
  let savedStyle = 'classic', style = 'classic', lastPosition = -1;
  const key = () => 'soundwave.palette.v1.' + accountId;
  const progressKey = () => 'soundwave.progress.v1.' + accountId;
  const lifetime = () => current?.lifetime === true;
  const enabled = () => lifetime() || deadline > Date.now();
  const activeUntil = () => lifetime() ? Infinity : enabled() ? current.until : 0;
  const caption = () => {
    if (lifetime()) return 'Значок, темы и стили плеера доступны бессрочно.';
    if (!enabled()) return 'Значок, цвет и градиенты ника, три темы и три дополнительных стиля прогресса трека.';
    return 'Действует до ' + new Date(current.until).toLocaleString('ru-RU', {
      day:'numeric', month:'long', year:'numeric', hour:'2-digit', minute:'2-digit',
    }) + '.';
  };
  function apply(name) {
    draft = enabled() && options.some(b => b.dataset.palette === name) ? name : 'classic';
    if (draft === 'classic') delete document.body.dataset.palette;
    else document.body.dataset.palette = draft;
    for (const button of options) {
      button.setAttribute('aria-pressed', String(button.dataset.palette === draft));
      button.disabled = button.dataset.palette !== 'classic' && !enabled();
    }
  }
  function progress(position, duration, snap=false) {
    if (style!=='panel' && style!=='edge') return;
    const level=duration>0 && Number.isFinite(position) ? Math.min(1,Math.max(0,position/duration)) : 0;
    if (level===lastPosition && !snap) return;
    // One transform per native position sample. No new timer or layout read.
    const smooth=!snap && lastPosition>=0 && level>lastPosition && (level-lastPosition)*duration<1;
    fill.style.transitionDuration=smooth?'240ms':'0s';
    fill.style.transform='scaleX('+level+')';
    lastPosition=level;
  }
  function applyStyle(value) {
    style=enabled() && styles.some(b=>b.dataset.progress===value) ? value : 'classic';
    if (style==='classic') delete document.body.dataset.progress;
    else document.body.dataset.progress=style;
    for (const button of styles) {
      button.setAttribute('aria-pressed',String(button.dataset.progress===style));
      button.disabled=button.dataset.progress!=='classic' && !enabled();
    }
    lastPosition=-1;
    const seek=$('#seek');
    progress(seek.valueAsNumber,Number(seek.max),true);
  }
  function repaint() {
    for (const badge of badges) badge.hidden = !enabled();
    $('#vape-term').textContent = lifetime() ? 'Бессрочно' : current?.mode === 'test' ? 'Тест без списаний' :
      enabled() ? 'Подписка активна' : '199 ₽ за 30 дней';
    $('#vape-caption').textContent = caption() + (lifetime() ? '' : ' Без автопродления.');
    $('#vape-manage').textContent = enabled() && !lifetime() && current.mode !== 'off' ? 'Управлять подпиской' : 'О подписке';
    $('#palette-hint').textContent = enabled() ? 'Выбери оформление и нажми «Сохранить».' :
      'Классика доступна всем. Остальные варианты открываются с подпиской «вейп».';
    apply(draft);
    applyStyle(style);
  }
  function expire() {
    clearTimeout(expiryTimer);
    if (lifetime()) return;
    if (enabled()) {
      // 30 days exceeds the limit of a signed 32-bit timer delay.
      expiryTimer = setTimeout(expire, Math.min(deadline - Date.now(), 2_000_000_000));
    } else if (deadline) {
      deadline = 0;
      saved = draft = 'classic';
      savedStyle = style = 'classic';
      repaint();
      dirty?.();
      window.dispatchEvent(new Event('soundwave-vape-expired'));
    }
  }
  function update(user) {
    const previous = activeUntil(), next = user?.vape;
    const switched = accountId !== user?.id;
    accountId = user?.id;
    nav.hidden = !accountId;
    current = accountId && next?.lifetime === true && next.mode === 'off' ? next :
      next && next.lifetime === undefined && next.priceRub === 199 && next.days === 30 &&
      ['test','live','off'].includes(next.mode) && Number.isSafeInteger(next.until) &&
      Number.isSafeInteger(next.serverTime) ? next : null;
    deadline = current && !lifetime() && current.until > current.serverTime ?
      Date.now() + current.until - current.serverTime : 0;
    if (switched || !previous || !enabled()) {
      let choice, preference;
      if (enabled()) {
        try { choice = localStorage.getItem(key()); } catch {}
        try { preference = localStorage.getItem(progressKey()); } catch {}
      }
      saved = draft = options.some(b => b.dataset.palette === choice) ? choice : 'classic';
      savedStyle = style = styles.some(b=>b.dataset.progress===preference) ? preference : 'classic';
    }
    expire();
    repaint();
  }
  for (const option of options) option.onclick = () => {
    if (!option.disabled) {
      apply(option.dataset.palette);
      dirty?.();
    }
  };
  for (const button of styles) button.onclick=()=>{
    if (button.disabled) return;
    applyStyle(button.dataset.progress);
    dirty?.();
  };
  window.addEventListener('focus', () => { if (deadline && !enabled()) expire(); });
  return {
    update, enabled, lifetime, activeUntil, caption, progress,
    offer: () => ({mode:current?.mode || 'off', priceRub:199, days:30, until:lifetime() ? 0 : activeUntil()}),
    connect: fn => { dirty = fn; },
    changed: () => draft !== saved || style !== savedStyle,
    cancel() { apply(saved); applyStyle(savedStyle); },
    save() {
      if (accountId && style!==savedStyle && enabled()) {
        localStorage.setItem(progressKey(),style);
        savedStyle=style;
      }
      if (accountId && draft !== saved && enabled()) {
        localStorage.setItem(key(), draft);
        saved = draft;
      }
    },
  };
}
window.soundwaveVape = createVapeThemes();
