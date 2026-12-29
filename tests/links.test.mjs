import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const readExtension = file => read('browser/extension/' + file);
const config = JSON.parse(readExtension('manifest.json'));
const host = JSON.parse(read('browser/soundwave-chromium.json'));
const firefox = JSON.parse(read('browser/soundwave-firefox.json'));
const id = createHash('sha256').update(Buffer.from(config.key, 'base64')).digest('hex')
  .slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));

test('registration, extension and both native clients agree on permitted callers', () => {
  assert.deepEqual(config.permissions, ['nativeMessaging']);
  assert.deepEqual(config.content_scripts[0].matches, [
    'https://soundcloud.com/*', 'https://www.soundcloud.com/*', 'https://m.soundcloud.com/*',
  ]);
  assert.deepEqual(host.allowed_origins, ['chrome-extension://' + id + '/']);
  assert.deepEqual(firefox.allowed_extensions, [config.browser_specific_settings.gecko.id]);
  assert.equal(host.name, firefox.name);
  assert.equal(host.path, '..\\soundwave.exe');
  assert.equal(firefox.path, host.path);
  const installer=read('installer/soundwave.iss');
  assert.ok(installer.includes(host.name));
  const archiveFlags=installer.split(/\r?\n/).filter(line=>/Flags:.*\bextractarchive\b/.test(line));
  assert.equal(archiveFlags.length,2);
  for (const flags of archiveFlags) assert.match(flags,/\brecursesubdirs\b/);
  const registration=read('browser/enable-links.ps1');
  assert.ok(registration.includes(host.name));
  assert.ok(registration.includes('soundwave.exe'));
  for (const value of [...host.allowed_origins, ...firefox.allowed_extensions]) {
    assert.ok(read('src/links.rs').includes(value));
  }
});

const track = 'https://soundcloud.com/wave/january';
function bridge(changes = {}, result = {opened:true}, message = 'open-public-song') {
  let listener, request, response;
  const runtime = {
    id,
    onMessage:{addListener:fn => {listener = fn;}},
    sendNativeMessage(target, data, reply) {
      assert.equal(target, host.name);
      request = JSON.parse(JSON.stringify(data));
      if (result === null) runtime.lastError = {message:'No host'};
      reply(result);
    },
  };
  runInNewContext(readExtension('background.js'), {chrome:{runtime}, URL});
  listener(message, {id, frameId:0, tab:{}, url:track, ...changes}, data => {response = data;});
  return {request, response};
}

test('the browser submits only the canonical path and falls back when closed or missing', () => {
  const page = {url:'https://m.soundcloud.com/wave/january/?utm_source=test#t=50'};
  assert.deepEqual(bridge(page), {request:{url:track},response:track});
  assert.equal(bridge(page, {opened:false}).response, null);
  assert.equal(bridge(page, null).response, null);
  assert.equal(bridge(page, {opened:'true'}).response, null);
});

test('rejects spoofed senders, embedded pages, private shares, auth and unrelated URLs', () => {
  assert.equal(bridge({}, undefined, {url:track}).request, undefined);
  for (const changes of [{id:'different'}, {frameId:1}, {tab:null}, {tab:{incognito:true}}, {tab:{discarded:true}}]) {
    assert.equal(bridge(changes).request, undefined);
  }
  for (const url of [
    'http://soundcloud.com/a/b', 'https://soundcloud.com.evil.example/a/b',
    'https://soundcloud.com:3000/a/b', 'https://user@soundcloud.com/a/b',
    'https://soundcloud.com/a/sets', 'https://soundcloud.com/a/sets/test',
    'https://soundcloud.com/you/likes', 'https://soundcloud.com/settings/profile',
    'https://on.soundcloud.com/AbC123', 'soundwave://room/ABCD1234',
    track + '?secret_token=x', track + '?code=x', track + '/s-secret',
    track + '#soundwave-web', track + '%2Fsets',
  ]) assert.equal(bridge({url}).request, undefined, url);
});

test('the browser keeps its page unless the player acknowledged this exact tab navigation', () => {
  function run(ack, changed = false) {
    const window = {};
    window.top = window;
    let redirect;
    const location = {href: track, replace: value => {redirect = value;}};
    const runtime = {
      getURL: p => 'chrome-extension://' + id + '/' + p,
      sendMessage(_, reply) {
        if (changed) location.href = 'https://soundcloud.com/discover';
        reply(ack);
      },
    };
    runInNewContext(readExtension('content.js'), {chrome:{runtime}, window, location});
    return redirect;
  }
  assert.equal(run(null), undefined);
  assert.equal(run(track, true), undefined);
  const target = new URL(run(track));
  const link = {hidden:true};
  const document = {querySelector: () => link};
  runInNewContext(readExtension('opened.js'), {location:target, document});
  assert.equal(link.href, track + '#soundwave-web');
  assert.equal(link.hidden, false);
  link.hidden = true;
  runInNewContext(readExtension('opened.js'), {location:{hash:'#javascript%3Aalert(1)'}, document});
  assert.equal(link.hidden, true);
});

