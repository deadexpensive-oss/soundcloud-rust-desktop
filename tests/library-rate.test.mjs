import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

function part(name, first, last) {
  const code = readFileSync(new URL('../src/' + name + '.js', import.meta.url), 'utf8');
  const start = code.indexOf(first);
  const end = code.indexOf(last, start);
  assert.ok(start >= 0 && end > start, first);
  return code.slice(start, end);
}
const source = [
  part('player', 'let libraryWait = null;', 'function accountMessage()'),
  part('player', 'async function loadAccountSection(', 'function stopAccountPlayback('),
  part('playlist-library', 'const playlistGridSection', 'let playlistCovers'),
  part('playlist-library', 'async function readPlaylistGrid(', 'function renderAccountPlaylistGrid('),
  part('overview', 'let overview;', 'function addPlaylistArtwork('),
].join('\n');

const tick = () => new Promise(resolve => setImmediate(resolve));
const limit = seconds => Response.json({error:'limited',retryAfter:seconds},{status:429});
const ok = (data = {tracks:[],playlists:[]}) => Response.json(data);
function fixture(...replies) {
  const calls = [], timers = new Map(), started = [], warmed = [];
  let now = 5000;
  const document = Object.assign(new EventTarget(),{hidden:false});
  const account = {connected:true};
  const view = {};
  const context = {
    account,view,document,window:{scrollTo(){}},waveScope:'listener-a',performance:{now:()=>now},
    apiRunning:false,apiQueue:[],AbortController, URLSearchParams, $:()=>({value:'all'}),
    setTimeout(fn,ms){timers.set(fn,ms);return fn;},
    clearTimeout(id){timers.delete(id);},
    beginTask() { view.task?.abort(); view.task = new AbortController(); return view.task.signal; },
    paging:{error:'',seen:new Set()},render(){},renderPlaylistShelf(){},loadPlaylistCover(){},
    prepareWave(){warmed.push(now);},discovery:{start(){started.push(now);}},nextCursor:next=>next??null,
    uniqueTracks:x=>x,isFullTrack:()=>true,normalizeTrack:x=>x,rememberTrackLikes(){},
    appendTracks:(a,b)=>a.push(...b),
    async playerFetch(url, options) {
      calls.push([url,options.method || 'GET']);
      const reply = replies.shift();
      assert.ok(reply,'unexpected call to '+url);
      return reply;
    }
  };
  const getOverview = runInNewContext(source + '\n;() => overview',context);
  return {context,calls,timers,document,account,view,started,warmed,getOverview,
    async fire(){
      assert.equal(timers.size,1);
      const [[fn,delay]]=timers;
      timers.delete(fn);
      now += delay;
      await fn();
      await tick();
      return delay;
    }
  };
}

test('a stream rate limit pauses only speculative streams for that user and honors Retry-After',async()=>{
  const {context:c,calls}=fixture(limit(12),ok(),ok(),ok(),ok());
  const stream='/api/stream?urn=1';
  const prefetch=()=>c.api(stream,{speculative:true});
  await assert.rejects(prefetch(),{status:429,retryAfter:12});
  await assert.rejects(prefetch(),{status:429,retryAfter:12});
  assert.equal(calls.length,1);
  await c.api('/api/library?section=likes');
  await c.api(stream);
  c.waveScope='listener-b';
  await prefetch();
  c.waveScope='listener-a';
  c.performance.now=()=>17000;
  await prefetch();
  assert.equal(calls.length,5);
});

test('library 429 pauses pending GETs including recommendations, without blocking playback or account actions',async()=>{
  const {context:c,calls}=fixture(limit(9),ok(),ok(),ok());
  const reads=await Promise.allSettled([
    c.api('/api/library?section=playlists'), c.api('/api/library?section=likes'),
    c.api('/api/trending'), c.api('/api/related?urn=17'), c.api('/api/track-likes?urn=8')]);
  assert.ok(reads.every(r=>r.reason?.status===429 && r.reason?.retryAfter===9));
  assert.equal(calls.length,1);
  await c.api('/api/track-likes',{method:'POST'});
  await c.api('/api/stream?urn=17');
  await c.api('/api/status');
  assert.equal(calls.length,4);
  assert.equal(c.libraryWaitSeconds(),9);
  c.waveScope='listener-b';
  assert.equal(c.libraryWaitSeconds(),0);
});

