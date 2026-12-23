'use strict';

(() => {
  let track;
  try { track = decodeURIComponent(location.hash.slice(1)); } catch { return; }
  if (!/^https:\/\/soundcloud\.com\/[a-z0-9_-]{1,255}\/[a-z0-9_-]{1,255}$/i.test(track)) return;
  const link = document.querySelector('a');
  link.href = track + '#soundwave-web';
  link.hidden = false;
})();
