'use strict';

// Only read track metadata. File paths, stream URLs and provider IDs are never resolved.
window.soundwaveImportFormats = (() => {
  const maxTracks = 2000;
  const maxPlaylists = 2000;
  const maxLength = 5 * 1024 * 1024;
  const tooMany = () => new Error('В одном списке может быть до 2 000 треков.');
  const noTracks = () => new Error('Не нашёл треков. Укажи исполнителя и название в формате «Исполнитель — Трек».');
  const separator = /\s[-–—−]\s|—/u;

  function label(value) {
    if (typeof value !== 'string' || value.length > 512) return '';
    const text = value.replace(/\s+/gu, ' ').trim().normalize('NFC');
    if (/[\\\x00-\x1f]|^\/|^(?:~|\.\.?)\/|^[a-z]:\/|<\/?[a-z!][^<>]*>/iu.test(text) ||
        /:\/\/|\b(?:www\.|spotify:|javascript:|data:|file:)|\b[\w.-]+\.[a-z]{2,}\/\S/iu.test(text) ||
        /\.(?:mp3|flac|m4a|aac|wav|ogg|opus|wma|mp4|m3u8?)$/iu.test(text)) return '';
    return text;
  }

  function milliseconds(value, unit) {
    if (typeof value === 'string') {
      value = value.trim().replace(',', '.');
      if (/^(?:\d{1,2}:[0-5]\d|\d{1,3}):[0-5]\d(?:\.\d+)?$/.test(value)) {
        value = value.split(':').reduce((total, n) => total * 60 + Number(n), 0);
        unit = 's';
      } else if (/^\d+(?:\.\d+)?$/.test(value)) value = Number(value);
      else return null;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    const ms = Math.round(unit === 's' || (!unit && value < 10000) ? value * 1000 : value);
    return ms > 0 && ms <= 86400000 ? ms : null;
  }

  function textTrack(line, duration = null) {
    const text = label(line);
    const split = separator.exec(text);
    if (!split) return null;
    return {artist:text.slice(0, split.index), title:text.slice(split.index + split[0].length), duration};
  }

  // Inspect only the first record. Quoted names may themselves contain separators.
  function delimiterFor(text, name) {
    if (/\.tsv$/i.test(name)) return '\t';
    let quoted = false, delimiter = '';
    for (let i = 0; i < Math.min(65536, text.length); i++) {
      const ch = text[i];
      if (ch === '"') quoted = !quoted;
      if (quoted) continue;
      if (ch === '\n') break;
      if (ch === '\t') return '\t';
      if (ch === ',' || ch === ';') delimiter ||= ch;
    }
    if (delimiter && !/\.csv$/i.test(name) && !text.startsWith('"') &&
        separator.test(text.split('\n', 1)[0])) return '';
    return delimiter;
  }

  // RFC 4180 quoting also applies to tab- and semicolon-separated exports.
  function* rows(text, delimiter) {
    let row = [], cell = '', quoted = false, closed = false;
    const invalid = () => new Error('Проверь кавычки в таблице с треками.');
    for (let i = 0; i <= text.length; i++) {
      const ch = text[i] ?? '\n';
      if (quoted) {
        if (ch !== '"') cell += ch;
        else if (text[i + 1] === '"') { cell += '"'; i++; }
        else { quoted = false; closed = true; }
      } else if (ch === delimiter || ch === '\n') {
        if (row.length >= 128) throw new Error('В таблице слишком много столбцов.');
        row.push(cell.trim());
        cell = '';
        closed = false;
        if (ch === '\n') {
          if (row.some(Boolean)) yield row;
          row = [];
        }
      } else if (closed) {
        if (!/\s/.test(ch)) throw invalid();
      } else if (!cell && ch === ' ') continue;
      else if (ch === '"' && !cell) quoted = true;
      else cell += ch;
      if (cell.length > 65536) throw new Error('Слишком длинное поле в таблице с треками.');
    }
    if (quoted) throw invalid();
  }

  function table(text, delimiter, result, add) {
    const records = rows(text, delimiter);
    const first = records.next().value;
    if (!first) throw noTracks();
    const keys = first.map(s => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''));
    const column = pattern => keys.findIndex(key => pattern.test(key));
    const artist = column(/^(?:(?:track)?artist(?:names?|s)?|performers?|исполнительи?|исполнители|имяисполнителя|артисты?|автор|группа)$/);
    const title = column(/^(?:track(?:name|title)?|song(?:name|title)?|title|name|название(?:трека|песни|композиции|аудиозаписи)?|трек|песня|композиция)$/);
    const length = column(/^(?:trackduration|duration|length|time|длительность|продолжительность|время)(?:ms|millis|s|sec|seconds|мс|с|сек)?$/);
    const unit = /(?:ms|millis|мс)$/.test(keys[length]) ? 'ms' : /(?:s|sec|seconds|с|сек)$/.test(keys[length]) ? 's' : '';
    const code = column(/^isrc$/);
    const playlist = column(/^(?:playlist(?:name|title)?|плейлист|названиеплейлиста)$/);
    const headed = artist >= 0 && title >= 0;
    const linkColumn = column(/^(?:url|uri|trackuri|trackurl|ссылка|путь|path|filename)$/);
    if (!headed && (first.length !== 2 || artist >= 0 || title >= 0 || linkColumn >= 0)) {
      throw new Error('Нужны столбцы «Исполнитель» и «Название» или две колонки без заголовков.');
    }
    if (!headed) add({artist:first[0], title:first[1]});
    for (const row of records) {
      if (!headed) add(row.length === 2 ? {artist:row[0], title:row[1]} : null);
      else {
        result.title ||= label(row[playlist]);
        add({artist:row[artist], title:row[title], duration:milliseconds(row[length], unit), isrc:row[code]});
      }
    }
  }

  function jsonTrack(item) {
    if (typeof item === 'string') return textTrack(item);
    if (!item || typeof item !== 'object') return null;
    const track = (typeof item.track === 'object' && item.track) || item.localTrack || item.audio || item.item || item;
    if (track.type === 'episode') return null;
    const artists = track.artists ?? track.artist ?? track.artistName ?? track.main_artists;
    const artist = Array.isArray(artists)
      ? artists.slice(0, 16).map(a => label(a?.name ?? a)).filter(Boolean).join(', ')
      : artists?.name ?? artists;
    const title = track.trackName ?? track.title ?? track.name ?? track.track;
    const version = label(track.version ?? track.subtitle);
    const ms = track.duration_ms ?? track.durationMs;
    return {
      title:version && typeof title === 'string' ? title + ' (' + version + ')' : title, artist,
      duration:ms != null ? milliseconds(ms, 'ms') : milliseconds(track.duration),
      isrc:track.external_ids?.isrc ?? track.externalIds?.isrc ?? track.isrc,
    };
  }

  // Only inspect known playlist containers. The chooser and the parser must
  // agree on the index even for empty playlists or identical display names.
  function jsonRoot(data) {
    return data?.response ?? data?.result ?? data?.data ?? data;
  }
  function playlistName(list, index) {
    return label(list?.name ?? list?.title) || 'Плейлист ' + (index + 1);
  }
  function names(text) {
    if (typeof text !== 'string' || text.length > maxLength || !/^\s*\{/.test(text)) return [];
    let data;
    try { data = JSON.parse(text.trimStart()); }
    catch { return []; }
    const lists = jsonRoot(data)?.playlists;
    if (!Array.isArray(lists) || lists.length < 2 || lists.length > maxPlaylists) return [];
    return lists.map(playlistName);
  }

  function json(text, result, add, selectedIndex) {
    let data;
    try { data = JSON.parse(text); }
    catch { throw new Error('Не удалось прочитать JSON. Проверь формат файла.'); }
    let list = jsonRoot(data);
    if (Array.isArray(list?.playlists)) {
      const lists = list.playlists;
      if (!lists.length) throw noTracks();
      if (lists.length > maxPlaylists) throw new Error('В одном файле может быть до 2 000 плейлистов.');
      if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= lists.length) {
        throw new Error('Выбери плейлист из списка.');
      }
      list = lists[selectedIndex];
      if (lists.length > 1) result.title = playlistName(list, selectedIndex);
    }
    list = list?.playlist ?? list;
    result.title ||= label(list?.name ?? list?.title ?? data?.name ?? data?.title);
    const tracks = list?.tracks ?? list?.audios ?? list?.items ?? list;
    const items = tracks?.items ?? tracks;
    if (!Array.isArray(items)) throw noTracks();
    // Older VK responses put the item count at index zero.
    const start = typeof items[0] === 'number' ? 1 : 0;
    if (items.length - start > maxTracks) throw tooMany();
    for (let i = start; i < items.length; i++) add(jsonTrack(items[i]));
  }

  // Some copied rows contain a song, artist and clock on separate lines.
  // Only infer a layout when every block is complete. A stray timestamp
  // must never turn a header, an album or the next track into an artist.
  function copiedRows(lines, add) {
    const time = /^(?:\d{1,2}:)?\d{1,3}:[0-5]\d$/;
    if (!lines.some(line=>time.test(line.trim()))) return false;
    const parsed = [];
    let fields = [];
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (!time.test(line)) {
        fields.push(line);
        if (fields.length > 3) return false;
        continue;
      }
      if (fields.length === 3 && /^\d{1,4}[.)]?$/.test(fields[0])) fields.shift();
      const duration = milliseconds(line);
      if (fields.length === 2) {
        parsed.push({title:fields[0], artist:fields[1], duration});
      } else if (fields.length === 1) {
        parsed.push(textTrack(fields[0].replace(/^(?:\d{1,4}[.)]|[•*])\s+/, ''), duration));
      } else return false;
      fields = [];
    }
    if (fields.length || !parsed.length) return false;
    for (const row of parsed) add(row);
    return true;
  }

  function plain(text, m3u, result, add) {
    const lines = text.split('\n', maxTracks * 5 + 2);
    if (lines.length > maxTracks * 5 + 1) throw tooMany();
    if (!m3u && copiedRows(lines,add)) return;
    for (let line of lines) {
      line = line.trim();
      if (!line) continue;
      if (m3u) {
        if (/^#PLAYLIST:/i.test(line)) result.title ||= label(line.slice(10));
        if (!/^#EXTINF:/i.test(line)) continue;
        const match = /^#EXTINF:\s*([+-]?\d+(?:\.\d+)?)[^,]*,(.*)$/i.exec(line);
        add(match && textTrack(match[2], milliseconds(match[1], 's')));
      } else add(textTrack(line.replace(/^(?:\d{1,4}[.)]|[•*])\s+/, '')));
    }
  }

  function parse(text, fileName = '', selectedIndex = 0) {
    if (typeof text !== 'string' || !text.length) throw noTracks();
    if (text.length > maxLength) throw new Error('Список слишком большой. Раздели его на несколько файлов.');
    if (text.includes('\0') || /^\s*<(?:!doctype|html|head|body|table|\?xml)\b/i.test(text)) {
      throw new Error('Нужен текстовый список, CSV, TSV, M3U или JSON.');
    }
    text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/^(?:[ ]*\n)+/, '');
    const result = {title:'', tracks:[], skipped:0, duplicates:0};
    const seen = new Set();
    let count = 0;
    function add(track) {
      if (++count > maxTracks) throw tooMany();
      const title = label(track?.title), artist = label(track?.artist);
      if (!title || !artist) { result.skipped++; return; }
      const key = (artist + '\n' + title).toLowerCase();
      if (seen.has(key)) { result.duplicates++; return; }
      seen.add(key);
      const isrc = typeof track.isrc === 'string' ? track.isrc.replace(/[- ]/g, '').toUpperCase() : '';
      const row = {title, artist, duration:track.duration ?? null};
      if (/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(isrc)) row.isrc = isrc;
      result.tracks.push(row);
    }
    const name = typeof fileName === 'string' ? fileName.split(/[\\/]/).pop() : '';
    if (/\.json$/i.test(name) || /^\s*(?:\{|\[\s*[\[{"\]\d])/.test(text)) json(text, result, add, selectedIndex);
    else if (/\.m3u8?$/i.test(name) || /^#(?:EXTM3U|EXTINF:|PLAYLIST:)/im.test(text)) plain(text, true, result, add);
    else {
      const directive = /^sep=([,;\t])\n/i.exec(text);
      if (directive) text = text.slice(directive[0].length);
      const delimiter = directive?.[1] || delimiterFor(text, name);
      if (delimiter) table(text, delimiter, result, add);
      else plain(text, false, result, add);
    }
    if (!result.tracks.length) throw noTracks();
    result.title ||= label(name.replace(/\.[^.]+$/, ''));
    return result;
  }

  return {parse, names};
})();