test('background starter and import lookups honor cooldowns without suppressing audio or manual search',async()=>{
  const {context:c,calls}=fixture(limit(20),ok(),ok());
  await assert.rejects(c.api('/api/catalog?q=first',{background:true}),{status:429});
  await assert.rejects(c.api('/api/catalog?q=second',{background:true}),{status:429});
  assert.equal(calls.length,1);
  await c.api('/api/stream?urn=42');
  await c.api('/api/catalog?q=manual');
  assert.equal(calls.length,3);
});

test('an audio lookup runs while the library is busy and queued rapid skips only send the last lookup', async () => {
  let finishLibrary, finishFirst;
  const {context:c, calls} = fixture(new Promise(ok=>{finishLibrary=ok;}),
    new Promise(ok=>{finishFirst=ok;}), ok({url:'last'}));
  const library = c.api('/api/library?section=likes');
  const first = c.api('/api/stream?urn=1', {priority:true});
  await tick();
  assert.deepEqual(calls.map(([path])=>path), ['/api/library?section=likes', '/api/stream?urn=1']);
  const cancelled = new AbortController();
  const old = c.api('/api/stream?urn=2',{signal:cancelled.signal, priority:true});
  cancelled.abort();
  const rejected = assert.rejects(old, {name:'AbortError'});
  const last = c.api('/api/stream?urn=3',{priority:true});
  finishFirst(ok({url:'first'}));
  assert.equal((await first).url,'first');
  await rejected;
  assert.equal((await last).url,'last');
  assert.equal(calls.length,3);
  assert.equal(calls.at(-1)[0],'/api/stream?urn=3');
  finishLibrary(ok());
  await library;
});

test('a discarded slow preload never stalls a direct choice on another track', async () => {
  let release;
  const {context:c, calls}=fixture(new Promise(ok=>{release=ok;}),ok({url:'selected'}));
  const controller = new AbortController();
  const prefetch=c.api('/api/stream?urn=2',{signal:controller.signal,speculative:true});
  await tick();
  controller.abort();
  const old=assert.rejects(prefetch,{name:'AbortError'});
  const foreground=c.api('/api/stream?urn=3',{priority:true});
  await tick();
  assert.equal(calls.length,2);
  assert.equal((await foreground).url,'selected');
  release(ok({url:'discarded'}));
  await old;
});

test('a profile change discards in-flight and queued audio even before reaching the decoder', async () => {
  let finish;
  const {context:c, calls} = fixture(new Promise(ok=>{finish=ok;}));
  const first = c.api('/api/stream?urn=1');
  await tick();
  const second = c.api('/api/stream?urn=2');
  c.waveScope='new-listener';
  finish(ok({url:'expired'}));
  const results=await Promise.allSettled([first,second]);
  assert.ok(results.every(r=>r.status==='rejected'&&r.reason.status===409));
  assert.equal(calls.length,1);
});

test('a queued playlist import cannot write into a different profile',async()=>{
  let finish;
  const {context:c,calls} = fixture(new Promise(resolve=>{finish=resolve;}));
  const loading=c.api('/api/status');
  const write=c.api('/api/playlist-tracks',{method:'POST',ownerScope:c.waveScope});
  c.waveScope='listener-b';
  finish(ok());
  await loading;
  await assert.rejects(write,/Профиль SoundCloud изменился/);
  assert.deepEqual(calls,[['/api/status','GET']]);
});

test('a late response does not throttle another profile, an unrelated limit does not throttle the library',async()=>{
  let finish;
  const deferred=new Promise(resolve=>{finish=resolve;});
  const {context:c,calls}=fixture(deferred,limit(40),ok());
  const pending=c.api('/api/library?section=history');
  c.waveScope='listener-b';
  finish(limit(120));
  await assert.rejects(pending,{status:429});
  assert.equal(c.libraryWaitSeconds(),0);
  await assert.rejects(c.api('/api/profile'),{status:429});
  await c.api('/api/library?section=history');
  assert.equal(calls.length,3);
});

