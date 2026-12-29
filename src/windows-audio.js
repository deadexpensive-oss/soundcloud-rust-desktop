'use strict';

// The player owns the queue. Windows owns the audio stream and system volume session.
class WindowsAudio extends EventTarget {
  #id = 0;
  #serial = 0;
  #position = 0;
  // Slider position, converted to linear gain by the native player.
  #volume = 0;

  duration = NaN;
  paused = true;
  ended = false;
  seeking = false;
  error = null;

  #send(type, data) {
    window.ipc?.postMessage(JSON.stringify({ type, id: this.#id, ...data }));
  }

  get readyState() { return Number.isFinite(this.duration) ? this.paused ? 1 : 3 : 0; }
  get currentTime() { return this.#position; }
  set currentTime(position) {
    this.#position = position;
    this.seeking = true;
    this.#send('seek', { position });
    this.dispatchEvent(new Event('seeking'));
  }

  get volume() { return this.#volume; }
  set volume(volume) {
    this.#volume = volume;
    this.#send('volume', { volume });
  }

  #metadata(track) {
    const title = track.private ? 'soundwave' : track.title.slice(0, 512).toWellFormed();
    const artist = track.private ? '' : track.artist.slice(0, 512).toWellFormed();
    return { title, artist };
  }

  open(url, position, track) {
    this.#send('load', { url, position, volume: this.#volume, ...this.#metadata(track) });
  }

  prepareMix(url) {
    // Never reuse a cancelled player's id. Delayed decoder events can arrive
    // long after the provisional track has left the queue.
    const id = globalThis.__nextMediaId?.() ?? ++this.#serial;
    this.#send('mix_prepare', { next_id: id, url });
    return id;
  }

  startMix(id) { this.#send('mix_start', { next_id: id }); }
  cancelMix() { this.#send('mix_cancel'); }

  takePrepared(id, track) {
    this.#send('mix_take', { next_id: id, ...this.#metadata(track) });
    this.#resetState(id);
    this.paused = false;
  }

  commitMix(id, track, seconds, curve) {
    this.#send('mix_commit', { next_id: id, seconds, curve, ...this.#metadata(track) });
    this.#resetState(id);
    this.paused = false;
  }

  reset() {
    this.#send('clear');
    this.#resetState(globalThis.__nextMediaId?.() ?? ++this.#serial);
  }

  #resetState(id) {
    this.#id = id;
    this.#position = 0;
    this.duration = NaN;
    this.paused = true;
    this.ended = false;
    this.seeking = false;
    this.error = null;
  }

  play() {
    this.paused = false;
    this.ended = false;
    this.#send('play');
  }

  pause() {
    const changed = !this.paused;
    this.paused = true;
    this.#send('pause');
    if (changed) this.dispatchEvent(new Event('pause'));
  }

  controls(previous, next) { this.#send('controls', { previous, next }); }

  receive(message) {
    if (message.id !== this.#id) return;
    if (message.key) {
      this.dispatchEvent(new CustomEvent('mediakey', { detail: message.key }));
      return;
    }
    const event = message.event;
    if (event === 'mixplaying' || event === 'mixfailed') {
      this.dispatchEvent(new CustomEvent(event, {
        detail: { id: message.next_id, length: message.length },
      }));
      return;
    }
    if (event !== 'error' && (!this.seeking || event === 'seeked')) {
      this.#position = message.position ?? this.#position;
    }
    if (event === 'seeked') this.seeking = false;
    if (event === 'ended' || event === 'pause' || event === 'error') this.paused = true;
    if (event === 'ended') this.ended = true;
    if (event === 'error') this.error = true;
    if (message.duration > 0 && message.duration !== this.duration) {
      this.duration = message.duration;
      this.dispatchEvent(new Event('durationchange'));
    }
    this.dispatchEvent(new Event(event));
  }
}

window.soundwaveAudio = new WindowsAudio();
