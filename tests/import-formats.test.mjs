import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source = readFileSync(new URL('../src/import-formats.js', import.meta.url), 'utf8');
const window = {};
// No DOM, storage, network or filesystem APIs are available to the importer.
runInNewContext(source, {window});
const parse = (...args) => structuredClone(window.soundwaveImportFormats.parse(...args));
const names = input => structuredClone(window.soundwaveImportFormats.names(input));
const track = (artist, title, duration = null) => ({artist, title, duration});

test('copied playlist tables can have a title, artist and playing time on separate lines',()=>{
  assert.deepEqual(parse('1\nМаяк\nСевер\n3:07\n2\nA song\nAn artist\n4:01').tracks,
    [track('Север','Маяк',187000),track('An artist','A song',241000)]);
  assert.deepEqual(parse('Город — Рассвет\n4:15').tracks,[track('Город','Рассвет',255000)]);
  assert.throws(()=>parse('Первый\nВторой\n03:00\nНеполная строка'));
});

test('pasted lists keep order and punctuation, folding whitespace, case and canonical Unicode for duplicates', () => {
  const input = [
    '\uFEFF1. AC/DC — Live, Pt. 2 - Extended',
    '2) Кино\t –  Звезда',
    '• Café − 灯り 🌆',
    'CAFE\u0301 - 灯り 🌆',
    '',
    'кино - звезда',
    'Запись без исполнителя',
  ].join('\r\n');
  assert.deepEqual(parse(input), {
    title:'', tracks:[track('AC/DC','Live, Pt. 2 - Extended'),track('Кино','Звезда'),track('Café','灯り 🌆')],
    skipped:1, duplicates:2,
  });
  assert.equal(parse('A - B', 'C:\\Users\\Me\\Весна.1.txt').title, 'Весна.1');
  assert.deepEqual(parse('А—Б').tracks,[track('А','Б')]);
});

test('Exportify supports quoted commas, escaped quotes, multiline cells, BOM, ISRC and explicit milliseconds', () => {
  const text = '\uFEFFTrack URI,Track Name,Album Name,Artist Name(s),Duration (ms),ISRC\r\n' +
    'spotify:track:abc,"Say ""Hi"",\r\nfriend",Album,"One, Two",9999,us-abc-24-12345\r\n' +
    'spotify:track:def,Two,Other,Three,199871,not-an-isrc\r\n' +
    'spotify:track:xyz,,Other,Missing,,';
  assert.deepEqual(parse(text, 'Favourites.csv'), {
    title:'Favourites', tracks:[{...track('One, Two','Say "Hi", friend',9999), isrc:'USABC2412345'},
      track('Three','Two',199871)], skipped:1, duplicates:0,
  });
});

test('Russian spreadsheets, Excel delimiter hints and copied TSV identify columns by header', () => {
  const csv = 'sep=;\nНазвание трека;Исполнитель;Длительность (сек);Плейлист\n' +
    '"Дорога; домой";Ёж;81,25;Лето\nВетер;Море;140;Лето';
  assert.deepEqual(parse(csv, 'file.csv'), {
    title:'Лето', tracks:[track('Ёж','Дорога; домой',81250),track('Море','Ветер',140000)], skipped:0, duplicates:0,
  });
  const tsv = 'Исполнители\tНазвание\tВремя\nНочь\tСевер\t03:02\nРыбы\tВолны\t1:01:07\nДом\tДым\t-1';
  assert.deepEqual(parse(tsv).tracks, [track('Ночь','Север',182000),track('Рыбы','Волны',3667000),track('Дом','Дым')]);
  assert.deepEqual(parse('А\tБ\nВ\tГ').tracks,[track('А','Б'),track('В','Г')]);
  assert.deepEqual(parse('"Три; четыре","Пять, шесть"', 'a.csv').tracks,[track('Три; четыре','Пять, шесть')]);
  assert.deepEqual(parse('Artist, Title, Duration\nА, "Б, В", 1:60:07').tracks,[track('А','Б, В')]);
});

test('M3U and M3U8 read only EXTINF metadata, never file paths or URLs', () => {
  const list = '#EXTM3U\n#PLAYLIST:Дорога\n#EXTINF:198.5,Артист — Трек, часть 1\n' +
    'https://example.test/stream\n#EXTINF:-1,One - Two\nC:\\Music\\A - B.mp3\n' +
    '#EXTINF:50,No artist\n/local/file.ogg\nFolder/Artist - Track\n';
  for (const name of ['', 'a.m3u', 'a.M3U8']) {
    assert.deepEqual(parse(list, name), {
      title:'Дорога', tracks:[track('Артист','Трек, часть 1',198500),track('One','Two')], skipped:1, duplicates:0,
    });
  }
});

test('Spotify Web API, account exports and saved tracks accept named artists and ignore episodes and missing tracks', () => {
  const web = {name:'My list', tracks:{items:[
    {track:{name:'Air',artists:[{name:'Á'},{name:'Y'}],duration_ms:187100,external_ids:{isrc:'GBABC1800001'}}},
    {track:null}, {track:{type:'episode',name:'Podcast',artists:['Host']}},
    {item:{name:'Earth',artists:['X'],duration_ms:122000}},
  ]}};
  assert.deepEqual(parse(JSON.stringify(web)), {
    title:'My list', tracks:[{...track('Á, Y','Air',187100),isrc:'GBABC1800001'},track('X','Earth',122000)],
    skipped:2, duplicates:0,
  });
  const exportList = {playlists:[{name:'Playlist',items:[
    {track:{artistName:'B',trackName:'C',trackUri:'spotify:track:abc'}},
    {track:null,localTrack:{artistName:'D',trackName:'E'}}, {episode:{episodeName:'Not music'}},
  ]}]};
  assert.deepEqual(parse(JSON.stringify(exportList)), {
    title:'Playlist',tracks:[track('B','C'),track('D','E')],skipped:1,duplicates:0,
  });
  assert.deepEqual(parse('{"tracks":[{"artist":"A","album":"B","track":"C"}]}').tracks,[track('A','C')]);
});

