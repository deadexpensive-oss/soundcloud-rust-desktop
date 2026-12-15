import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/playback.js', import.meta.url), 'utf8');
const song = id => ({
  url: 'https://soundcloud.com/artist/song-' + id,
  urn: 'soundcloud:tracks:' + id, playable: true, access: 'playable',
});

function player(respond) {
  const calls = [];
  const opened = [];
  const status = {};
  const audio = {
    volume: 0, currentTime: 0, readyState: 0, paused: true,
    reset() { this.paused = true; },
    open(url, position, track) { opened.push({ url, position, urn: track.urn }); },
    play() { this.paused = false; },
    pause() { this.paused = true; },
  };
  // Exercise the real request, retry and queue logic without a WebView, clock or user session.
  const api = async path => {
    const params = new URL(path, 'https://player.invalid/').searchParams;
    calls.push([params.get('urn'), Number(params.get('attempt'))]);
    return respond(calls.length);
  };
  const harness = runInNewContext(source + `
    showPlayingTrack = updatePlayButton = playbackPosition = () => {};
    ({ playAt, playback });
  `, {
    window: { soundwaveAudio: audio }, document: { addEventListener() {} },
    $: id => id === '#playback-status' ? status : {},
    URLSearchParams, AbortController, performance, api,
    clearTimeout() {}, setTimeout: () => 1,
    wave: null, canRefillWave: () => false, clearDiscordActivity() {},
    isFullTrack: track => track.playable && track.access === 'playable',
    normalizeTrack: track => track, uniqueTracks: tracks => tracks,
  });
  harness.playback.queue = [song(1), song(2), song(3)];
  return { ...harness, calls, opened, status, audio };
}

test('unexpected list for a track retries the same URN without replacing the artist queue', async () => {
  const p = player(n => n === 1 ? { tracks: [song(77)] } : { url: 'signed-stream' });
  const original = p.playback.queue.slice();
  await p.playAt(1);
  assert.deepEqual(p.calls, [[song(2).urn, 0], [song(2).urn, 1]]);
  assert.deepEqual(p.opened, [{ url: 'signed-stream', position: 0, urn: song(2).urn }]);
  assert.deepEqual(p.playback.queue, original);
  assert.equal(p.playback.index, 1);
  assert.equal(p.audio.paused, false);
});

test('repeated empty results leave the same track selected and do not report an empty playlist', async () => {
  const p = player(() => ({ tracks: [] }));
  await p.playAt(1);
  assert.deepEqual(p.calls, [0, 1, 2].map(n => [song(2).urn, n]));
  assert.equal(p.playback.index, 1);
  assert.equal(p.opened.length, 0);
  assert.doesNotMatch(p.status.textContent, /плейлист/i);
  assert.match(p.status.textContent, /потока трека/);
});

test('an unresolved playlist link can still expand without losing the following tracks', async () => {
  const p = player(n => n === 1 ? { tracks: [song(8), song(9)] } : { url: 'signed-stream' });
  p.playback.queue[1] = { ...song(1), url: 'https://soundcloud.com/artist/sets/ep', urn: null };
  await p.playAt(1);
  assert.deepEqual(p.playback.queue.map(t => t.urn), [1, 8, 9, 3].map(id => song(id).urn));
  assert.deepEqual(p.calls, [[null, 0], [song(8).urn, 0]]);
  assert.equal(p.audio.paused, false);
});
