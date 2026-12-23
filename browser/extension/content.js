'use strict';

(() => {
  const page = location.href;
  if (window !== window.top || location.hash === '#soundwave-web') return;
  // Do not block or cancel a normal navigation until the player acknowledges.
  chrome.runtime.sendMessage('open-public-song', url => {
    if (chrome.runtime.lastError || !url || page !== location.href) return;
    location.replace(chrome.runtime.getURL('opened.html') + '#' + encodeURIComponent(url));
  });
})();
