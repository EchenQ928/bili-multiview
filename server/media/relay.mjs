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
    this.lastByte = Date.now();
  }

  subscribe(sink, { warmSec = 0, audioOnly = false } = {}) {
    clearTimeout(this.idle);
    const listener = { sink, audioOnly, warmSec, started: false };
    this.listeners.add(listener);
    this.prime(listener);
    if (!this.started) {
      this.started = true;
      this.run().catch(() => this.close());
    }
    return () => {
      if (!this.listeners.delete(listener)) return;
      if (!this.listeners.size && !this.abort.signal.aborted) {
        this.idle = setTimeout(() => this.close(), 3500);
        this.idle.unref();
      }
    };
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
    listener.sink.start?.(this);
    // Keep initial WebSocket messages reasonably small even at original quality.
    let parts = [],
      size = 0;
    for (const part of batch.parts) {
      parts.push(part);
      size += part.length;
      if (size >= 256 * 1024) {
        listener.sink.write(parts.length === 1 ? parts[0] : Buffer.concat(parts, size));
        parts = [];
        size = 0;
      }
    }
    if (size) listener.sink.write(parts.length === 1 ? parts[0] : Buffer.concat(parts, size));
  }

  ingest(chunk) {
    const now = (this.lastByte = Date.now());
    const tags = [];
    this.parser.push(chunk, tag => {
      this.buffer.add(tag, now);
      tags.push(tag);
    });
    if (!tags.length) return;
    let full, sound;
    for (const listener of this.listeners) {
      if (!listener.started) {
        this.prime(listener);
        continue;
      }
      const bytes = listener.audioOnly ? (sound ??= byteBatch(tags, true)) : (full ??= byteBatch(tags));
      if (bytes.length) listener.sink.write(bytes);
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
      this.lastByte = Date.now();
      const watchdog = setInterval(() => {
        if (Date.now() - this.lastByte > 7500) attempt.abort();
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
      this.pool.nextCdn.set(this.key, index + 1);
      if (this.pool.nextCdn.size > 128) this.pool.nextCdn.delete(this.pool.nextCdn.keys().next().value);
      if (this.buffer.groups.length) break;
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
    for (const { sink } of this.listeners) {
      try {
        sink.end();
      } catch {
        /* Other subscribers must still be closed. */
      }
    }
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
      idleMs: Date.now() - r.lastByte,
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
