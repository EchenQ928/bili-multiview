// Public, anonymous player pages only. No session data, private API, or user-
// supplied media URL. Douyin's room IDs exceed JS safe integer precision.
const origin = 'https://live.douyin.com';
const maxPage = 3 * 1024 * 1024;
const levels = [
  ['FULL_HD1', 'uhd', 10000, '蓝光'],
  ['HD1', 'hd', 400, '超清'],
  ['SD2', 'sd', 250, '高清'],
  ['SD1', 'ld', 80, '标清'],
];

// The live page uses the public web_rid, which can differ from the profile handle.
export const aiJia = Object.freeze({
  account: '979301547823',
  owner: '3050522672381627',
  label: '哀家',
});

export const aiJiang = Object.freeze({
  roomId: 31828000,
  uid: 3546578843339234,
  team: 'BZB',
  role: '师父',
  account: 'aijiang825',
  owner: '4253376104366720',
  backup: aiJia,
});

async function readPage(response) {
  if (
    !response.ok ||
    !response.headers.get('content-type')?.includes('text/html') ||
    Number(response.headers.get('content-length')) > maxPage
  ) {
    await response.body?.cancel();
    throw Error('抖音公开页面暂不可用');
  }
  const body = [];
  let size = 0;
  for await (const buffer of response.body) {
    size += buffer.length;
    if (size > maxPage) throw Error('抖音页面过大');
    body.push(buffer);
  }
  return Buffer.concat(body, size).toString('utf8');
}

// Player metadata may be split across script tags. Treat all fragments as
// plain JSON and read only roomStore.roomInfo, never recommended rooms.
function roomInfo(html) {
  const fragments = [];
  for (const block of html.split('self.__pace_f.push(').slice(1)) {
    const close = block.indexOf('</script>');
    if (close === -1) continue;
    const end = block.lastIndexOf(')', close);
    if (end < 0) continue;
    try {
      const packet = JSON.parse(block.slice(0, end));
      if (packet?.[0] === 1 && typeof packet[1] === 'string') fragments.push(packet[1]);
    } catch {
      /* unrelated script */
    }
  }
  const text = fragments.join('');
  const key = '"roomStore":';
  const field = text.lastIndexOf(key + '{');
  if (field < 0) return null;
  const start = field + key.length;
  let depth = 0,
    quoted = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, i + 1)).roomInfo;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function mediaUrl(value, redirect = false, original = null) {
  if (typeof value !== 'string' || value.length > 8192 || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.username || url.password || url.port || url.hash) return null;
  const source = /^pull-[a-z0-9-]+\.douyincdn\.com$/.test(url.hostname);
  const edge = redirect && /^[a-z0-9-]+\.bytefcdnrd\.com$/.test(url.hostname);
  // A public pull node can hand the exact FLV asset to a China Telecom
  // edge. Only accept that handoff, never an arbitrary CT URL as input.
  const telecom =
    redirect &&
    original &&
    url.protocol === 'https:' &&
    /^[a-z0-9-]+\.ctcdn\.com\.cn$/.test(url.hostname) &&
    url.pathname.endsWith('.flv') &&
    url.pathname.split('/').at(-1) === original.pathname.split('/').at(-1) &&
    !/%(?:2f|5c)/i.test(url.pathname);
  if (!source && !edge && !telecom) return null;
  if (!redirect && !url.pathname.endsWith('.flv')) return null;
  // The public quality map sometimes uses HTTP, but its CDN supports TLS.
  if (source && url.protocol === 'http:') url.protocol = 'https:';
  return url.protocol === 'https:' ? url.href : null;
}

export function parseDouyinRoom(html, identity = aiJiang) {
  const info = roomInfo(html);
  const room = info?.room;
  const unknown = { state: 'unavailable' };
  if (
    !room ||
    info.web_rid !== identity.account ||
    info.anchor?.id_str !== identity.owner ||
    !/^\d+$/.test(identity.owner) ||
    typeof room.id_str !== 'string' ||
    !/^\d{1,25}$/.test(room.id_str) ||
    room.id_str !== info.roomId ||
    (room.owner?.id_str && room.owner.id_str !== identity.owner)
  )
    return unknown;
  if (room.status === 4) return { state: 'offline' };
  if (room.status !== 2 || room.paid_live_data?.paid_type !== 0 || room.mosaic_status !== 0)
    return unknown;
  // The public map's SD1 and SD2 are not ordered by quality. Prefer the
  // actual rendition suffix when present and deduplicate any repeated tier.
  const tiers = new Map();
  for (const source of [room.stream_url, info.web_stream_url]) {
    for (const fallback of levels) {
      const url = mediaUrl(source?.flv_pull_url?.[fallback[0]]);
      if (!url) continue;
      const suffix = new URL(url).pathname.match(/_(uhd|hd|sd|ld)\.flv$/)?.[1];
      const [, , qn, label] = levels.find(level => level[1] === suffix) || fallback;
      if (!tiers.has(qn)) tiers.set(qn, { url, qn, label });
    }
  }
  const variants = [...tiers.values()].sort((a, b) => b.qn - a.qn);
  if (!variants.length) return unknown;
  const game = info.partition_road_map?.sub_partition?.partition;
  const valorant = game?.id_str === '1010017' || game?.title === '无畏契约';
  return {
    state: 'live',
    session: room.id_str,
    variants,
    title: typeof room.title === 'string' ? room.title.slice(0, 120) : '',
    areaId: valorant ? 329 : 0,
    areaName: valorant ? '无畏契约' : '抖音其他分区',
  };
}

export async function readDouyinRoom(identity = aiJiang, request = globalThis.fetch) {
  if (!/^[A-Za-z0-9_.-]{1,48}$/.test(identity.account) || /^\.+$/.test(identity.account))
    throw Error('抖音号无效');
  const response = await request(origin + '/' + identity.account, {
    headers: { Accept: 'text/html', 'Accept-Language': 'zh-CN,zh;q=0.9' },
    redirect: 'error',
    signal: AbortSignal.timeout(4800),
  });
  return parseDouyinRoom(await readPage(response), identity);
}

export async function openDouyinFlv(address, signal, request = globalThis.fetch) {
  let next = mediaUrl(address);
  const original = next && new URL(next);
  for (let i = 0; next && i < 4; i++) {
    const response = await request(next, {
      redirect: 'manual',
      signal,
      headers: { Origin: origin, Referer: origin + '/' },
    });
    if (
      response.ok &&
      response.body &&
      /^(?:video\/(?:x-)?flv|application\/octet-stream)\b/i.test(
        response.headers.get('content-type') || '',
      )
    )
      return response;
    await response.body?.cancel();
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const redirect = response.headers.get('location');
    next =
      redirect && URL.canParse(redirect, next)
        ? mediaUrl(new URL(redirect, next).href, true, original)
        : null;
  }
  throw Error('抖音直播画面暂不可用');
}

export function douyinStream(room, roomId, quality, open = openDouyinFlv) {
  if (room.state !== 'live') return null;
  const preferred = room.variants.find(v => v.qn <= quality) || room.variants.at(-1);
  return {
    roomId,
    platform: 'douyin',
    liveStatus: 1,
    currentQn: preferred.qn,
    acceptQn: room.variants.map(({ qn, label }) => ({ qn, label })),
    flvUrls: [preferred.url],
    hlsUrls: [],
    openFlv: open,
  };
}
