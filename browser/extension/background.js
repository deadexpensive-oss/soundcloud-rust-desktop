'use strict';

// Use the browser-provided URL, never a URL supplied by the page. Short links
// first follow the browser's normal redirect to a public track page.
function publicSong(sender) {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab ||
      sender.tab.incognito || sender.tab.discarded || !sender.url || sender.url.length > 2048) return;
  let url;
  try { url = new URL(sender.url); } catch { return; }
  if (url.protocol !== 'https:' || !['soundcloud.com','www.soundcloud.com','m.soundcloud.com'].includes(url.host) ||
      url.username || url.password || url.hash === '#soundwave-web' ||
      [...url.searchParams.keys()].some(key => /^(secret_token|access_token|code|state)$/i.test(key))) return;
  const path = /^\/([a-z0-9_-]{1,255})\/([a-z0-9_-]{1,255})\/?$/i.exec(url.pathname);
  if (!path || /^(you|discover|stream|charts|search|stations|settings|pages|connect|oauth|login|upload|messages|terms|groups|tags|people|notifications)$/i.test(path[1]) ||
      /^(sets|albums|tracks|reposts|likes|following|followers|popular-tracks|comments|spotlight)$/i.test(path[2])) return;
  return 'https://soundcloud.com/' + path[1] + '/' + path[2];
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message !== 'open-public-song') return;
  const url = publicSong(sender);
  if (!url) return;
  chrome.runtime.sendNativeMessage('io.github.deadexpensive_oss.soundwave', {url}, result => {
    respond(!chrome.runtime.lastError && result?.opened === true ? url : null);
  });
  return true;
});
