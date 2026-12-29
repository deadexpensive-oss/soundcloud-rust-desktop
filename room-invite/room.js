'use strict';

// This static page never queries a room or sends its code to a server.
// Only an explicit user gesture copies a value or hands off to the player.
const get = id => document.getElementById(id);
const page = 'https://deadexpensive-oss.github.io/soundcloud-rust-desktop/';
const field = get('code');
const link = get('open');
const notice = get('notice');
const manual = get('manual');
const form = get('make');
const entry = get('entry');
let generation = 0;

function showInvitation() {
  ++generation;
  const match = /^#([A-Za-z0-9]{8})$/.exec(location.hash);
  const code = match ? match[1].toUpperCase() : '';
  field.textContent = code;
  notice.textContent = '';
  entry.value = '';
  manual.hidden = true;
  manual.value = '';
  get('invite').hidden = !code;
  form.hidden = Boolean(code);
  get('hint').textContent = code ? 'Тебя пригласили в комнату'
    : location.hash ? 'Ссылка неполная. Вставь код комнаты или попроси новое приглашение.'
    : 'Вставь код комнаты или старую ссылку из плеера, чтобы получить ссылку для друзей.';
  if (code) link.href = 'soundwave://room/' + code;
  else link.removeAttribute('href');
}

async function copy(asLink) {
  const code = field.textContent;
  if (!code) return;
  const value = asLink ? page+'#'+code : code;
  const job = ++generation;
  manual.hidden = true;
  manual.value = '';
  try {
    await navigator.clipboard.writeText(value);
    if (job===generation) notice.textContent = asLink ? 'Ссылка скопирована' : 'Код скопирован';
  } catch {
    if (job!==generation) return;
    notice.textContent = 'Скопируй выделенный текст';
    manual.hidden = false;
    manual.value = value;
    manual.focus();
    manual.select();
  }
}

if (window.top===window.self) {
  form.onsubmit = event => {
    event.preventDefault();
    const raw = entry.value.trim();
    const code = raw.startsWith(page+'#') ? raw.slice(page.length+1) : raw.replace(/^soundwave:\/\/room\//i,'');
    if (!/^[a-z0-9]{8}$/i.test(code)) {
      notice.textContent = 'Укажи восемь латинских букв или цифр из приглашения.';
      entry.focus();
      return;
    }
    history.replaceState(null, '', '#'+code.toUpperCase());
    showInvitation();
    return copy(true);
  };
  get('copy').onclick = () => copy(false);
  get('share').onclick = () => copy(true);
  window.addEventListener('hashchange',showInvitation);
  showInvitation();
}
