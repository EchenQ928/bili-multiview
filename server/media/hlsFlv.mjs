import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { python, workerPath } from './paths.mjs';
import { UA } from '../bilibili/auth.mjs';
import { allowedSource } from './biliSource.mjs';

const headers = {
  'User-Agent': UA,
  Referer: 'https://live.bilibili.com/',
  Origin: 'https://live.bilibili.com',
};
const safe = url => allowedSource(url) && new URL(url).protocol === 'https:';

// Only the public, unencrypted, single-rendition fragmented MP4 variant.
// Keep URLs in Node. The muxer gets a byte stream and no network address.
export function mediaList(text, base) {
  const lines = text.trim().split(/\r?\n/);
  if (lines.shift() !== '#EXTM3U' || !safe(base)) throw Error('无效播放列表');
  const resolve = path => {
    const url = new URL(path, base);
    if (!safe(url.href) || url.origin !== new URL(base).origin || !/\.(m4s|mp4)$/i.test(url.pathname))
      throw Error('不支持的媒体分段');
    return url.href;
  };
  let first,
    init,
    ended = false;
  const rows = [];
  for (const raw of lines) {
    const s = raw.trim();
    if (!s) continue;
    if (/^#EXT-X-(KEY|SESSION-KEY|BYTERANGE|STREAM-INF|DISCONTINUITY(?:$|:))/.test(s))
      throw Error('不支持的播放列表');
    if (s.startsWith('#EXT-X-MEDIA-SEQUENCE:')) first = Number(s.split(':')[1]);
    if (s.startsWith('#EXT-X-MAP:')) {
      const uri = s.match(/\bURI="([^"]+)"/)?.[1];
      if (!uri || init || s.includes('BYTERANGE')) throw Error('无效初始化片段');
      init = resolve(uri);
    }
    if (s === '#EXT-X-ENDLIST') ended = true;
    if (!s.startsWith('#')) rows.push(resolve(s));
  }
  if (!Number.isSafeInteger(first) || first < 0 || !init || !rows.length || rows.length > 48)
    throw Error('缺少直播分段');
  return { first, init, rows, ended };
}

async function request(url, fetcher, signal, limit) {
  signal.throwIfAborted();
  const response = await fetcher(url, {
    headers,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]),
  });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    if ([404, 408, 502, 503, 504].includes(response.status))
      throw Error('分段暂不可用', { cause: 'retry' });
    throw Error('分段不可用');
  }
  const parts = [];
  let length = 0;
  for await (const p of response.body) {
    length += p.length;
    if (length > limit) throw Error('媒体分段过大');
    parts.push(p);
  }
  if (!length) throw Error('空分段', { cause: 'retry' });
  return Buffer.concat(parts, length);
}

// A playlist may name a just-published part a moment before the edge
// cache can serve it. Retry that entire part before forwarding any bytes.
async function read(url, fetcher, signal, limit) {
  try {
    return await request(url, fetcher, signal, limit);
  } catch (error) {
    if (
      signal.aborted ||
      (error.cause !== 'retry' && error.name !== 'TypeError' && error.name !== 'TimeoutError')
    )
      throw error;
    await wait(145, undefined, { signal });
    return request(url, fetcher, signal, limit);
  }
}

const variants = info =>
  (info.hlsFmp4Urls ?? info.hlsUrls)?.filter(u => safe(u) && /\.m3u8$/i.test(new URL(u).pathname)) || [];
const expiry = url => {
  const value = new URL(url).searchParams.get('expires');
  return /^\d{10}$/.test(value) ? Number(value) * 1000 : Infinity;
};

// A new public play URL can contain a different path. Never splice
// renditions just because the room, codec or media sequence agrees.
// Require identical initialization bytes AND an identical overlap segment.
// This probe runs alongside the old playlist; it never feeds the muxer.
async function replacement(current, renew, fetcher, signal, init, number, tail) {
  const urls = await renew();
  signal.throwIfAborted();
  const candidates = urls.filter(u => Number.isFinite(expiry(u)) && expiry(u) > expiry(current) + 15000);
  const url = candidates.find(u => new URL(u).origin === new URL(current).origin) || candidates[0];
  if (!url) return;
  const raw = await read(url, fetcher, signal, 196608);
  const list = mediaList(raw.toString(), url);
  const overlap = list.rows[number - list.first];
  if (list.ended || !overlap) return;
  if (!(await read(list.init, fetcher, signal, 1048576)).equals(init)) return;
  if (!(await read(overlap, fetcher, signal, 16 * 1024 * 1024)).equals(tail)) return;
  return { url, init: list.init };
}

