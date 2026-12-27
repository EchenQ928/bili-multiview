// One native mute gate across the entire main window. Never route video MSE
// through a MediaElementSource: WebKit may bypass it on a reconnect.
export class AudioEngine {
  videos = new Map();
  unlocked = false;
  mix = {};
  master = 1;
  silent = false;
  blocked = new Set();
  requests = new WeakMap();
  onBlocked = null;

  unlock() {
    this.unlocked = true;
    this.applyMix(this.mix, this.master, this.silent);
  }

  attach(id, element) {
    const key = +id;
    if (this.videos.has(key)) this.detach(key);
    this.videos.set(key, element);
    element.muted = true;
    element.volume = 0;
    this.enforceSingle(key);
    return () => this.detach(key, element);
  }

  detach(id, expected) {
    const element = this.videos.get(+id);
    if (!element || (expected && element !== expected)) return;
    element.muted = true;
    element.volume = 0;
    this.videos.delete(+id);
    this.setBlocked(+id, false);
  }

  setBlocked(id, value) {
    if (value === this.blocked.has(id)) return;
    if (value) this.blocked.add(id);
    else this.blocked.delete(id);
    this.onBlocked?.(this.blocked.size > 0, value ? id : null);
  }

  gain(id) {
    if (this.silent || !this.unlocked) return 0;
    return Math.max(0, Math.min(1, (this.mix[id]?.gain || 0) * this.master));
  }

  enforceSingle(id) {
    const el = this.videos.get(+id);
    if (!el) return;
    const gain = this.gain(id);
    if (gain <= 0.001 || el.dataset?.holding === 'true') {
      if (!el.muted) el.muted = true;
      if (el.volume !== 0) el.volume = 0;
      this.setBlocked(+id, false);
      return;
    }
    if (this.blocked.has(+id)) return;
    // A muted picture can be catching up to the coach clock. Release the
    // extra rate before the very first audible sample of native sound.
    if (el.muted && (el.playbackRate < 0.965 || el.playbackRate > 1.035)) el.playbackRate = 1;
    if (el.volume !== gain) el.volume = gain;
    if (el.muted && !this.blocked.has(+id)) el.muted = false;
    if (el.paused && el.readyState >= 2 && el.dataset?.holding !== 'true' && !this.blocked.has(+id)) {
      this.requestPlay(id, el);
    }
  }

  requestPlay(id, el) {
    if (this.requests.has(el)) return this.requests.get(el);
    let playback;
    try {
      playback = el.play();
    } catch (error) {
      playback = Promise.reject(error);
    }
    const job = Promise.resolve(playback)
      .then(() => {
        if (this.videos.get(+id) === el && !el.muted) this.setBlocked(+id, false);
      })
      .catch(error => {
        if (error?.name !== 'NotAllowedError' || this.videos.get(+id) !== el) return;
        if (!this.gain(id) || el.muted) return;
        this.setBlocked(+id, true);
        el.muted = true;
        el.volume = 0;
        try {
          el.play()?.catch(() => {});
        } catch {
          /* A later click retries. */
        }
      })
      .finally(() => this.requests.delete(el));
    this.requests.set(el, job);
    return job;
  }

  retry() {
    this.unlocked = true;
    this.blocked.clear();
    this.onBlocked?.(false);
    for (const [id, el] of this.videos) {
      this.enforceSingle(id);
      if (el.dataset?.holding !== 'true' && this.gain(id) && !el.paused) this.requestPlay(id, el);
    }
  }

  applyMix(mix = {}, master = 1, silent = false) {
    this.mix = mix;
    this.master = master;
    this.silent = silent;
    // Close outgoing sources before opening incoming ones, regardless of DOM order.
    for (const id of this.videos.keys()) if (!this.gain(id)) this.enforceSingle(id);
    for (const id of this.videos.keys()) if (this.gain(id)) this.enforceSingle(id);
  }
}

export const audioEngine = new AudioEngine();
