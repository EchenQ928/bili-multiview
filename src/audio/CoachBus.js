import {
  checkOutput,
  closeOutput,
  destination,
  liveLatency,
  setOutputActive,
  unlockOutput,
} from './ProgramOutput.js';
// Coach audio is decoded from the live source in PyAV. Web Audio schedules
// those existing samples on a user-unlocked clock, independent of video tiles.
import { Leveler } from './Leveler.js';

import { PcmFeed, RATE, readFrame } from './PcmFeed.js';
export { readFrame };
const START = 0.07;
const AHEAD = 0.55;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

function samplePosition(slots, roomId, time) {
  const slot = slots.findLast(b => b.start <= time && time < b.end);
  return slot
    ? {
        roomId,
        relayId: slot.relayId,
        mediaMs: Math.round(slot.pts + (time - slot.start) * slot.rate * 1000),
      }
    : null;
}

export class CoachTrack {
  constructor(ctx, id, delay, qn = 80) {
    this.ctx = ctx;
    this.id = id;
    this.delay = delay;
    this.qn = qn;
    this.output = ctx.createGain();
    this.output.gain.value = 0;
    this.output.connect(destination(ctx));
    this.queue = [];
    this.queuedBytes = 0;
    this.next = 0;
    this.level = 0;
    this.leveler = new Leveler();
    this.sources = new Set();
    this.slots = [];
    this.gaps = 0;
    this.expired = false;
    this.started = Date.now();
  }

  start(previous, now = Date.now()) {
    const when = now - this.delay;
    const previousFeed =
      previous?.id === this.id && previous.qn === this.qn && !previous.ended ? previous.feed : null;
    this.feed = previousFeed?.covers(when, now)
      ? previousFeed
      : new PcmFeed(this.id, this.delay, this.qn);
    this.ws = this.feed.ws;
    this.feed.join(this, when);
  }

  enqueue(data) {
    this.accept(readFrame(data), Date.now());
  }

  accept(frame, received) {
    if (!frame || this.expired) return;
    if (this.relay != null && this.relay !== frame.relay) {
      this.queue.length = 0;
      this.queuedBytes = 0;
      this.leveler = new Leveler();
    }
    this.relay = frame.relay;
    this.origin = frame.origin;
    this.edgeMs = frame.pts + frame.duration * 1000;
    this.lastReceived = received;
    this.queue.push(frame);
    this.queuedBytes += frame.samples.byteLength;
    // Retain more than the longest 24 s warmup even with large batches.
    while (this.queue.length > 420 || this.queuedBytes > 6000000) this.dequeue();
  }

  dequeue() {
    this.queuedBytes -= this.queue.shift().samples.byteLength;
  }

  advancedSince(mark) {
    return this.relay != null && (this.relay !== mark.relay || this.edgeMs > mark.edgeMs + 3);
  }

  // Schedule only a short horizon. Small clock drift is corrected through
  // a bounded rate change. Every decoded sample has just one output slot.
  pump(now, normalize = true) {
    const ctx = this.ctx;
    if (ctx.state !== 'running' || this.expired) return false;
    const current = ctx.currentTime;
    const latency = liveLatency(ctx);
    if (this.next && this.next < current - 0.03) {
      this.gaps++;
      this.next = 0;
    }
    const ahead = globalThis.document?.hidden ? 1.8 : AHEAD;
    while (this.queue.length && this.next < current + ahead) {
      const frame = this.queue[0];
      const target = current + (frame.pts + this.origin + this.delay - now) / 1000 - latency;
      const last = this.next || current + START;
      const diff = target - last;
      if (diff > (this.next ? 0.65 : 0.04)) break;
      this.dequeue();
      if (diff < -0.7 || (!this.next && -diff >= frame.duration)) continue;
      const source = ctx.createBufferSource();
      const buffer = ctx.createBuffer(2, frame.samples.length / 2, RATE);
      const left = buffer.getChannelData(0),
        right = buffer.getChannelData(1);
      const peak = this.leveler.copy(frame, this.queue, left, right, normalize);
      this.level = Math.max(peak, this.level * 0.73);
      source.buffer = buffer;
      source.connect(this.output);
      source.onended = () => {
        this.sources.delete(source);
        source.disconnect();
      };
      const start = this.next || Math.max(last, target);
      const offset = this.next ? 0 : Math.max(0, start - target);
      const rate = this.next ? clamp(1 - diff * 0.14, 0.986, 1.014) : 1;
      source.playbackRate.value = rate;
      source.start(start, offset);
      this.sources.add(source);
      this.errorMs = Math.round((start - target - offset) * 1000);
      this.next = start + (frame.duration - offset) / rate;
      // Retain just the timing of submitted blocks for devices with
      // non-negligible output latency.
      this.slots.push({
        start,
        end: this.next,
        rate,
        relayId: frame.relay,
        pts: frame.pts + offset * 1000,
      });
      if (this.slots.length > 42) this.slots.shift();
    }
    return this.next >= current + 0.06;
  }

