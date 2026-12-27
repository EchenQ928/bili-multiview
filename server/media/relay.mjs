import { UA } from '../bilibili/auth.mjs';
import { getStreamInfo } from '../bilibili/live.mjs';
import { FlvParser, GopBuffer } from './flv.mjs';
import { nativeWithFallback, playable } from './hlsFlv.mjs';

let serial = 0;
const mediaHeaders = {
  'User-Agent': UA,
  Referer: 'https://live.bilibili.com/',
  Origin: 'https://live.bilibili.com',
};
export const quality = n => ([80, 150, 250, 400, 10000, 20000, 30000].includes(+n) ? +n : 250);

export function validRoom(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d{1,15}$/.test(value)))
    throw Error('无效直播间号');
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw Error('无效直播间号');
  return id;
}

function finish(sink) {
  try {
    sink.end();
  } catch {
    /* The subscriber is already gone. */
  }
}

function byteBatch(tags, audioOnly = false) {
  const parts = [];
  let length = 0;
  for (const tag of tags) {
    if (audioOnly && tag.kind !== 8) continue;
    parts.push(tag.data);
    length += tag.data.length;
  }
  return parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
}

export function sourceOrder(info, first = 0) {
  const length = info.flvUrls.length;
  const native = info.nativeCount;
  if (native > 0 && native < length) {
    // Reserve the last attempt for an actual alternate transport even
    // when the provider returns many native mirrors.
    const start = first % native;
    const backup = native + (Math.floor(first / native) % (length - native));
    return native === 1 ? [start, backup] : [start, (start + 1) % native, backup];
  }
  return Array.from({ length: Math.min(length, 3) }, (_, n) => (first + n) % length);
}

// Rotate both lists independently. After the first HLS retry, using the
// absolute HLS index as the next native offset can pin a room to the
// very same two failed FLV hosts for every subsequent reconnect.
function nextSource(info, first, index) {
  const native = info.nativeCount;
  const length = info.flvUrls.length;
  if (!(native > 0 && native < length)) return (index + 1) % length;
  const backups = length - native;
  if (index < native) {
    return ((index + 1) % native) + (Math.floor(first / native) % backups) * native;
  }
  const nextBackup = (index - native + 1) % backups;
  return ((first + Math.min(native, 2)) % native) + nextBackup * native;
}

class Relay {
  constructor(pool, roomId, qn, key) {
    this.pool = pool;
    this.key = key;
    this.roomId = roomId;
    this.qn = qn;
    this.parser = new FlvParser();
    this.buffer = new GopBuffer({ id: ++serial });
    this.listeners = new Set();
    this.abort = new AbortController();
    this.started = false;
    this.connectedAt = Date.now();
  }

  get lastMediaAt() {
    const { videoAt, audioAt } = this.buffer;
    // The coach analyzer also receives picture for HUD calibration, but
    // only its audio must progress. An actual camera viewer takes priority.
    let voice = false;
    for (const listener of this.listeners) {
      if (!listener.audioClock) return videoAt ?? this.connectedAt;
      voice = true;
    }
    if (voice) return audioAt ?? this.connectedAt;
    return Math.max(videoAt ?? 0, audioAt ?? 0, this.connectedAt);
  }

  subscribe(sink, { warmSec = 0, audioOnly = false, audioClock = false } = {}) {
    if (this.abort.signal.aborted) {
      finish(sink);
      return () => {};
    }
    clearTimeout(this.idle);
    const listener = { sink, audioOnly, audioClock: audioOnly || audioClock, warmSec, started: false };
    this.listeners.add(listener);
    this.prime(listener);
    if (!this.started && this.listeners.size) {
      this.started = true;
      this.run().catch(() => this.close());
    }
    return () => this.detach(listener);
  }

  detach(listener, failed = false) {
    // Both error and close can fire for the same socket. Only the last
    // actual removal may arm the timer, or a new viewer can lose its relay.
    if (!this.listeners.delete(listener)) return;
    if (!this.listeners.size && !this.abort.signal.aborted) {
      this.idle = setTimeout(() => this.close(), 3500);
      this.idle.unref();
    }
    if (failed) finish(listener.sink);
  }

  write(listener, bytes) {
    try {
      if (listener.sink.write(bytes) !== false) return true;
    } catch {
      /* A downstream error must never rotate the shared upstream. */
    }
    this.detach(listener, true);
    return false;
  }

  prime(listener) {
    const { buffer } = this;
    const batch = buffer.read(
      buffer.edge - Math.min(24000, listener.warmSec * 1000),
      Infinity,
      listener.audioOnly,
    );
    if (!batch) return;
    listener.started = true;
    try {
      listener.sink.start?.(this);
    } catch {
      this.detach(listener, true);
      return;
    }
    // Keep initial WebSocket messages reasonably small even at original quality.
    let parts = [],
      size = 0;
    for (const part of batch.parts) {
      parts.push(part);
      size += part.length;
      if (size >= 256 * 1024) {
        if (!this.write(listener, parts.length === 1 ? parts[0] : Buffer.concat(parts, size))) return;
        parts = [];
        size = 0;
      }
    }
    if (size) this.write(listener, parts.length === 1 ? parts[0] : Buffer.concat(parts, size));
  }

