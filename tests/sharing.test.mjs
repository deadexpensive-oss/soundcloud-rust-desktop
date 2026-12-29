import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source=file=>readFileSync(new URL('../src/'+file,import.meta.url),'utf8');
const player=source('player.js'),direct=source('direct.js');
function section(code,start,end) {
  const from=code.indexOf(start),to=code.indexOf(end,from+start.length);
  assert.ok(from>=0 && to>from,'Missing code '+start);
  return code.slice(from,to);
}
function helpers(request=()=>assert.fail('unexpected request')) {
  return runInNewContext([
    section(player,'function isFullTrack(','function setStatus('),
    section(player,'function canShareTrack(',"$('#menu-share').onclick"),
    section(direct,'function trackText(','function trackLabel('),
    section(direct,'async function deliverTrack(','let sharing;'),
    '({canShareTrack,trackText,readTrack,deliverTrack})',
  ].join('\n'),{URL,request});
}
const song={public:true,private:false,url:'https://soundcloud.com/test/example',urn:'soundcloud:tracks:2026',
  title:'One song',artist:'Artist',playable:true,access:'playable',artwork:'https://i1.sndcdn.com/test.jpg'};
const peer={id:'a',canWrite:true,protection:'encrypted'};

test('context menu preserves the chosen track and dismisses before opening a single recipient picker',()=>{
  assert.match(source('player.html'),/id="menu-share"[^>]+>Поделиться треком<\/button>/);
  const control={},events=[];
  const script=section(player,"$('#menu-share').onclick","$('#menu-remove').onclick");
  const ctx={$:id=>{assert.equal(id,'#menu-share');return control;},trackMenu:{track:song},
    canShareTrack:helpers().canShareTrack,closeTrackMenu:()=>{events.push('close');ctx.trackMenu=null;},
    window:{soundwaveShareTrack:track=>events.push(track)}};
  runInNewContext(script,ctx);
  control.onclick();
  assert.deepEqual(events,['close',song]);
  ctx.trackMenu={track:{...song,private:true}};
  control.onclick();
  assert.deepEqual(events,['close',song,'close']);
});

test('share payload contains only a public track name, artist and URN',()=>{
  const {trackText,readTrack}=helpers();
  const text=trackText(song);
  assert.equal(text,'♫ One song\nArtist\nsoundcloud:tracks:2026');
  assert.equal(text.includes('https:'),false);
  assert.equal(text.includes('sndcdn'),false);
  assert.deepEqual({...readTrack({protection:'encrypted',text})},{title:song.title,artist:song.artist,urn:song.urn});
  const noisy=trackText({...song,title:'Hello\nWorld\u0000\u202e',artist:'A'.repeat(1400)});
  assert.equal(noisy.split('\n').length,3);
  assert.ok(noisy.length<500);
  assert.equal(readTrack({protection:'encrypted',text:noisy}).title,'Hello World');
  for (const patch of [{public:false},{private:true},{access:'preview'},{playable:false},{url:'not a url'},
    {url:song.url+'/s-extra'},{url:song.url+'?secret_token=secret'},{url:song.url+'#fragment'},
    {url:'https://elsewhere.test/one/two'},{url:'https://who@soundcloud.com/a/b'},
    {urn:''},{urn:'soundcloud:tracks:0'},{urn:'soundcloud:tracks:42?query'},{urn:'soundcloud:users:42'}])
    assert.equal(trackText({...song,...patch}),null);
});

test('no actionable attachment in legacy, invalid, multiline or arbitrary URL messages',()=>{
  const {readTrack,trackText}=helpers();
  const text=trackText(song);
  for (const protection of ['invalid','legacy',undefined]) assert.equal(readTrack({protection,text}),null);
  for (const payload of [text+'\ntrailing',text+'?x=1',text.replace('tracks','users'),'♫ Hello\nA\nhttps://evil.test',
    '♫ One\nA\nsoundcloud:tracks:0','♫ \nA\nsoundcloud:tracks:1','hello'])
    assert.equal(readTrack({protection:'encrypted',text:payload}),null);
});

test('first share confirms the recipient key without loading a conversation or marking it read',async()=>{
  const calls=[];
  const {deliverTrack,trackText}=helpers(async(route,body)=>{
    calls.push([route,{...body}]);
    if (route==='direct/recipient') return {peer};
    assert.equal(route,'direct/send');
    return {sent:true};
  });
  const key='c'.repeat(32),text=trackText(song);
  await deliverTrack(peer,text,key,()=>true);
  assert.deepEqual(calls,[['direct/recipient',{peer:peer.id}],['direct/send',{peer:peer.id,text,nonce:key}]]);
});

test('closed or switched sessions, blocked recipients, changed keys and old clients never get plaintext',async()=>{
  for (const [patch,code] of [[{id:'other'},'chat_restricted'],[{blocked:true},'chat_restricted'],
    [{canWrite:false},'chat_restricted'],[{protection:'changed'},'key_conflict'],[{protection:'pending'},'peer_update_required'],
    [{protection:undefined},'peer_update_required']]) {
    const {deliverTrack}=helpers(async route=>{
      assert.equal(route,'direct/recipient');
      return {peer:{...peer,...patch}};
    });
    await assert.rejects(deliverTrack(peer,'hidden','k',()=>true),e=>e.code===code);
  }
  const {deliverTrack}=helpers(async route=>{assert.equal(route,'direct/recipient');return {peer};});
  await deliverTrack(peer,'hidden','k',()=>false);
  await assert.rejects(helpers(async()=>({peer})).deliverTrack(peer,'hidden','k',()=>true),e=>e.code==='message_changed');
});

test('a chat notification coalesces updates without reloading friends until the contacts revision changes',()=>{
  const script=section(direct,'function refresh(contacts','window.addEventListener(\'focus\'');
  let loads=0,callback;
  const refresh=runInNewContext(script+'\nrefresh',{
    disconnected:false,network:{},pane:{hidden:false},document:{hidden:false},unlocked:true,
    friendsActive:true,needFriends:false,refreshTimer:null,chat:null,search:{value:''},syncTabs(){},
    loadFriends(){loads++;},loadInbox(){assert.fail('unnecessary inbox read');},
    setTimeout(fn){callback=fn;return 7;},
  });
  refresh(false);callback();
  assert.equal(loads,0);
  refresh(false);refresh(true);refresh(false);callback();
  assert.equal(loads,1);
});