test('overview makes a single request under quota pressure and restarts only after the cooldown',async()=>{
  const s=fixture(limit(15),ok(),ok(),ok());
  await s.context.showOverview();
  assert.equal(s.calls.length,1);
  assert.match(s.view.message,/через 15 с/);
  assert.equal(s.getOverview().sharedError,true);
  assert.equal(s.started.length,0);
  assert.equal(s.warmed.length,0);
  assert.equal(await s.fire(),15300);
  assert.equal(s.calls.length,4);
  assert.equal(s.started.length,1);
  assert.equal(s.warmed.length,1);
  assert.equal(s.view.message,'');
  assert.equal(s.getOverview().sharedError,false);
  assert.equal(s.timers.size,0);
});

test('one unreachable library request stops queued work and manual retry starts fresh',async()=>{
  for(const status of [451,504,502]){
    const s=fixture(Response.json({error:'connection down',connection:status===502},{status}),ok(),ok(),ok());
    await s.context.showOverview();
    assert.equal(s.calls.length,1);
    assert.equal(s.view.message,'connection down');
    assert.equal(s.getOverview().sharedError,true);
    assert.equal(s.view.loading,false);
    assert.equal(s.timers.size,0);
    assert.equal(s.started.length+s.warmed.length,0);
    await s.context.showOverview();
    assert.equal(s.calls.length,4);
    assert.equal(s.view.message,'');
    assert.equal(s.started.length,1);
    assert.equal(s.warmed.length,1);
  }
});

test('one shared retry keeps already loaded playlists visible when the connection drops',async()=>{
  const s=fixture(ok({playlists:[{urn:'playlist:1'}]}),Response.json({error:'offline'},{status:504}));
  await s.context.showOverview();
  assert.equal(s.calls.length,2);
  assert.equal(s.getOverview().sharedError,true);
  assert.equal(s.getOverview().playlists[0].urn,'playlist:1');
  assert.equal(s.view.message,'offline');
  assert.equal(s.started.length+s.warmed.length,0);
});

test('an unavailable playlist alone does not suppress other content or background loads',async()=>{
  const s=fixture(Response.json({error:'missing'},{status:502}),ok(),ok());
  await s.context.showOverview();
  assert.equal(s.getOverview().sharedError,false);
  assert.equal(s.calls.length,3);
  assert.equal(s.started.length,1);
  assert.equal(s.warmed.length,1);
});

test('no polling loop after a second denial or an invalid delay',async()=>{
  for (const delay of [6,301,86401,-3,0,'2',null]) {
    const s=fixture(limit(delay),limit(delay));
    await s.context.loadAccountSection('likes');
    if(delay===6) await s.fire();
    assert.equal(s.calls.length,delay===6 ? 2 : 1);
    assert.equal(s.timers.size,0);
    assert.equal(s.account.connected,true);
    assert.equal(s.view.loading,false);
  }
});

test('switching screens, logging out and minimizing do not trigger background library reads',async()=>{
  for (const action of ['hide','change','abort','logout','abort-hidden']) {
    const s=fixture(limit(3),ok({tracks:[{urn:'track:1'}]}));
    await s.context.loadAccountSection('likes');
    if(action==='abort') s.view.task.abort();
    else {
      if(action==='change') s.context.waveScope='listener-b';
      if(action==='logout') s.account.connected=false;
      s.document.hidden=true;
      await s.fire();
      assert.equal(s.calls.length,1);
      if(action==='abort-hidden') s.view.task.abort();
      s.document.hidden=false;
      s.document.dispatchEvent(new Event('visibilitychange'));
      await tick();
      s.document.dispatchEvent(new Event('visibilitychange'));
      await tick();
    }
    assert.equal(s.calls.length,action==='hide' ? 2 : 1);
    assert.equal(s.timers.size,0);
    if(action==='hide') assert.equal(s.account.tracks[0].urn,'track:1');
  }
});

test('a partially loaded playlist grid keeps cards, pauses pagination and retries missing sources only',async()=>{
  const s=fixture(ok({playlists:[{urn:'one'}]}),limit(6),ok({playlists:[{urn:'two'}]}),ok());
  await s.context.loadAccountSection('playlist-library');
  assert.equal(s.calls.length,2);
  assert.equal(s.account.next,null);
  assert.equal(s.account.playlists[0].urn,'one');
  await s.fire();
  assert.equal(s.calls.length,4);
  assert.equal(s.calls.filter(([url])=>url.endsWith('section=playlists')).length,1);
  assert.deepEqual(Array.from(s.account.playlists,x=>x.urn),['one','two']);
  assert.equal(s.account.error,'');
  assert.equal(s.timers.size,0);
});