  ingest(chunk) {
    const now = Date.now();
    const tags = [];
    let hasAudio = false;
    this.parser.push(chunk, tag => {
      this.buffer.add(tag, now);
      if (tag.kind === 8) hasAudio = true;
      tags.push(tag);
    });
    if (!tags.length) return;
    let full, sound;
    for (const listener of this.listeners) {
      if (listener.audioOnly && !hasAudio) continue;
      if (!listener.started) {
        this.prime(listener);
        continue;
      }
      const bytes = listener.audioOnly
        ? (sound ??= byteBatch(tags, true))
        : (full ??= byteBatch(tags, false));
      if (bytes.length) this.write(listener, bytes);
    }
  }

  async run() {
    const initial = await this.pool.info(this.roomId, this.qn);
    const info = nativeWithFallback(initial, this.pool.fetch, () =>
      this.pool.resolve(this.roomId, this.qn),
    );
    this.platform = info.platform || 'bilibili';
    const urls = info.flvUrls;
    const first = this.pool.nextCdn.get(this.key) || 0;
    if (this.abort.signal.aborted) return;
    for (const index of sourceOrder(info, first)) {
      const attempt = new AbortController();
      const signal = AbortSignal.any([this.abort.signal, attempt.signal]);
      this.connectedAt = Date.now();
      const watchdog = setInterval(() => {
        if (Date.now() - this.lastMediaAt > 7500) attempt.abort();
      }, 500);
      try {
        // Alternative sources own their CDN policy. Bilibili headers and
        // credentials must never be forwarded to another provider.
        const source = info.openFlv
          ? await info.openFlv(urls[index], signal)
          : await this.pool.fetch(urls[index], { headers: mediaHeaders, signal, redirect: 'error' });
        if (!source.ok || !source.body) throw Error('直播源不可用');
        for await (const chunk of source.body) {
          if (signal.aborted) break;
          this.ingest(chunk);
        }
      } catch {
        // Another CDN can be tried before the first GOP. After media delivery a
        // new timestamp base needs a fresh FLV header and a fresh player.
      } finally {
        clearInterval(watchdog);
        attempt.abort();
      }
      if (this.abort.signal.aborted) return;
      this.pool.nextCdn.set(this.key, nextSource(info, first, index));
      if (this.pool.nextCdn.size > 128) this.pool.nextCdn.delete(this.pool.nextCdn.keys().next().value);
      // An audio-only listener may already have received a clock before
      // the first keyframe. Never concatenate two timelines on its pipe.
      if (this.buffer.groups.length || [...this.listeners].some(s => s.started)) break;
      this.parser = new FlvParser();
      this.buffer = new GopBuffer({ id: ++serial });
    }
    this.pool.cache.delete(this.key);
    this.close();
  }

  close() {
    if (this.abort.signal.aborted) return;
    clearTimeout(this.idle);
    this.abort.abort();
    if (this.pool.relays.get(this.key) === this) this.pool.relays.delete(this.key);
    for (const { sink } of this.listeners) finish(sink);
    this.listeners.clear();
  }
}

export class RelayPool {
  constructor({ resolve = getStreamInfo, fetch = globalThis.fetch } = {}) {
    this.resolve = resolve;
    this.fetch = fetch;
    this.relays = new Map();
    this.cache = new Map();
    this.nextCdn = new Map();
  }

  info(id, qualityId) {
    const roomId = validRoom(id);
    const qn = quality(qualityId);
    const key = roomId + '/' + qn;
    const hit = this.cache.get(key);
    if (hit && hit.until > Date.now()) return hit.promise;
    const lookup = () => this.resolve(roomId, qn);
    const promise = Promise.resolve(lookup())
      .then(info => playable(info, this.fetch, lookup))
      .catch(error => {
        if (this.cache.get(key)?.promise === promise) this.cache.delete(key);
        throw error;
      });
    this.cache.set(key, { until: Date.now() + 18000, promise });
    if (this.cache.size > 128) this.cache.delete(this.cache.keys().next().value);
    return promise;
  }

  get(id, qualityId) {
    const room = validRoom(id);
    const qn = quality(qualityId);
    const key = room + '/' + qn;
    if (!this.relays.has(key)) {
      if (this.relays.size >= 32) throw Error('并发视角已达上限');
      this.relays.set(key, new Relay(this, room, qn, key));
    }
    return this.relays.get(key);
  }

  find(id, qn) {
    const exact = this.relays.get(Number(id) + '/' + quality(qn));
    if (qn) return exact;
    return (
      Array.from(this.relays.values()).find(r => r.roomId === Number(id) && r.listeners.size) || exact
    );
  }

  status() {
    return Array.from(this.relays.values(), r => ({
      roomId: r.roomId,
      qn: r.qn,
      platform: r.platform,
      relayId: r.buffer.id,
      originMs: r.buffer.originMs,
      subscribers: r.listeners.size,
      bytes: r.buffer.bytes,
      bufferedSec: +r.buffer.seconds.toFixed(1),
      idleMs: Date.now() - r.lastMediaAt,
    }));
  }

  shutdown() {
    for (const relay of this.relays.values()) relay.close();
  }

  invalidateRoomInfo(id) {
    const prefix = validRoom(id) + '/';
    for (const key of this.cache.keys()) if (key.startsWith(prefix)) this.cache.delete(key);
    for (const key of this.nextCdn.keys()) if (key.startsWith(prefix)) this.nextCdn.delete(key);
  }

  invalidateAuth() {
    this.cache.clear();
    this.nextCdn.clear();
    this.shutdown();
  }
}
