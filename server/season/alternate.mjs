import { aiJiang, readDouyinRoom, douyinStream, openDouyinFlv } from '../media/douyin.mjs';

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
  let cached,
    pending,
    previous,
    route = 'bilibili',
    selectedAt = 0;
  function playing() {
    return pool.status().find(s => s.roomId === id && s.subscribers && s.bytes > 0 && s.idleMs < 7500)
      ?.platform;
  }
  function choose(platform) {
    selectedAt = now();
    if (platform === route) return;
    route = platform;
    // Only invalidate descriptions. The existing relay and its player
    // subscriptions finish normally, even if the other site goes live.
    pool.invalidateRoomInfo(id);
  }
  function page(force = false) {
    const age = cached && now() - cached.at;
    if (cached && age < (force ? 5000 : cached.room.state === 'unavailable' ? 12_000 : 30_000))
      return Promise.resolve(cached.room);
    if (!pending)
      pending = Promise.resolve()
        .then(() => lookup(identity))
        .catch(() => ({ state: 'unavailable' }))
        .then(room => {
          cached = { at: now(), room };
          if (room.state === 'live') {
            const { state, areaId, areaName, title } = room;
            previous = { state, areaId, areaName, title };
          }
          return room;
        })
        .finally(() => {
          pending = null;
        });
    return pending;
  }
  async function boundedPage(force) {
    // A slow secondary site must not tie up the other four teams. Keep
    // the in-flight lookup for the next refresh instead of duplicating it.
    let timer;
    try {
      return await Promise.race([
        page(force),
        new Promise(resolve => {
          timer = setTimeout(() => resolve({ state: 'unavailable' }), maxWait);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async function alternate(qn) {
    const room = await page();
    // A quality URL can rotate while the roster page is still cached.
    // Retry at most once, before returning any bytes to the FLV parser.
    // Keep the original session and exact rendition. A reconnect after
    // the first GOP must still go through the normal clock reset.
    return douyinStream(room, id, qn, async (address, signal) => {
      try {
        return await open(address, signal);
      } catch (error) {
        if (signal?.aborted || !room.session) throw error;
        const tier = room.variants.find(v => v.url === address);
        if (!tier) throw error;
        const next = await boundedPage(true);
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
      choose('bilibili');
      return active === 'bilibili' ? { ...member, liveStatus: 1 } : member;
    }
    let info = await boundedPage(force);
    // A healthy, already playing feed is stronger evidence than one
    // delayed status poll or a temporarily empty public page.
    if (active === 'douyin' && previous && info.state !== 'live') info = previous;
    const alternate = { account: identity.account, state: info.state };
    if (info.state !== 'live') {
      choose('bilibili');
      return { ...member, alternate };
    }
    choose('douyin');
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
    const prefer = active === 'douyin' || (route === 'douyin' && now() - selectedAt < 75_000);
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
