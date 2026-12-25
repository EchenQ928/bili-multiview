import { getBiliHeaders } from '../bilibili/auth.mjs';
import { S4_TEAMS, ALL_S4_UIDS } from '../shitubei-s4.mjs';

export async function fetchRooms(uids = ALL_S4_UIDS) {
  const headers = await getBiliHeaders();
  const response = await fetch('https://api.live.bilibili.com/room/v1/Room/get_status_info_by_uids', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ uids }),
    signal: AbortSignal.timeout(6500),
    redirect: 'error',
  });
  if (!response.ok) throw Error('暂时无法获取开播信息');
  const result = await response.json();
  if (result?.code !== 0 || !result.data || typeof result.data !== 'object')
    throw Error('暂时无法获取开播信息');
  return result.data;
}

export function rosterFrom(index) {
  const allMembers = [];
  for (const team of S4_TEAMS) {
    if (team.id === 'OB') continue;
    for (const m of team.members) {
      const row = index[String(m.uid)];
      const roomId = Number(row?.room_id);
      allMembers.push({
        ...m,
        team: team.id,
        uname: String(row?.uname || m.uname).slice(0, 64),
        roomId: Number.isSafeInteger(roomId) && roomId > 0 ? roomId : m.roomId,
        liveStatus: Number(row?.live_status) === 1 ? 1 : 0,
      });
    }
  }
  return allMembers;
}

// Tab starts share one request. A failed refresh retains the last good
// roster and backs off, including if two windows press retry together.
export function createRosterReader(read = fetchRooms, now = Date.now) {
  let last = { updatedAt: 0, stale: true, allMembers: rosterFrom({}) };
  let next = 0,
    earliest = 0,
    pending;
  async function refresh() {
    try {
      const allMembers = rosterFrom(await read());
      last = { updatedAt: now(), stale: false, allMembers };
      next = now() + 20000;
    } catch {
      last = { ...last, stale: true };
      next = now() + 7000;
    }
    earliest = now() + 2500;
    return last;
  }
  return (force = false) => {
    if (pending) return pending;
    if (now() < (force ? earliest : next)) return Promise.resolve(last);
    pending = refresh().finally(() => {
      pending = null;
    });
    return pending;
  };
}
export const readRoster = createRosterReader();