  // The render clock precedes audible output. Handoffs must cover the
  // render clock now, compare to the estimated audible block.
  position(audible = true) {
    const ctx = this.ctx;
    if (this.expired || ctx.state !== 'running') return null;
    const latency = audible ? liveLatency(ctx) : 0;
    return samplePosition(this.slots, this.id, ctx.currentTime - latency);
  }

  gain(value, at = this.ctx.currentTime) {
    const volume = this.output.gain;
    volume.cancelScheduledValues(at);
    const gain = this.expired ? 0 : clamp(value, 0, 1);
    volume.setValueAtTime(gain, at);
    setOutputActive(this.ctx, this.output, gain > 0);
  }

  close() {
    this.expired = true;
    this.feed?.leave(this);
    this.feed = null;
    this.gain(0);
    for (const source of this.sources) {
      try {
        source.stop();
      } catch {
        /* Already drained. */
      }
    }
    this.sources.clear();
    this.slots.length = 0;
    this.output.disconnect();
    this.queue.length = 0;
    this.queuedBytes = 0;
  }
}

export class CoachBus {
  normalize = true;
  volume = 1;
  wanted = null;
  qn = 80;
  pending = null;
  active = null;
  retryAt = 0;
  lastStamp = 0;
  gapCount = 0;
  since = 0;
  draining = [];
  blocked = false;
  onChange = null;

  get audibleId() {
    const active = this.active;
    return active && !active.starved && this.ctx?.state === 'running' ? active.id : null;
  }

  position() {
    const ctx = this.ctx;
    if (!this.active || ctx?.state !== 'running') return null;
    const when = ctx.currentTime - liveLatency(ctx);
    if (when >= this.since) return samplePosition(this.active.slots, this.active.id, when);
    const old = this.draining.findLast(route => route.from <= when && when < route.to);
    return old ? samplePosition(old.slots, old.roomId, when) : null;
  }

  retire(handoff = false) {
    if (!handoff) this.draining.length = 0;
    if (!this.active) return;
    if (handoff) {
      // Audio already submitted to an output device can outlast a gain
      // change. Keep only sample timestamps, never the old PCM or nodes.
      this.draining.push({
        from: this.since,
        to: this.ctx.currentTime,
        roomId: this.active.id,
        slots: this.active.slots.slice(),
      });
      if (this.draining.length > 5) this.draining.shift();
    }
    this.gapCount += this.active.gaps;
    this.active.close();
    this.active = null;
  }

