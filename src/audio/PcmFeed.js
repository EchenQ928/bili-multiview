export const RATE = 48000;

export function readFrame(data) {
  if (
    !(data instanceof ArrayBuffer) ||
    data.byteLength < 24 ||
    data.byteLength > 512020 ||
    data.byteLength % 4
  )
    return null;
  const header = new DataView(data);
  const relay = header.getUint32(0, true);
  const pts = header.getFloat64(4, true);
  const origin = header.getFloat64(12, true);
  if (!Number.isFinite(origin + pts)) return null;
  const samples = new Int16Array(data, 20);
  return { relay, origin, pts, samples, duration: samples.length / 2 / RATE };
}

// A clock correction creates another short Web Audio schedule. Reuse
// immutable PCM on the same relay instead of reconnecting its decoder.
// A slow or ended feed always has to warm up over a new connection.
export class PcmFeed {
  listeners = new Set();
  history = [];
  bytes = 0;
  ended = false;
  constructor(id, delay, qn) {
    const url = new URL('/ws/audio', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('roomId', id);
    url.searchParams.set('warm', Math.min(24, Math.ceil(delay / 1000) + 3));
    url.searchParams.set('qn', qn);

    const ws = (this.ws = new WebSocket(url));
    ws.binaryType = 'arraybuffer';
    ws.onmessage = msg => this.accept(msg.data);
    ws.onclose = () => {
      this.ended = true;
      for (const track of this.listeners) track.ended = true;
    };
    ws.onerror = () => ws.close();
  }
  accept(data) {
    const frame = readFrame(data);
    if (!frame || this.ended) return;
    const last = this.history.at(-1);
    if (last && (last.relay !== frame.relay || frame.pts < last.pts || frame.pts - last.pts > 400)) {
      this.history.length = 0;
      this.bytes = 0;
    }
    this.history.push(frame);
    this.bytes += frame.samples.byteLength;
    while (
      this.bytes > 4800000 ||
      this.history.length > 260 ||
      frame.pts - this.history[0].pts > 24000
    ) {
      this.bytes -= this.history.shift().samples.byteLength;
    }
    this.received = Date.now();
    for (const track of this.listeners) track.accept(frame, this.received);
  }
  covers(when, now) {
    const last = this.history.at(-1);
    if (!last || this.ended || now - this.received > 1500) return false;
    const target = when - last.origin;
    return this.history[0].pts <= target && last.pts >= target + 350;
  }
  join(track, when) {
    this.listeners.add(track);
    const last = this.history.at(-1);
    if (!last) return;
    // Use the latest relay epoch even if it settled during the warmup.
    const from = when - last.origin - 250;
    for (const frame of this.history) {
      if (frame.pts >= from) track.accept(frame, this.received);
    }
  }
  leave(track) {
    this.listeners.delete(track);
    if (this.listeners.size) return;
    this.ended = true;
    this.history.length = 0;
    this.bytes = 0;
    this.ws.close();
  }
}
