// Share the *post-fader* output of both teams, never the players'
// elements. One context has exactly one speaker route. Chromium uses its
// ordinary destination. WebKit can deliver media elements to the current
// device even when a running Web Audio destination is inaudible.
const outputs = new WeakMap();

function useMediaRoute(ctx) {
  const agent = globalThis.navigator?.userAgent || '';
  return !!(
    ctx.createMediaStreamDestination &&
    globalThis.document?.createElement &&
    /AppleWebKit/.test(agent) &&
    !/(?:Chrome|Chromium|Edg|OPR)\//.test(agent)
  );
}

export class ProgramOutput {
  constructor(ctx) {
    this.ctx = ctx;
    this.active = new Set();
    this.input = ctx.createGain();
    this.input.gain.value = 1;
    this.route = 'direct';
    this.fallbacks = 0;
    this.input.connect(ctx.destination);
  }

  // A silent graph is not a mute on WebKit's MediaStream renderer. Gate
  // the element itself when native player audio owns the speakers.
  // Use source identity so a late end event cannot mute its successor.
  setActive(source, audible) {
    if (this.closed) return;
    if (audible) {
      this.active.add(source);
      this.syncMute();
    } else if (this.active.delete(source) && !this.active.size) {
      // Coach handoffs finish in the same turn. Keep
      // the unlocked playout clock running across a gapless swap.
      queueMicrotask(() => this.syncMute());
    }
  }

  syncMute() {
    const sink = this.sink;
    if (this.closed || !sink || this.route !== 'media') return;
    const muted = !this.active.size;
    if (sink.element.muted === muted) return;
    sink.stamp = performance.now();
    sink.clock = sink.element.currentTime;
    sink.element.muted = muted;
  }

  openMedia(element, recovery = false) {
    if (this.closed || this.sink) return;
    this.retryAt = 0;
    try {
      const destination = this.ctx.createMediaStreamDestination();
      const sink = (this.sink = { element, destination, stamp: 0, clock: 0, recovery });
      const fail = () => this.direct(sink);
      element.onerror = fail;
      element.muted = true;
      element.srcObject = destination.stream;
      element.playsInline = true;
      // The input is still on the direct route. Do not create a second
      // audible copy while autoplay or permission is pending.
      sink.timer = setTimeout(fail, 1500);
      Promise.resolve(element.play())
        .then(() => {
          if (this.closed || this.sink !== sink) return;
          if (element.paused || element.ended || element.error) return fail();
          const track = destination.stream.getAudioTracks()[0];
          if (!track || track.readyState === 'ended') return fail();
          this.input.disconnect(this.ctx.destination);
          this.route = 'media';
          this.input.connect(destination);
          clearTimeout(sink.timer);
          sink.started = sink.stamp = performance.now();
          sink.clock = element.currentTime;
          element.onpause = element.onended = fail;
          track.onended = fail;
          this.syncMute();
        })
        .catch(fail);
    } catch {
      if (this.sink) this.direct(this.sink);
    }
  }

  direct(sink) {
    if (!sink || this.sink !== sink) return;
    const { element, destination, timer } = sink;
    this.sink = null;
    clearTimeout(timer);
    element.onpause = element.onended = element.onerror = null;
    element.muted = true;
    if (this.route === 'media') {
      try {
        this.input.disconnect(destination);
      } catch {
        /* The device ended. */
      }
      this.route = 'direct';
      if (!this.closed) this.input.connect(this.ctx.destination);
      // Recover once after a working media route disappears. Do not loop
      // on a refusal or an unstable device. A later gesture can retry.
      const now = performance.now();
      if (!this.closed && (!sink.recovery || now - sink.started >= 30000)) this.retryAt = now + 350;
    }
    try {
      element.pause();
      element.srcObject = null;
    } catch {
      /* A detached WebKit page may have released the stream. */
    }
    for (const track of destination.stream.getTracks()) {
      track.onended = null;
      track.stop();
    }
    if (!this.closed) this.fallbacks++;
  }

  check(now = performance.now()) {
    if (this.closed || now < (this.probeAt || 0)) return;
    this.probeAt = now + 90;
    if (
      this.retryAt &&
      now >= this.retryAt &&
      this.ctx.state === 'running' &&
      !globalThis.document?.hidden &&
      useMediaRoute(this.ctx)
    ) {
      this.openMedia(document.createElement('audio'), true);
    }
    const sink = this.sink;
    if (this.route === 'media' && sink) {
      // WebKit can restore the element independently after device changes.
      this.syncMute();
      const el = sink.element;
      if (!this.active.size || el.currentTime !== sink.clock || this.ctx.state !== 'running') {
        sink.stamp = now;
        sink.clock = el.currentTime;
      }
      if (el.paused || el.ended || el.error || now - sink.stamp > 1600) this.direct(sink);
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.active.clear();
    this.direct(this.sink);
    this.input.disconnect();
  }
}

export function unlockOutput(ctx, gesture = false) {
  if (!ctx) return;
  try {
    let output = outputs.get(ctx);
    if (!output) {
      output = new ProgramOutput(ctx);
      outputs.set(ctx, output);
    } else if (!gesture || output.sink) return;
    if (useMediaRoute(ctx)) output.openMedia(document.createElement('audio'));
  } catch {
    /* The normal context destination remains available. */
  }
}
export function destination(ctx) {
  return outputs.get(ctx)?.input || ctx.destination;
}
// Commit a pending release before an independent HTML player opens.
export function syncOutputMute(ctx) {
  outputs.get(ctx)?.syncMute();
}
export function setOutputActive(ctx, source, audible) {
  outputs.get(ctx)?.setActive(source, audible);
}
// The live clock uses relay PTS against wall time. On WebKit the media
// element has a playout queue *after* AudioContext's reported device lag.
// Loopback against four independent passages of team speech put the
// residual near 80–100 ms. Do not apply it to direct output or to the native player.
// Use one estimate for both scheduling and audible position.
export function liveLatency(ctx) {
  const device = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
  return device + (outputs.get(ctx)?.route === 'media' ? 0.08 : 0);
}
export function checkOutput(ctx) {
  outputs.get(ctx)?.check();
}
export function closeOutput(ctx) {
  const output = outputs.get(ctx);
  outputs.delete(ctx);
  output?.close();
}
