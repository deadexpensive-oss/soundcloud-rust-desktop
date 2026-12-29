import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const read = file => readFileSync(new URL('../src/'+file,import.meta.url),'utf8');
const player = read('player.js');
const source = player.slice(player.indexOf('function coverUrl('),player.indexOf('// Some networks')) + '\n' + read('discord.js');
const cover = 'https://i1.sndcdn.com/cover.png';
const song = {title:'Ночь',artist:'Поезд',artwork:cover+'?temporary=1#ignore',artistInfo:{avatar:'https://i2.sndcdn.com/artist.jpg'}};
const custom = 'https://i.imgur.com/picture.gif';

function rpc(saved) {
  const frames = [], audio = {paused:false,readyState:3,duration:90,currentTime:10,ended:false};
  const playback = {queue:[{...song}],index:0,ready:true};
  const context = {
    audio, playback, URL, Date:{now:()=>100000}, clearTimeout,
    account:{avatar:'https://i1.sndcdn.com/me.png'},
    localStorage:{getItem:()=>JSON.stringify(saved)},
    playerFetch:async (path,request)=>{
      assert.equal(path,'/discord/presence');
      frames.push(JSON.parse(request.body));
    }
  };
  const methods = runInNewContext(source + '\n' + [
    'defaultDiscordId="123456789".repeat(2);',
    '({discordAppearance,discordImageUrl,discordCard,',
    'update(){refreshDiscordActivity(); return discordPending;},',
    'clear(){clearDiscordActivity();return discordPending;}});'
  ].join('\n'),context);
  return {...methods,frames,audio,playback,account:context.account};
}

test('legacy preferences keep the cover and pause, remove private URL data and avoid duplicate RPC frames', async () => {
  const r=rpc({enabled:true,id:''});
  await r.update(); await r.update();
  assert.equal(r.frames.length,1);
  assert.deepEqual(r.frames[0].track,{title:'Ночь',artist:'Поезд',paused:false,artwork:cover,start:90,end:180});
  r.audio.paused=true;
  await r.update();
  assert.equal(r.frames[1].track.paused,true);
  assert.equal(r.frames[1].track.start,null);
  assert.equal(r.frames[1].track.end,null);
  r.playback.queue[0].private=true;
  await r.update();
  assert.equal(r.frames.at(-1).track,null);
  await r.clear();
  assert.equal(r.frames.length,3);
  const off=rpc({enabled:false});
  await off.update();
  assert.equal(off.frames.length,0);
});

test('custom Discord image and templates honor hidden progress, pause and private tracks', async () => {
  const view={art:'custom',image:custom,layout:'custom',details:'♪ {артист} / {трек}',state:'слушаю {ТРЕК}',progress:false,keepPaused:false};
  const r=rpc({enabled:true,view});
  await r.update();
  assert.deepEqual(r.frames[0].track, {title:'♪ Поезд / Ночь',artist:'слушаю Ночь',paused:false,custom_image:custom,start:null,end:null});
  r.audio.paused=true;
  await r.update();
  assert.equal(r.frames.at(-1).track,null);
  r.audio.paused=false;
  r.playback.queue[0].private=true;
  await r.update();
  assert.equal(r.frames.length,2);
});

test('RPC artwork sources are explicit and templates treat song names as plain text', () => {
  const r=rpc();
  for(const [art,expected] of Object.entries({cover,artist:song.artistInfo.avatar,profile:r.account.avatar,none:undefined})){
    const card=r.discordCard(song,r.discordAppearance({art,layout:'artist'}),false,r.account.avatar);
    assert.equal(card.title,'Поезд');
    assert.equal(card.artist,'Ночь');
    assert.equal(card.artwork,expected);
    assert.equal(card.custom_image,undefined);
  }
  const unsafe={...song,title:'{артист} $&\nтест',artwork:custom};
  const card=r.discordCard(unsafe,r.discordAppearance({layout:'custom',details:'{трек}'}),false,'');
  assert.equal(card.title,'{артист} $&тест');
  assert.equal(card.artwork,undefined);
  assert.equal(card.custom_image,undefined);
});

test('missing covers use the soundwave logo, respect explicit choices and match the preview clock', async () => {
  const r=rpc({enabled:true});
  const track=r.playback.queue[0];
  r.audio.duration=98.92;
  for (const artwork of [null, '', track.artistInfo.avatar, 'https://i1.sndcdn.com/avatars-123-large.jpg']) {
    track.artwork=artwork;
    const card=r.discordCard(track,r.discordAppearance({art:'cover'}),false,r.account.avatar);
    assert.equal(card.app_logo,true);
    assert.equal(card.artwork,undefined);
    assert.equal(card.custom_image,undefined);
  }
  await r.update();
  assert.equal(r.frames[0].track.app_logo,true);
  assert.equal(r.frames[0].track.end-r.frames[0].track.start,98);
  for (const art of ['artist','profile','none','custom']) {
    const card=r.discordCard(track,r.discordAppearance({art,image:custom}),false,r.account.avatar);
    assert.equal(card.app_logo,undefined);
  }
  track.artwork=cover;
  await r.update();
  assert.equal(r.frames[1].track.artwork,cover);
  assert.equal(r.frames[1].track.app_logo,undefined);
});

test('custom pictures accept plain public HTTPS files, rejecting local hosts, credentials and signed links', () => {
  const r=rpc();
  assert.equal(r.discordImageUrl(custom),custom);
  assert.equal(r.discordImageUrl('https://images.example.com/pic.AVIF'),'https://images.example.com/pic.AVIF');
  for (const bad of ['https://localhost/test.png','http://example.com/test.jpg','file:///C:/cat.png',
     'https://[::1]/a.gif','https://127.1/test.png','https://user:pass@example.com/test.jpg',
     'https://192.168.1.1/x.png','https://localhost.local/p.png','https://fake.invalid/p.jpg',
     'https://example.com:444/test.gif','https://someone.org/unsafe.svg','https://example.com/a.png#frag',
     'https://example.com/a.png?access_token=test','https://example.com/'+ 'a'.repeat(314)+'.png']) {
    assert.equal(r.discordImageUrl(bad),'',bad);
    assert.equal(r.discordAppearance({art:'custom',image:bad}).art,'cover');
  }
});
