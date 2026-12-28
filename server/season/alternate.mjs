import { aiJiang, readDouyinRoom, douyinStream, openDouyinFlv } from '../media/douyin.mjs';

// Cache the two public pages independently. In particular, a late main
// response must not replace a usable backup in an ongoing broadcast.
function pages({ lookup, now }) {
  const cache = new Map();
  return (source, force = false) => {
    const entry = cache.get(source) || {};
    if (entry.pending) return entry.pending;
    const ttl = force ? 5000 : entry.room?.state === 'unavailable' ? 12_000 : 30_000;
    if (entry.room && now() - entry.at < ttl) return Promise.resolve(entry.room);
    entry.pending = Promise.resolve()
      .then(() => lookup(source))
      .catch(() => ({ state: 'unavailable' }))
      .then(room => {
        entry.at = now();
        entry.room = { ...room, source };
        return entry.room;
      })
      .finally(() => {
        entry.pending = null;
      });
    cache.set(source, entry);
    return entry.pending;
  };
}

async function bounded(request, ms, fallback) {
  let timer;
  try {
    return await Promise.race([
      request,
      new Promise(resolve => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The room ID is also the player's identity for vision, camera cuts, coach
// assignment and timing. Switch the transport, never the player.
export function installAlternate(
  pool,
  {
    identity = aiJiang,
    lookup = readDouyinRoom,
    open = openDouyinFlv,
    now = Date.now,
    maxWait = 1900,
  } = {},
) {
  const id = identity.roomId;
  const primary = pool.resolve.bind(pool);
  const page = pages({ lookup, now });
  const unknown = { state: 'unavailable', source: identity };
  let previous,
    selectedAt = 0;
  function playing() {
    return pool.status().find(s => s.roomId === id && s.subscribers && s.bytes > 0 && s.idleMs < 7500)
      ?.platform;
  }
  function choose(room) {
    const next = room?.state === 'live' ? room : null;
    selectedAt = now();
    const changed = previous?.source !== next?.source || previous?.session !== next?.session;
    previous = next;
    // Invalidate only this player's descriptions, never an existing relay.
    if (changed) pool.invalidateRoomInfo(id);
  }
  async function select(force = false) {
    // A healthy relay owns both the account and the session across quality
    // changes. A replacement must wait for a new relay and a fresh clock.
    const locked = playing() === 'douyin' && previous;
    const source = locked?.source || identity;
    const first = page(source, force);
    if (locked || !identity.backup) {
      const room = await first;
      return locked && room.session !== locked.session ? unknown : room;
    }

    // Normally a single lookup suffices. Give the second account a chance
    // even when the first page hangs. Both share one roster time budget.
    const main = await bounded(first, maxWait / 2, null);
    if (main?.state === 'live') return main;
    const second = page(identity.backup, force);
    if (!main) {
      const early = await Promise.race([first, second]);
      if (early.state === 'live') return early;
    }
    const [a, b] = await Promise.all([first, second]);
    if (a.state === 'live') return a;
    if (b.state === 'live') return b;
    return a.state === 'offline' && b.state === 'offline' ? a : unknown;
  }
  async function alternate(qn) {
    const room = await select();
    if (room.state !== 'live') return null;
    if (previous && (previous.source !== room.source || previous.session !== room.session)) {
      if (playing() === 'douyin') return null;
      choose(room);
    } else if (!previous) {
      // A direct media request can precede the first roster refresh.
      // Keep the pending pool.info promise shared across subscribers.
      previous = room;
      selectedAt = now();
    }
    // Retry only the same account, session and exact rendition before the
    // first bytes. Never splice a new broadcast into an existing parser.
    return douyinStream(room, id, qn, async (address, signal) => {
      try {
        return await open(address, signal);
      } catch (error) {
        if (signal?.aborted || !room.session) throw error;
        const tier = room.variants.find(v => v.url === address);
        if (!tier) throw error;
        const next = await bounded(page(room.source, true), maxWait, unknown);
        if (signal?.aborted || next.state !== 'live' || next.session !== room.session) throw error;
        const fresh = next.variants.find(v => v.qn === tier.qn);
        if (!fresh || fresh.url === address) throw error;
        return open(fresh.url, signal);
      }
    });
  }
  async function decorate(member, force = false) {
    if (member.roomId !== id || (identity.uid && member.uid && member.uid !== identity.uid))
      return member;
    const active = playing();
    if (active === 'bilibili' || (member.liveStatus === 1 && active !== 'douyin')) {
      choose(null);
      return active === 'bilibili' ? { ...member, liveStatus: 1 } : member;
    }
    let info = await bounded(select(force), maxWait, unknown);
    const current = playing();
    if (current === 'bilibili') {
      choose(null);
      return { ...member, liveStatus: 1 };
    }
    if (
      current === 'douyin' &&
      previous &&
      (info.source !== previous.source || info.session !== previous.session || info.state !== 'live')
    )
      info = previous;
    const { account, label } = info.source;
    const alternate = { account, state: info.state, ...(label && { label }) };
    choose(info);
    if (info.state !== 'live') return { ...member, alternate };
    return {
      ...member,
      alternate,
      platform: 'douyin',
      liveStatus: 1,
      areaId: info.areaId,
      areaName: info.areaName,
      title: info.title,
      online: 0,
      keyframe: '',
    };
  }
  async function roster(data, force = false) {
    const member = data.allMembers.find(
      m => m.roomId === id && m.team === identity.team && m.role === identity.role,
    );
    if (!member) return data;
    const enriched = await decorate(member, force);
    if (enriched === member) return data;
    const swap = m => (m.roomId === id ? enriched : m);
    return { ...data, allMembers: data.allMembers.map(swap) };
  }

  pool.resolve = async (roomId, qn) => {
    if (roomId !== id) return primary(roomId, qn);
    const active = playing();
    if (active === 'bilibili') return primary(roomId, qn);
    const prefer = active === 'douyin' || (previous && now() - selectedAt < 75_000);
    if (prefer) {
      const stream = await alternate(qn);
      if (stream) return stream;
      // Never mix two independent program clocks for the same camera.
      // Let the new quality retry while the old relay is still healthy.
      if (playing() === 'douyin') throw Error('正在更新抖音画面，请稍后重试');
    }
    let bili;
    try {
      bili = await primary(roomId, qn);
    } catch (error) {
      const backup = await alternate(qn);
      if (backup) return backup;
      throw error;
    }
    if (bili.liveStatus === 1) return bili;
    const backup = await alternate(qn);
    return backup || bili;
  };
  return { roster, decorate };
}
