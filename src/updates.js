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
  let offered = '';
  let required = false;
  let minimum = '';
  const release = version => typeof version === 'string' &&
    /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/.test(version);
  const belowMinimum = version => minimum && version.localeCompare(minimum, 'en', {numeric:true}) < 0;

  function present() {
    if ((!offered && !required) || dialog.open) return;
    const active = $('dialog[open]');
    if (active) {
      active.addEventListener('close', present, { once: true });
      return;
    }
    closeTrackMenu();
    dialog.showModal();
  }

  // The service can require an already published update. It never chooses
  // the installer URL or hash. Those still come from the native updater.
  window.soundwaveRequireUpdate = version => {
    if (required && (!release(version) || version===minimum || belowMinimum(version))) return;
    required = true;
    if (release(version)) minimum = version;
    if (offered && belowMinimum(offered)) {
      // The service minimum can arrive after a previous offer. Cancel even
      // a partially staged older package, keeping the online gate closed.
      post('later');
      offered = '';
      busy = false;
      progress.hidden = true;
      install.disabled = false;
      dialog.dataset.state = '';
    }
    later.hidden = true;
    $('#update-heading').textContent = 'Нужно обновить soundwave';
    if (!busy) {
      status.textContent = 'Для входа и защищённой переписки нужна новая версия.';
      if (!offered) {
        $('#update-size').textContent = '';
        $('#update-version').textContent = minimum ? 'v' + minimum : 'Новая версия';
        $('#update-label').textContent = 'Открыть релиз на GitHub';
      }
    }
    present();
  };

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
      if (!release(data.version)) return;
      if (belowMinimum(data.version)) {
        if (data.progress != null) post('later');
        return;
      }
      offered = data.version;
      if (!busy) $('#update-label').textContent = 'Обновить';
      $('#update-version').textContent = 'v' + data.version;
      $('#update-size').textContent = (data.bytes / 1048576).toFixed(1).replace('.', ',') + ' МБ';
      if (data.progress != null) downloading(data.progress);
      present();
    } else if (data.state === 'progress' && busy) {
      downloading(data.progress);
    } else if (data.state === 'installing') {
      downloading(100);
    } else if (data.state === 'error' && offered) {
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
    if (dialog.open && required && !offered && !busy) { post('releases'); return; }
    if (!offered || busy || !dialog.open) return;
    downloading(0);
    post('install');
  });
  function defer() {
    if (required || later.disabled || !offered) return;
    offered = '';
    busy = false;
    post('later');
    dialog.close();
  }
  later.addEventListener('click', defer);
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    defer();
  });
  // No polling, visibility or focus listeners. Rust also handles repeated startup events.
  post('check');
})();
