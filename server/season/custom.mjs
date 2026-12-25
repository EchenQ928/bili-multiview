import { resolveRoom } from '../bilibili/live.mjs';
import { S4_TEAMS } from '../shitubei-s4.mjs';
import { fetchRooms } from './roster.mjs';
import { parseSelection } from './rooms.js';

const known = new Map(S4_TEAMS.flatMap(t => t.members.map(m => [m.roomId, m])));

// Resolve short room numbers once. One batch then refreshes all open
// rooms, even when an individual creator has changed stream category.
export function createRoomReader({ resolve = resolveRoom, read = fetchRooms, now = Date.now } = {}) {
  const cache = new Map();
  const active = new Map();
  const updates = new Map();
  async function identify(id) {
    const member = known.get(id);
    if (member) return member;
    const cached = cache.get(id);
    if (cached?.until > now()) return cached.room;
    if (active.has(id)) return active.get(id);
    if (active.size >= 12) throw Error('正在连接其他直播间，请稍后重试');
    const job = resolve(id)
      .then(room => {
        while (cache.size > 126) cache.delete(cache.keys().next().value);
        const value = { room, until: now() + 600000 };
        cache.set(id, value);
        if (room.roomId !== id) cache.set(room.roomId, value);
        return room;
      })
      .finally(() => active.delete(id));
    active.set(id, job);
    return job;
  }
  return async fields => {
    const planned = parseSelection(fields);
    const members = await Promise.all(
      planned.map(async row => {
        const { roomId, uid, uname } = await identify(row.roomId);
        return { ...row, roomId, uid, uname };
      }),
    );
    if (new Set(members.map(m => m.uid)).size !== members.length)
      throw Error('同一位主播只能添加一次，请检查短房间号');
    const uids = members.map(m => m.uid).sort((a, b) => a - b);
    const key = uids.join(',');
    // Confirming a lineup and starting the viewer happen in quick succession.
    // Share a short-lived refresh across both the dialog and the player.
    let job = updates.get(key);
    if (!job || now() >= job.until) {
      if (updates.size >= 32) updates.delete(updates.keys().next().value);
      job = { until: now() + 12000, promise: read(uids) };
      updates.set(key, job);
    }
    let index;
    try {
      index = await job.promise;
    } catch (error) {
      if (updates.get(key) === job) updates.delete(key);
      throw error;
    }
    const allMembers = members.map(m => {
      const detail = index[String(m.uid)];
      return {
        ...m,
        uname: String(detail?.uname || m.uname || '主播 ' + m.roomId).slice(0, 64),
        liveStatus: Number(detail?.live_status) === 1 ? 1 : 0,
      };
    });
    return { allMembers, stale: false };
  };
}
