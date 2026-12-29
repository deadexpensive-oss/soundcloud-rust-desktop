'use strict';

// Metadata only. The caller supplies public, playable search results.
window.soundwaveImportMatches = (() => {
  function key(value) {
    return typeof value === 'string' ? value.normalize('NFKC').toLowerCase().replaceAll('ё', 'е')
      .replace(/['’]/gu, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim() : '';
  }

  function credit(track, expectedArtist) {
    const uploader = key(track.artist);
    const artist = expectedArtist || uploader;
    const parts = (track.title || '').split(/[-‐‑‒–—−]/u).map(key).filter(Boolean);
    // A label can upload "Artist — Track". Only remove the complete expected
    // credit so hyphens inside artist and song names do not cut them short.
    let prefix = '';
    for (let i = 0; artist && i < parts.length - 1; i++) {
      prefix = prefix ? prefix + ' ' + parts[i] : parts[i];
      if (prefix === artist) {
        parts.splice(0, i + 1);
        break;
      }
      if (!artist.startsWith(prefix + ' ')) break;
    }
    // Keep every version, guest and remix credit in the comparison.
    const title = parts.join(' ').replace(/ (?:official (?:audio|(?:music |lyric )?video)|официальный клип|официальное (?:аудио|видео))$/u, '');
    return { artist: prefix === artist ? artist : uploader, title, uploader };
  }

  // Character pairs help order near misses for manual review. They never
  // turn a partial artist or title match into an automatic selection.
  function pairs(text) {
    const result = new Set();
    for (let i = 1; i < text.length; i++) result.add(text.slice(i - 1, i + 1));
    return result;
  }

  function similarity(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    const left = pairs(a), right = pairs(b);
    let common = 0;
    for (const pair of left) if (right.has(pair)) common++;
    return 2 * common / (left.size + right.size || 1);
  }

  function rank(source, candidates) {
    const wanted = credit(source);
    const ranked = [];
    for (const track of candidates) {
      if (typeof track?.urn !== 'string' || !track.urn || !track.title) continue;
      const actual = credit(track, wanted.artist);
      const exact = wanted.artist && wanted.title && wanted.artist === actual.artist && wanted.title === actual.title;
      // Allow for whole-second exports and small differences in leading or
      // trailing silence. Longer recordings still get a five-second cap.
      const timed = source.duration > 0 && track.duration > 0;
      const delta = timed ? Math.abs(source.duration - track.duration) : 0;
      const tolerance = Math.max(1000, Math.min(5000, source.duration * 0.03));
      const confident = Boolean(exact && (!timed || delta <= tolerance));
      let score = 60 * similarity(wanted.title, actual.title) + 35 * similarity(wanted.artist, actual.artist);
      if (actual.uploader === wanted.artist) score += 1;
      if (timed) score += delta <= tolerance ? 5 - 3 * delta / tolerance : -Math.min(30, delta / 1000);
      ranked.push({ track, confident, score });
    }
    ranked.sort((a, b) => Number(b.confident) - Number(a.confident) || b.score - a.score);
    const options = [];
    const seen = new Set();
    for (const { track } of ranked) {
      if (seen.has(track.urn)) continue;
      seen.add(track.urn);
      options.push(track);
      if (options.length === 5) break;
    }
    return { options, selected: ranked[0]?.confident ? options[0].urn : '' };
  }

  return { rank };
})();