  // Must be called synchronously by a pointer/keyboard handler.
  unlock() {
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) return;
    try {
      this.ctx ??= new Audio({ latencyHint: 'interactive' });
      if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    } catch {
      /* Host denied output. The UI offers a manual retry. */
    }
  }

  select(id, qn = 80, role = 'coach') {
    if (this.wanted === id && this.qn === qn && this.role === role) return;
    // An old coach is useful during a coach change. A formerly selected
    // player must never be mistaken for the new commentary track.
    if (!id || (this.role && role !== this.role) || (role === 'player' && this.active?.id !== id))
      this.retire();
    this.settleUntil = 0;
    this.offSince = 0;
    this.role = role;
    this.wanted = id;
    this.qn = qn;
    this.pending?.close();
    this.pending = null;
    this.retryAt = 0;
    this.report(true);
  }

  setVolume(value) {
    const volume = clamp(value, 0, 1);
    if (volume === this.volume) return;
    this.volume = volume;
    this.active?.gain(this.audibleId ? volume : 0);
  }

  pump(delay, now = Date.now()) {
    if (!this.wanted || !this.ctx) return;
    if (this.ctx.state !== 'running') {
      if (!this.blocked) {
        this.blocked = true;
        // The context clock freezes on OS interruptions. Discard scheduled
        // audio so none of those stale samples play on resume.
        this.retire();
        this.pending?.close();
        this.pending = null;
        this.report(true);
      }
      return;
    }
    if (this.blocked) {
      this.blocked = false;
      this.retryAt = 0;
      this.report(true);
    }
    if (
      (this.active?.id !== this.wanted ||
        this.active.qn !== this.qn ||
        this.active.ended ||
        now - this.active.lastReceived > 3200) &&
      !this.pending &&
      now >= this.retryAt
    ) {
      this.pending = new CoachTrack(this.ctx, this.wanted, delay, this.qn);
      const previous = this.active;
      if (
        previous?.id === this.wanted &&
        previous.qn === this.qn &&
        !previous.ended &&
        !previous.starved &&
        Number.isFinite(previous.edgeMs)
      ) {
        // A decoder restart replays its warm buffer. A fresh arrival time
        // alone must not replace a healthy queue with the same stalled tail.
        this.pending.probe = { relay: previous.relay, edgeMs: previous.edgeMs };
      }
      this.pending.start();
    }
    const active = this.active;
    if (active?.id === this.wanted) {
      // A large clock correction gets a new pre-buffered
      // track. Small changes slew in place without interrupting speech.
      // On first join, the shared-speech estimate can arrive after the
      // first half-second has already been scheduled. Allow one early
      // correction when the measured error persists. Leave the current
      // channel open until its replacement is actually rendering.
      const initialError = delay - active.delay - (active.errorMs || 0);
      if (now < this.settleUntil && Math.abs(initialError) > 115) this.offSince ||= now;
      else this.offSince = 0;
      const settling = this.offSince && now - this.offSince >= 440;
      if ((Math.abs(delay - active.delay) > 240 || settling) && !this.pending && now >= this.retryAt) {
        this.settleUntil = -1;
        this.pending = new CoachTrack(this.ctx, this.wanted, delay, this.qn);
        this.pending.start(active, now);
      } else if (!this.pending) {
        active.delay += clamp(delay - active.delay, -1.5, 1.5);
      }
    }
    const running = active?.pump(now, this.normalize);
    if (active) {
      // A discontinuity may leave several seconds of *future* PCM queued.
      // While the current slot is empty, release the native player's mute.
      if (!running && !active.next && !active.starved) {
        active.starved = true;
        active.gain(0);
        this.report(true);
      } else if (
        active.starved &&
        running &&
        active.next - this.ctx.currentTime > 0.2 &&
        active.position(false)
      ) {
        active.starved = false;
        this.report(true);
        active.gain(this.volume);
      }
    }
    let next = this.pending;
    if (next?.probe) {
      if (active && !active.ended && !active.starved && active.advancedSince(next.probe)) {
        next.close();
        next = this.pending = null;
      } else if (next.advancedSince(next.probe)) {
        next.probe = null;
      } else {
        if (next.ended || now - next.started > 12500) {
          next.close();
          this.pending = null;
          this.retryAt = now + 3200;
        }
        next = null;
      }
    }
    if (next) {
      // Once the first buffer is queued its clock is immutable. Retiming
      // only later buffers splits a sentence across two timelines. Re-cue
      // a still-muted track from its own history, without a new decoder.
      if (!next.next) next.delay = delay;
      else if (
        !next.recued &&
        Math.abs(next.delay - delay) > 115 &&
        !next.ended &&
        next.feed?.covers(now - delay, now)
      ) {
        const early = next;
        next = this.pending = new CoachTrack(this.ctx, this.wanted, delay, this.qn);
        next.recued = true;
        next.start(early, now);
        early.close();
      }
      if (
        next.pump(now, this.normalize) &&
        next.next - this.ctx.currentTime > 0.26 &&
        next.position(false)
      ) {
        this.retire(true);
        this.since = this.ctx.currentTime;
        if (!this.settleUntil) this.settleUntil = now + 5200;
        this.active = next;
        this.pending = null;
        this.report(true);
        next.gain(this.volume);
        return;
      }
      if ((next.ended && !next.queue.length) || now - (next.lastReceived || next.started) > 12500) {
        next.close();
        this.pending = null;
        this.retryAt = now + 3200;
      }
    }
    if (
      active?.starved &&
      ((!active.queue.length && active.ended) || now - active.lastReceived > 12500)
    ) {
      this.retire();
      this.report(true);
    }
    this.report();
  }

  report(force = false) {
    const now = Date.now();
    if (!force && now - this.lastStamp < 350) return;
    this.lastStamp = now;
    const active = this.active;
    const blocked = this.wanted && this.ctx?.state !== 'running';
    this.onChange?.({
      id: this.audibleId,
      state: !this.wanted
        ? 'off'
        : blocked
          ? 'blocked'
          : this.retryAt > now
            ? 'retry'
            : this.audibleId === this.wanted
              ? 'playing'
              : 'loading',
      level: active?.level || 0,
      boostDb: active?.leveler.db || 0,
      marginMs: active ? Math.max(0, Math.round((active.next - this.ctx.currentTime) * 1000)) : null,
      gaps: this.gapCount + (active?.gaps || 0),
      errorMs: active?.errorMs || 0,
    });
  }

  stop() {
    this.select(null);
    this.gapCount = 0;
    this.draining.length = 0;
    this.blocked = false;
    this.onChange = null;
  }
}