test('Spotify archives expose ordered playlist names and parse only the chosen playlist', () => {
  const song = name => ({track:{artistName:'Группа',trackName:name}});
  const playlists = [
    {name:'Весна',items:[song('Один'),song('Один')]},
    {name:'Весна',items:[null,song('Три'),song('Один')]},
    {name:'<b>Неверное имя</b>',items:[song('Два')]},
    {name:'Пустой',items:[]},
    {name:'Большой',items:Array(2001).fill(null)},
  ];
  const json = '\uFEFF\n' + JSON.stringify({playlists});
  assert.deepEqual(names(json),['Весна','Весна','Плейлист 3','Пустой','Большой']);
  assert.deepEqual(parse(json),{
    title:'Весна',tracks:[track('Группа','Один')],skipped:0,duplicates:1,
  });
  assert.deepEqual(parse(json,'Playlist1.json',1),{
    title:'Весна',tracks:[track('Группа','Три'),track('Группа','Один')],skipped:1,duplicates:0,
  });
  assert.equal(parse(json,'Playlist1.json',2).title,'Плейлист 3');
  assert.throws(() => parse(json,'',3), /Не нашёл треков/);
  assert.throws(() => parse(json,'',4), /2 000 треков/);
  for (const index of [-1, 5, 0.5, '1', null]) assert.throws(() => parse(json,'',index), /Выбери плейлист/);
  assert.deepEqual(names(JSON.stringify({data:{playlists}})),names(json));
});

test('playlist discovery returns an empty list for single playlists and non-archive input', () => {
  for (const input of ['{"playlists":[{"name":"Solo"}]}','{"playlists":[]}','{"tracks":[]}',
    'Artist - Track', 'Artist,Title\nA,B', null, '', '{"playlists": [']) assert.deepEqual(names(input),[]);
  const tooMany = JSON.stringify({playlists:Array(2001).fill(null)});
  assert.deepEqual(names(tooMany),[]);
  assert.throws(() => parse(tooMany),/2 000 плейлистов/);
});

test('VK and Yandex Music preserve versions, artist names, and per-service duration units', () => {
  const vk = {artist:'Кот',title:'Март',subtitle:'Remix',duration:163,url:'https://example.test'};
  for (const response of [{items:[vk]}, [1,vk], {audios:[vk]}]) {
    assert.deepEqual(parse(JSON.stringify({response})).tracks,[track('Кот','Март (Remix)',163000)]);
  }
  const yandex = {result:{playlist:{title:'Ночь',tracks:[
    {track:{title:'Утро',artists:[{name:'Дом'},{name:'Свет'}],version:'Live',durationMs:8400}},
    {id:'12345',albumId:'12'}, {track:{title:'Утро',artists:['Дом','Свет'],version:'Live'}},
  ]}}};
  assert.deepEqual(parse(JSON.stringify(yandex)), {
    title:'Ночь',tracks:[track('Дом, Свет','Утро (Live)',8400)],skipped:1,duplicates:1,
  });
});

test('URLs, HTML and paths are excluded from metadata and input cannot substitute instructions for track data', () => {
  const bad = ['https://example.test/Artist - song', 'C:\\Music\\Band - Song',
    'relative/Artist - Song.flac', '/home/name/Music - title', 'X - //example.com/hidden',
    'Artist - spotify:track:test','<img src=x onerror=alert()> - track', 'Artist - javascript:alert(1)'];
  assert.deepEqual(parse(['One - Song',...bad].join('\n')), {
    title:'', tracks:[track('One','Song')], skipped:bad.length, duplicates:0,
  });
  for (const text of ['', '   ', null, 'spotify:playlist:abc', 'https://music.yandex.ru/playlists/123',
    '<!doctype html>\nArtist - Song', 'Artist - Song\0', '{"tracks":[{"url":"https://example.test"}]}']) {
    assert.throws(() => parse(text), /[а-яё]/i);
  }
});

test('malformed or ambiguous exports explain the problem instead of guessing', () => {
  assert.throws(() => parse('{"tracks": ['), /JSON/);
  assert.throws(() => parse('Track Name,Album Name,ISRC\nA,B,C'), /Исполнитель/);
  assert.throws(() => parse('URL,ID\nhttps://example.test/track,123'), /Исполнитель/);
  assert.throws(() => parse('Artist,Track\n"Oops,Song'), /кавычки/);
  assert.throws(() => parse('Artist,Track\n"A"x,B'), /кавычки/);
});

test('the 2,000 row cap and size limits apply before de-duplication, without silently truncating', () => {
  const rows = Array.from({length:2000}, (_,i) => 'Band - Song ' + i);
  assert.equal(parse(rows.join('\n')).tracks.length,2000);
  assert.throws(() => parse(rows.concat('Band - Song 1').join('\n')), /2 000/);
  assert.throws(() => parse('Artist,Title\n' + 'A,B\n'.repeat(2001)), /2 000/);
  assert.throws(() => parse(JSON.stringify(Array(2001).fill('X - Y'))), /2 000/);
  assert.throws(() => parse('A - B\n' + 'x'.repeat(5 * 1024 * 1024)), /слишком большой/);
  assert.throws(() => parse('Artist,Title\nX,' + 'a'.repeat(65537)), /длинное поле/);
});
