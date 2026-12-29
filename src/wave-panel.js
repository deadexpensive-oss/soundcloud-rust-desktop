'use strict';

// The studio reflects the one playback queue used by the dock, media keys
// and rooms. Choosing a mood is silent until the user starts a new wave.
window.soundwaveWavePanel = (() => {
  const panel = $('#wave-studio');
  const moods = [...panel.querySelectorAll('#wave-moods button')];
  const genre = $('#wave-genre');
  const discover = $('#wave-discoveries');
  const listen = $('#wave-listen');
  const reset = $('#wave-reset');
  const again = $('#wave-again');
  const previous = $('#wave-previous');
  const next = $('#wave-next');
  const jacket = $('#wave-jacket');
  let art = '';
  for (const [key, [title]] of Object.entries(waveStyles)) genre.add(new Option(title, key));
  for (const button of moods) {
    button.onclick = () => updateWaveSettings({mood: button.dataset.mood});
  }
  genre.onchange = () => updateWaveSettings({genre: genre.value});
  discover.onchange = () => updateWaveSettings({discoveries: discover.checked});
  reset.onclick = () => updateWaveSettings(safeWaveSettings(null));
  const applied = () => wave && sameWaveSettings(wave.settings, waveSettings);
  const selected = () => applied() && wave.queue === playback.queue && playback.queue[playback.index];
  listen.onclick = () => {
    if (selected()) $('#toggle-play').click();
    else if (!applied() || !wave.busy) startWave();
  };
  again.onclick = () => { if (!wave?.busy) startWave(); };
  previous.onclick = () => { if (selected()) $('#previous').click(); };
  next.onclick = () => { if (selected()) $('#next').click(); };
  function text(el, value) { if (el.textContent !== value) el.textContent = value; }
  function prop(el, key, value) { if (el[key] !== value) el[key] = value; }
  function attr(el, key, value) { if (el.getAttribute(key) !== value) el.setAttribute(key, value); }

  function showCover(track) {
    const url = coverUrl(track?.artwork || track?.artistInfo?.avatar) || '';
    if (url === art) return;
    art = url;
    jacket.replaceChildren();
    jacket.hidden = !url;
    if (!url) return;
    const image = new Image();
    image.alt = '';
    image.decoding = 'async';
    const high = url.replace(/-large\.(jpg|jpeg|png|webp)$/i, '-t500x500.$1');
    const fail = () => { if (art === url) jacket.hidden = true; };
    jacket.append(image);
    setCoverImage(image, high, () => {
      if (art !== url) return;
      if (high !== url) setCoverImage(image, url, fail);
      else fail();
    });
  }
  function syncTransport() {
    if (panel.hidden) return;
    const track = selected();
    prop(previous, 'hidden', !track);
    prop(next, 'hidden', !track);
    prop(previous, 'disabled', !track || $('#previous').disabled);
    prop(next, 'disabled', !track || $('#next').disabled);
  }
  function sync() {
    const hidden = view.name !== 'wave';
    prop(panel, 'hidden', hidden);
    if (hidden) {
      if (art) showCover(null);
      return;
    }
    const { mood, genre: style, discoveries } = waveSettings;
    for (const button of moods) attr(button, 'aria-pressed', String(mood === button.dataset.mood));
    attr(panel, 'data-mood', mood);
    prop(genre, 'value', style);
    prop(discover, 'checked', discoveries);
    prop(reset, 'hidden', mood === 'mine' && style === 'all' && !discoveries);
    text($('#wave-combination'), [waveMoods[mood].label, waveStyles[style][0],
      discoveries && 'Больше открытий'].filter(Boolean).join('  ·  '));

    const track = selected();
    const paused = track && !playback.wantsPlay;
    const busy = applied() && wave.busy && !track;
    const changed = wave && !applied();
    const label = !account.connected ? 'Подключить SoundCloud' : busy ? 'Подбираем треки…' :
      changed ? 'Применить и слушать' : track ? paused ? 'Продолжить' : 'Пауза' :
      wave?.message ? 'Попробовать ещё' : 'Слушать волну';
    attr(listen, 'aria-label', label);
    attr(listen, 'data-action', track && !paused ? 'pause' : 'play');
    prop(listen, 'disabled', !account.checked || !!busy);
    text($('#wave-listen-text'),label);
    attr(panel, 'data-now', String(!!track));
    prop(again, 'hidden', !track);
    prop(again, 'disabled', !!wave?.busy);
    text($('#wave-song'), track ? artistTrackTitle(track) : '');
    text($('#wave-author'), track ? track.artist : changed
      ? 'Текущая очередь сменится при запуске' : !account.connected ? ''
      : hasWaveFilter(waveSettings) || discoveries ? 'Подборка с учётом твоих предпочтений' : 'По твоим лайкам и плейлистам');
    showCover(track);
    syncTransport();
  }
  sync();
  return {sync, syncTransport};
})();
