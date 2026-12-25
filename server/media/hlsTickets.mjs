import { randomUUID } from 'node:crypto';
import { allowedSource } from './biliSource.mjs';

// Only playlists reported by the upstream and media referenced by them
// get a local URL. Never accept an arbitrary URL from the browser.
const allowed = url => url.protocol === 'https:' && url.href.length <= 6144 && allowedSource(url.href);
const playlist = url => /\.m3u8$/i.test(url.pathname);
const fragment = url => /\.(ts|m4s|mp4|aac)$/i.test(url.pathname);
const ttl = 120000;
export class HlsTickets {
  constructor({ capacity = 2048, now = Date.now } = {}) {
    this.capacity = capacity;
    this.now = now;
    this.entries = new Map();
    this.keys = new Map();
    this.generation = 0;
  }
  clear() {
    this.entries.clear();
    this.keys.clear();
    this.generation++;
  }
  drop(key) {
    const item = this.entries.get(key);
    if (!item) return;
    this.keys.delete(item.url);
    this.entries.delete(key);
  }
  issue(url, depth = 0) {
    const isList = playlist(url);
    if (!allowed(url) || !(isList || (depth > 0 && fragment(url))) || depth > 3)
      throw Error('不支持的直播地址');
    const key = this.keys.get(url.href) ?? randomUUID();
    const item = { url: url.href, isList, depth, until: this.now() + ttl, generation: this.generation };
    this.entries.delete(key);
    this.entries.set(key, item);
    this.keys.set(item.url, key);
    if (this.entries.size > this.capacity) this.drop(this.entries.keys().next().value);
    return '/api/hls/' + key;
  }
  roots(urls) {
    const result = [];
    for (const url of urls ?? []) {
      try {
        result.push(this.issue(new URL(url)));
      } catch {
        /* Skip an incompatible rendition. */
      }
      if (result.length >= 4) break;
    }
    return result;
  }
  get(key) {
    const item = this.entries.get(key);
    if (!item || this.now() >= item.until) {
      this.drop(key);
      return null;
    }
    this.entries.delete(key);
    item.until = this.now() + ttl;
    this.entries.set(key, item);
    return item;
  }
  rewrite(parent, text) {
    if (parent.generation !== this.generation || !parent.isList) throw Error('播放地址已失效');
    const lines = text.trim().split(/\r?\n/);
    if (lines[0] !== '#EXTM3U' || lines.length > 2048) throw Error('播放列表无效');
    const base = new URL(parent.url);
    const ticket = value => {
      const url = new URL(value, base);
      if (url.origin !== base.origin) throw Error('不支持跨站分段');
      return this.issue(url, parent.depth + 1);
    };
    return lines
      .map(raw => {
        const line = raw.trim();
        if (!line) return '';
        if (!line.startsWith('#')) return ticket(line);
        if (/^#EXT-X-(?:KEY|SESSION-KEY|SESSION-DATA|CONTENT-STEERING|DEFINE):/i.test(line))
          throw Error('不支持的直播格式');
        if (!line.startsWith('#EXT')) return '';
        const rewritten = line.replace(/\bURI="([^"]+)"/g, (_, uri) => 'URI="' + ticket(uri) + '"');
        if (/(?:https?:|\/\/|URI=(?!"\/api\/hls\/))/i.test(rewritten)) throw Error('播放列表含外部地址');
        return rewritten;
      })
      .join('\n');
  }
}
