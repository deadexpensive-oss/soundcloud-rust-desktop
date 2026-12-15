'use strict';

// The web interface owns the queue. Windows owns the audio stream and system volume session.
class WindowsAudio extends EventTarget {
  #id = 0;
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

  open(url, position, track) {
    const title = track.private ? 'soundwave' : track.title.slice(0, 512).toWellFormed();
    const artist = track.private ? '' : track.artist.slice(0, 512).toWellFormed();
    this.#send('load', { url, position, volume: this.#volume, title, artist });
  }

  reset() {
    this.#send('clear');
    ++this.#id;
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
