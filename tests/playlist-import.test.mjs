import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

const source = name => readFileSync(new URL('../src/'+name,import.meta.url),'utf8');
const view = source('playlist-import.js');
const context = {window:{}, TextDecoder, URLSearchParams,
  normalizeTrack:t=>t, isFullTrack:t=>t.access==='playable'};
runInNewContext(source('import-matches.js') + '\n' + view.slice(0,view.indexOf('window.soundwavePlaylistImport =')),context);
const {rank} = context.window.soundwaveImportMatches;
const {parts,decode,query,search} = context.window.soundwaveImportPlan;
const wanted = {artist:'Группа А', title:'Время', duration:120000};
const urn = id => 'soundcloud:tracks:'+id;
const track = (id,changes={}) => ({...wanted,urn:urn(id),public:true,access:'playable',...changes});
const row = id => ({selected:urn(id),options:[track(id)]});

test('exact title and artist, including credits from a label, beat different versions', () => {
  const candidates = [track(1,{title:'Время (remix)'}), track(2,{artist:'Группа Б'}),track(3,{duration:240000}),
    track(4,{artist:'Артист',title:'Группа А — время (Official Audio)',duration:118000})];
  const result=rank(wanted,candidates);
  assert.equal(result.selected,urn(4));
  assert.equal(result.options[0].urn,urn(4));
  assert.equal(rank(wanted,candidates.slice(0,3)).selected,'');
  assert.equal(rank(wanted,[]).selected,'');
  assert.equal(rank(wanted,[track(6,{title:'Время — live'})]).selected,'');
});

test('hyphens, punctuation and Cyrillic spelling, bounded distinct suggestions', () => {
  const t={artist:'А-Б',title:'Пойдём домой'};
  const results=rank(t,[track(1,{artist:'лейбл',title:'А-Б - ПОЙДЕМ ДОМОЙ'}),track(1,t),
    ...Array.from({length:10},(_,i)=>track(i+2))]);
  assert.equal(results.selected,urn(1));
  assert.equal(results.options.length,5);
  assert.equal(new Set(results.options.map(t=>t.urn)).size,5);
  assert.equal(rank(t,[track(7,{artist:'А',title:'Б - Пойдем домой'})]).selected,'');
});

test('file decoding accepts Cyrillic UTF-8, BOM UTF-16 and legacy Windows text',()=>{
  assert.equal(decode(Buffer.from('Список')),'Список');
  assert.equal(decode(Buffer.from('\uFEFFСписок','utf16le')),'Список');
  assert.equal(decode(Uint8Array.of(0xcf,0xf0,0xe8,0xe2,0xe5,0xf2)),'Привет');
  const q = query({artist:'э'.repeat(180),title:'🐱'.repeat(120)});
  assert.equal([...q].length,160);
  assert.equal(q.includes('\uFFFD'),false);
  assert.match(q,/э 🐱/);
});

test('a catalog lookup transmits only the artist and title, never private tracks, clips or metadata',async()=>{
  const control = new AbortController();
  context.api = async(url,options)=>{
    const parsed=new URL(url,'https://test.invalid');
    assert.equal(parsed.pathname,'/api/catalog');
    assert.deepEqual([...parsed.searchParams],[['kind','tracks'],['q','Группа А Время']]);
    assert.equal(options.signal,control.signal);
    assert.equal(options.background,true);
    return {tracks:[track(1,{private:true}),track(2,{access:'preview'}),track(3,{access:'blocked'}),
      track(4,{public:false}),track(5,{urn:'soundcloud:playlists:42'}),track(6)]};
  };
  const result=await search(wanted,query(wanted),control.signal);
  assert.equal(result.options.length,1);
  assert.equal(result.selected,urn(6));
  context.api=async()=>{control.abort();return {tracks:[track(7)]};};
  await assert.rejects(search(wanted,query(wanted),control.signal),{name:'AbortError'});
});

test('creation keeps first occurrence, preserves order and accepts only current suggestions',()=>{
  const invalid = {selected:urn(8),options:[track(7)]};
  const list = parts('  Мой список  ',[row(9),invalid,row(2),row(9),row('001'),row('5\n'),row(4)]);
  assert.deepEqual(JSON.parse(JSON.stringify(list)),[{title:'Мой список',tracks:[urn(9),urn(2),urn(4)]}]);
  for (const name of [' ', '\t', 'a'.repeat(81), 'abc\ndef']) assert.equal(parts(name,[row(2)]).length,0);
  assert.equal(parts('a',[invalid]).length,0);
});

test('large playlists are split at 500 unique records without losing the last track or truncating emoji',()=>{
  for (const n of [1,499,500,501,1000,2000]) {
    const rows=Array.from({length:n},(_,i)=>row(i+1));
    const list=parts('🎧'.repeat(80),rows);
    assert.equal(list.length,Math.ceil(n/500));
    for (const [i,p] of list.entries()) {
      assert.equal([...p.title].length,80);
      assert.equal(p.title.includes('\uFFFD'),false);
      assert.equal(p.tracks.length,Math.min(500,n-i*500));
      assert.equal(p.tracks[0],urn(i*500+1));
    }
    assert.equal(list.at(-1).tracks.at(-1),urn(n));
  }
});

test('settings hosts the only unlink control, import is lazy and the search shortcut still works',()=>{
  const html=source('player.html');
  assert.equal(html.includes('id="disconnect"'),false);
  assert.equal(html.includes('Ctrl K'),false);
  assert.match(html,/aria-keyshortcuts="Control\+K Control\+F"/);
  assert.match(source('player.js'),/KeyK.*KeyF/);
  assert.equal(source('social.js').includes('Отвязать профиль'),false);
  assert.match(html,/data-settings="integrations"[^]*?id="confirm-unlink"/);
  assert.match(html,/data-panel="import"/);
  assert.match(html,/data-settings="import"/);
  assert.doesNotMatch(html,/src="\/(?:import-|playlist-import)/);
  assert.doesNotMatch(view,/\.innerHTML|\.outerHTML|fetch\(|\.insertAdjacentHTML|localStorage|sessionStorage/);
});