function player(api) {
  const events = [], plays = [], queue = [];
  let ready;
  function element(tag) {
    return {
      tag, children:[], events:{}, setAttribute(){},
      addEventListener(name, fn) { this.events[name] = fn; },
      append(...items) {this.children.push(...items);},
      replaceChildren(...items) {this.children = items;},
      showModal() {this.open = true;},
      close() {this.open = false; this.events.close?.();},
    };
  }
  const document = {head:element(), body:element(), createElement:element,
    addEventListener(_, fn) {ready = fn;},
    querySelector(selector) {return selector.startsWith('meta[') ? {content:'nonce'} : null;},
  };
  const window = {
    dispatchEvent:e => events.push(e),
    ipc:{postMessage:m => events.push(JSON.parse(m))},
  };
  runInNewContext(read('src/links.js'), {
    window, document, URLSearchParams, AbortController, api,
    CustomEvent: class {constructor(type, {detail}) {this.type = type; this.detail = detail;}},
    normalizeTrack:t => t, isFullTrack:t => t.access === 'playable', durationText:() => '',
    closeTrackMenu(){}, enqueueTrack:t => queue.push(t), discovery:{play:list => plays.push(list)},
  });
  ready();
  return {open:window.soundwaveOpenLink, events, queue, plays, dialog:() => document.body.children.at(-1)};
}

const flush = () => new Promise(resolve => setImmediate(resolve));
test('a shared track resolves a public URN only on demand and never auto-plays', async () => {
  const urn='soundcloud:tracks:2026', calls=[];
  let song={urn,title:'Example',artist:'Test',public:true,access:'playable'};
  const ui=player(async url=>{calls.push(url);return {track:song};});
  for (const bad of [null,1,'soundcloud:tracks:0','soundcloud:users:12',urn+'?secret_token=private',urn+'#x',urn+'\n']) {
    ui.open({urn:bad});
  }
  assert.equal(calls.length,0);
  ui.open({urn});
  await flush();
  assert.deepEqual(calls,['/api/room-track?urn=soundcloud%3Atracks%3A2026']);
  const buttons=()=>ui.dialog().children[2].children;
  assert.equal(ui.queue.length+ui.plays.length,0);
  buttons().find(b=>b.textContent==='В очередь').onclick();
  assert.deepEqual(ui.queue,[song]);
  const original=song;
  for (const patch of [{urn:'soundcloud:tracks:1'},{private:true},{public:false},{access:'preview'}]) {
    song={...original,...patch};
    ui.open({urn});
    await flush();
    assert.equal(buttons().length,1);
  }
  assert.equal(ui.plays.length,0);
});
test('invites announce a code to the rooms UI without automatically joining or starting audio', () => {
  const ui = player(() => assert.fail('invite must not resolve a song'));
  assert.deepEqual(ui.events.shift(), {links:'ready',token:'nonce'});
  ui.open({room:'x'});
  ui.open({room:'ABCD1234'});
  assert.equal(ui.events.length, 1);
  assert.equal(ui.events[0].type, 'soundwave-room-invite');
  assert.equal(ui.events[0].detail.code, 'ABCD1234');
  assert.equal(ui.plays.length, 0);
});

test('a link previews before changing playback, can queue, ignores stale replies and skips previews', async () => {
  const calls = [];
  const ui = player((url, opts) => new Promise(ok => calls.push({url, opts, ok})));
  const song = {title:'January', artist:'Wave', access:'playable'};
  const actions = () => ui.dialog().children[2].children;
  ui.open({track:track + '1'});
  ui.open({track});
  assert.ok(calls[0].opts.signal.aborted);
  assert.equal(new URL(calls[1].url, 'https://example.test/').searchParams.get('url'), track);
  calls[1].ok({track:song});
  calls[0].ok({track:{...song, title:'Obsolete'}});
  await flush();
  assert.equal(ui.plays.length + ui.queue.length, 0);
  actions().find(b => b.textContent === 'В очередь').onclick();
  assert.deepEqual(ui.queue, [song]);
  ui.open({track});
  calls[2].ok({track:{...song, access:'preview'}});
  await flush();
  assert.equal(actions().length, 1);
  ui.open({track});
  calls[3].ok({track:song});
  await flush();
  actions().find(b => b.textContent === 'Слушать').onclick();
  assert.equal(ui.plays[0][0], song);
});
