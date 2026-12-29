'use strict';

// A link opens a preview. Neither a browser redirect nor another local program
// is allowed to stop the current song, join a room or start audio automatically.
(() => {
  let dialog;
  let active;
  let waiting;

  function element(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text) e.textContent = text;
    return e;
  }

  function button(label, action, primary = false) {
    const b = element('button', primary ? 'accent' : 'secondary', label);
    b.type = 'button';
    b.onclick = action;
    return b;
  }

  function createDialog() {
    const css = element('link');
    css.rel = 'stylesheet';
    css.href = '/links.css';
    document.head.append(css);
    const d = element('dialog');
    d.id = 'link-preview';
    d.setAttribute('aria-labelledby', 'link-heading');
    d.addEventListener('close', () => {
      if (d.open) return;
      active?.abort();
      d.replaceChildren();
    });
    document.body.append(d);
    return d;
  }

  async function preview(url,urn) {
    active?.abort();
    active = new AbortController();
    const { signal } = active;
    dialog ||= createDialog();
    const title = element('h2', '', 'Трек SoundCloud');
    title.id = 'link-heading';
    const info = element('div', 'link-description', 'Загружаем трек…');
    info.setAttribute('role', 'status');
    const actions = element('div', 'dialog-actions');
    const cancel = button('Закрыть', () => dialog.close());
    actions.append(cancel);
    dialog.replaceChildren(title, info, actions);
    closeTrackMenu();
    if (!dialog.open) dialog.showModal();
    try {
      const request = urn ? '/api/room-track?' + new URLSearchParams({urn}) : '/api/resolve?' + new URLSearchParams({url});
      const result = await api(request, { signal, priority: true, timeout: 18000 });
      if (signal.aborted || !dialog.open) return;
      const track = normalizeTrack(result.track);
      if (!track || track.private || !isFullTrack(track) || (urn && (!track.public || track.urn!==urn))) {
        info.textContent = 'По этой ссылке нет доступного полного трека.';
        return;
      }
      const art = element('div', 'cover');
      art.setAttribute('aria-hidden', 'true');
      if (track.artwork) {
        const image = element('img');
        image.alt = '';
        art.append(image);
        setCoverImage(image, track.artwork);
      }
      const text = element('div', 'link-caption');
      text.append(element('strong', '', track.title),
        element('span', '', [track.artist, durationText(track.duration)].filter(Boolean).join(' · ')));
      info.replaceChildren(art, text);
      actions.append(button('В очередь', () => {
        dialog.close();
        enqueueTrack(track);
      }), button('Слушать', () => {
        dialog.close();
        discovery.play([track]);
      }, true));
    } catch (error) {
      if (signal.aborted || !dialog.open) return;
      info.textContent = error.status === 401 ? 'Войдите в SoundCloud, чтобы открыть трек.'
        : 'Не удалось открыть трек. Проверьте ссылку и подключение к SoundCloud.';
      actions.append(error.status === 401 ? button('Войти', () => {
        dialog.close();
        showAccount();
      }, true) : button('Повторить', () => preview(url,urn), true));
    }
  }

  function present() {
    if (!waiting) return;
    if (document.body.dataset?.login === 'required') return;
    const modal = document.querySelector('dialog[open]:not(#link-preview)');
    if (modal) {
      modal.addEventListener('close', present, {once:true});
      return;
    }
    const link = waiting;
    waiting = null;
    if (link.room) {
      if (dialog?.open) dialog.close();
      window.dispatchEvent(new CustomEvent('soundwave-room-invite', {detail:{code:link.room}}));
    } else preview(link.track,link.urn);
  }

  if (document.body.dataset?.login === 'required') window.addEventListener('soundwave-ready', present, {once:true});
  window.soundwaveOpenLink = link => {
    if (link?.urn !== undefined) {
      if (typeof link.urn !== 'string' || !/^soundcloud:tracks:[1-9]\d{0,18}$/.test(link.urn)) return;
      waiting = {urn:link.urn};
    } else {
      if (typeof link?.track !== 'string' && !/^[A-Z0-9]{8}$/.test(link?.room || '')) return;
      waiting = link;
    }
    present();
  };

  document.addEventListener('DOMContentLoaded', () => {
    const token = document.querySelector('meta[name="soundwave-token"]').content;
    window.ipc?.postMessage(JSON.stringify({links:'ready', token}));
  }, {once:true});
})();