// The two continuously scheduled tracks share one user-unlocked clock.
// Only the selected team reaches the output. The other stays at zero gain.
export class Commentary {
  constructor(primary = new CoachBus(), secondary = new CoachBus()) {
    this.channels = [primary, secondary];
    this.selected = primary;
    this.volume = 0;
    this.normalize = true;
    this.onChange = null;
    this.paired = false;
    for (const channel of this.channels) channel.setVolume(0);
  }
  get ctx() {
    return this.channels[0].ctx;
  }
  get audibleId() {
    return this.selected.audibleId;
  }
  position() {
    if (!this.ctx) return null;
    const audibleAt = this.ctx.currentTime - liveLatency(this.ctx);
    if (audibleAt < this.changedAt) return null;
    return this.selected.position();
  }
  mount(gesture = false) {
    this.unmount = null;
    unlockOutput(this.ctx, gesture);
  }
  unlock() {
    this.channels[0].unlock();
    this.channels[1].ctx = this.ctx;
    this.mount(true);
  }
  setVolume(v) {
    this.volume = v;
    this.selected.setVolume(v);
  }
  select(id, qn, role, pair = []) {
    // A single surviving coach can stay in sync while the other team's
    // POV is on air. Select the empty bus so the survivor stays inaudible.
    const paired =
      role === 'coach' &&
      ((pair.length === 2 && pair[0] !== pair[1] && pair.includes(id)) ||
        (pair.length === 1 && pair[0] > 0 && (id == null || id === pair[0])));
    const targets = paired ? [pair[0], pair[1] ?? null] : [id, null];
    const previous = this.selected;
    // Keep a warm feed on its original bus even if team order changes or
    // the user pins the second coach. Never reconnect just to rename slots.
    if (
      targets[0] &&
      (this.channels[1].wanted === targets[0] || (targets[1] && this.channels[0].wanted === targets[1]))
    )
      targets.reverse();
    const next = this.channels[targets[0] !== id && targets[1] === id ? 1 : 0];
    const change = previous !== next || this.paired !== paired;
    if (change) previous.setVolume(0);
    if (previous !== next) this.changedAt = this.ctx?.currentTime;
    const leavingPair = this.paired && !paired;
    this.paired = paired;
    this.selected = next;
    this.channels.forEach((bus, i) => {
      bus.onChange = null;
      if (bus !== next) bus.setVolume(0);
      // A track from a different team should never leak into a new pair.
      const wanted = bus.wanted;
      if ((paired || leavingPair) && wanted !== targets[i]) bus.select(null);
      bus.select(targets[i], qn, role);
      if (bus === next) {
        bus.onChange = state => this.onChange?.(state);
        if (change || wanted !== targets[i]) bus.report(true);
      }
    });
    next.setVolume(this.volume);
  }
  pump(delay, now = Date.now(), offsets = {}) {
    this.lastPump = now;
    checkOutput(this.ctx);
    for (const bus of this.channels) {
      if (!bus.wanted) continue;
      bus.normalize = this.normalize;
      bus.pump(bus === this.selected ? delay : (offsets[bus.wanted] ?? delay), now);
    }
  }
  // Snapshot delivery continues even when WebKit coalesces background
  // timers. Refill both tracks together, using the normal audio scheduler.
  refill(delay, offsets, now = Date.now()) {
    if (this.lastPump != null && now >= this.lastPump && now - this.lastPump < 180) return;
    this.pump(delay, now, offsets);
  }
  stop() {
    for (const bus of this.channels) {
      bus.onChange = null;
      bus.setVolume(0);
      bus.stop();
    }
    this.paired = false;
    this.selected = this.channels[0];
    this.changedAt = undefined;
    this.lastPump = undefined;
    // React can tear down and mount the watcher in the same turn.
    // Preserve the element that received the original activation.
    const token = (this.unmount = {});

    queueMicrotask(() => {
      if (this.unmount === token) closeOutput(this.ctx);
    });
    this.onChange = null;
    this.volume = 0;
  }
}

export const coachBus = new Commentary();
