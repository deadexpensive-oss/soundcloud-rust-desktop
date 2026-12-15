'use strict';

(() => {
  const dialog = $('#update-dialog');
  const install = $('#update-install');
  const later = $('#update-later');
  const status = $('#update-status');
  const progress = $('#update-progress');
  const token = $('meta[name="soundwave-token"]').content;
  const post = update => window.ipc?.postMessage(JSON.stringify({ update, token }));
  let busy = false;
  let offered = false;

  function present() {
    if (!offered || dialog.open) return;
    const active = $('dialog[open]');
    if (active) {
      active.addEventListener('close', present, { once: true });
      return;
    }
    closeTrackMenu();
    dialog.showModal();
  }

  function downloading(value) {
    busy = true;
    install.disabled = true;
    later.disabled = value === 100;
    later.textContent = 'Отмена';
    progress.hidden = false;
    progress.value = value;
    status.textContent = value === 100 ? 'Запускаем установку…' : 'Загружаем обновление…';
    $('#update-label').textContent = value + '%';
    dialog.dataset.state = 'downloading';
  }

  window.soundwaveUpdate = data => {
    if (data.state === 'offer') {
      offered = true;
      $('#update-version').textContent = 'v' + data.version;
      $('#update-size').textContent = (data.bytes / 1048576).toFixed(1).replace('.', ',') + ' МБ';
      if (data.progress != null) downloading(data.progress);
      present();
    } else if (data.state === 'progress' && busy) {
      downloading(data.progress);
    } else if (data.state === 'installing') {
      downloading(100);
    } else if (data.state === 'error') {
      busy = false;
      progress.hidden = true;
      install.disabled = later.disabled = false;
      later.textContent = 'Позже';
      status.textContent = data.message;
      $('#update-label').textContent = 'Повторить';
      dialog.dataset.state = 'error';
    }
  };

  install.addEventListener('click', () => {
    if (!offered || busy || !dialog.open) return;
    downloading(0);
    post('install');
  });
  function defer() {
    if (later.disabled || !offered) return;
    offered = false;
    busy = false;
    post('later');
    dialog.close();
  }
  later.addEventListener('click', defer);
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    defer();
  });
  // No polling, visibility or focus listeners. Rust also guards against WebView reloads.
  post('check');
})();
