import { fixture, season, localSchedule } from './catalog.js';

export function parseSchedule(payload) {
  const data = payload?.data;
  if (
    payload?.code !== 0 ||
    !data ||
    data.next !== -1 ||
    data.prev !== -1 ||
    ![data.history, data.future].every(list => list == null || Array.isArray(list))
  ) {
    throw Error('赛历响应不完整');
  }
  const rows = new Map();
  for (const row of [...(data.history || []), ...(data.future || [])]) {
    if (row?.season_id !== season.id) throw Error('赛事编号不符');
    const match = fixture({
      id: row.id,
      start: row.start_time * 1000,
      homeId: row.home?.id,
      awayId: row.away?.id,
      status: row.contest_status,
      stage: row.game_stage,
    });
    if (!match) {
      // Newly announced knockout slots may still have two unnamed teams.
      if (row.game_stage && row.game_stage !== season.stage && (!row.home?.id || !row.away?.id))
        continue;
      throw Error('赛程队伍或时间无效');
    }
    const duplicate = rows.get(match.id);
    if (
      duplicate &&
      (duplicate.start !== match.start ||
        duplicate.homeId !== match.homeId ||
        duplicate.awayId !== match.awayId)
    )
      throw Error('对局编号冲突');
    rows.set(match.id, match);
  }
  if (!rows.size) throw Error('赛程暂不可用');
  return [...rows.values()].sort((a, b) => a.start - b.start || a.id - b.id);
}

async function fetchSchedule() {
  const response = await fetch(season.fixturesUrl, {
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    headers: {
      Referer: 'https://www.bilibili.com/match/home/',
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15',
    },
  });
  if (!response.ok) throw Error('赛程获取失败');
  return response.json();
}

// No background polling or cookie access. Failures keep the last complete
// response, never blocking room discovery, player startup or coach changes.
export function createScheduleReader(load = fetchSchedule, now = Date.now) {
  let last = localSchedule,
    next = 0,
    pending;
  async function refresh() {
    try {
      const fixtures = parseSchedule(await load());
      last = { fixtures, checkedAt: now(), stale: false };
      next = now() + 180_000;
    } catch {
      last = { ...last, stale: true };
      next = now() + 60_000;
    }
    return last;
  }
  return () => {
    if (now() < next) return Promise.resolve(last);
    return (pending ??= refresh().finally(() => {
      pending = null;
    }));
  };
}
export const readSchedule = createScheduleReader();
