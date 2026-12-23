'use strict';

// The server supplies the entitlement. Local storage contains only a preferred
// colour name, scoped to the soundwave account, never the purchase status.
function createVapeThemes() {
  const options = [...document.querySelectorAll('#palettes button')];
  const badges = [...document.querySelectorAll('[data-my-vape]')];
  const nav = $('[data-panel="appearance"]');
  let accountId, expiryTimer, dirty, current, deadline = 0;
  let saved = 'classic', draft = 'classic';
  const key = () => 'soundwave.palette.v1.' + accountId;
  const lifetime = () => current?.lifetime === true;
  const enabled = () => lifetime() || deadline > Date.now();
  const activeUntil = () => lifetime() ? Infinity : enabled() ? current.until : 0;
  const caption = () => {
    if (lifetime()) return 'Значок и все темы доступны бессрочно.';
    if (!enabled()) return 'Значок, цвет и градиенты ника, а также три дополнительные темы для плеера.';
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
  function repaint() {
    for (const badge of badges) badge.hidden = !enabled();
    $('#vape-term').textContent = lifetime() ? 'Бессрочно' : current?.mode === 'test' ? 'Тест без списаний' :
      enabled() ? 'Подписка активна' : '199 ₽ за 30 дней';
    $('#vape-caption').textContent = caption() + (lifetime() ? '' : ' Без автопродления.');
    $('#vape-manage').textContent = enabled() && !lifetime() && current.mode !== 'off' ? 'Управлять подпиской' : 'О подписке';
    $('#palette-hint').textContent = enabled() ? 'Выбери тему и нажми «Сохранить».' :
      'Классика доступна всем. Остальные темы открываются с подпиской «вейп».';
    apply(draft);
  }
  function expire() {
    clearTimeout(expiryTimer);
    if (lifetime()) return;
    if (enabled()) {
      // 30 days exceeds the largest timer delay supported by WebView2.
      expiryTimer = setTimeout(expire, Math.min(deadline - Date.now(), 2_000_000_000));
    } else if (deadline) {
      deadline = 0;
      saved = draft = 'classic';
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
      let choice;
      if (enabled()) {
        try { choice = localStorage.getItem(key()); } catch {}
      }
      saved = draft = options.some(b => b.dataset.palette === choice) ? choice : 'classic';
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
  window.addEventListener('focus', () => { if (deadline && !enabled()) expire(); });
  return {
    update, enabled, lifetime, activeUntil, caption,
    offer: () => ({mode:current?.mode || 'off', priceRub:199, days:30, until:lifetime() ? 0 : activeUntil()}),
    connect: fn => { dirty = fn; },
    changed: () => draft !== saved,
    cancel: () => apply(saved),
    save() {
      if (accountId && draft !== saved && enabled()) {
        saved = draft;
        localStorage.setItem(key(), saved);
      }
    },
  };
}
window.soundwaveVape = createVapeThemes();