async function* fragments(url, fetcher, signal, renew) {
  let init,
    header,
    next,
    verified,
    probing = false;
  let checkAt = expiry(url) - 60000;
  while (!signal.aborted) {
    if (verified) {
      ({ url, init } = verified);
      checkAt = expiry(url) - 60000;
      verified = null;
    }
    const text = await read(url, fetcher, signal, 196608);
    const list = mediaList(text.toString(), url);
    if (!init) {
      init = list.init;
      header = await read(init, fetcher, signal, 1048576);
      yield header;
      next = list.first;
    }
    if (new URL(init).pathname !== new URL(list.init).pathname || next < list.first)
      throw Error('媒体时钟发生变化');
    // A slightly stale playlist can arrive after a newer one. Do not
    // re-submit segments. The relay watchdog handles persistent stalls.
    const previous = next;
    while (next < list.first + list.rows.length) {
      const data = await read(list.rows[next - list.first], fetcher, signal, 16 * 1024 * 1024);
      yield data;
      next++;
      if (
        renew &&
        !list.ended &&
        !probing &&
        !verified &&
        next === list.first + list.rows.length &&
        !signal.aborted &&
        Date.now() >= checkAt
      ) {
        probing = true;
        checkAt = Date.now() + 15000;
        replacement(url, renew, fetcher, signal, header, next - 1, data)
          .then(value => {
            verified = value;
          })
          .catch(() => {}) // An unverified change leaves the working feed intact.
          .finally(() => {
            probing = false;
          });
      }
    }
    if (list.ended) break;
    await wait(previous === next ? 350 : 675, undefined, { signal });
  }
}

async function* remux(url, fetcher, parent, renew) {
  parent.throwIfAborted();
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  const child = spawn(python, ['-E', '-s', '-X', 'utf8', '-u', workerPath('hls_flv.py')], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  child.on('error', () => controller.abort());
  signal.addEventListener('abort', stop, { once: true });
  const input = pipeline(
    Readable.from(fragments(url, fetcher, signal, renew), { objectMode: false }),
    child.stdin,
    { signal },
  ).catch(() => controller.abort());
  try {
    yield* child.stdout;
  } finally {
    controller.abort();
    signal.removeEventListener('abort', stop);
    await input;
  }
}

// A room can be listed as online and advertise native FLV endpoints
// returning 404. Fallback is lazy and only for a new, still-empty relay.
// Use the exact public URLs for this resolution, never guess a hostname.
export function nativeWithFallback(info, fetcher = globalThis.fetch, resolveAgain) {
  if (
    !info?.flvUrls?.length ||
    info.liveStatus !== 1 ||
    info.openFlv ||
    (info.platform && info.platform !== 'bilibili') ||
    !info.hlsFmp4Urls?.length ||
    (info.hlsQn != null && info.currentQn != null && info.hlsQn !== info.currentQn)
  )
    return info;
  const backup = playable({ ...info, flvUrls: [] }, fetcher, resolveAgain);
  if (!backup.remuxed || !backup.openFlv) return info;
  const native = [...info.flvUrls];
  return {
    ...info,
    nativeCount: native.length,
    flvUrls: [...native, ...backup.flvUrls],
    openFlv(url, signal) {
      if (native.includes(url)) return fetcher(url, { headers, signal, redirect: 'error' });
      return backup.openFlv(url, signal);
    },
  };
}

export function playable(info, fetcher = globalThis.fetch, resolveAgain) {
  if (
    !info ||
    info.liveStatus !== 1 ||
    info.flvUrls?.length ||
    info.openFlv ||
    (info.platform && info.platform !== 'bilibili')
  )
    return info;
  const urls = variants(info);
  if (!urls.length) return info;
  const renew =
    resolveAgain && info.roomId
      ? async () => {
          const fresh = await resolveAgain();
          if (
            fresh?.liveStatus !== 1 ||
            fresh.roomId !== info.roomId ||
            (fresh.platform && fresh.platform !== 'bilibili') ||
            (fresh.hlsQn ?? fresh.currentQn) !== (info.hlsQn ?? info.currentQn)
          )
            return [];
          return variants(fresh);
        }
      : null;
  return {
    ...info,
    flvUrls: urls,
    remuxed: true,
    openFlv: (url, signal) => {
      if (!urls.includes(url)) throw Error('无效来源');
      return { ok: true, body: remux(url, fetcher, signal, renew) };
    },
  };
}
