import seed from './s4.json' with { type: 'json' };

// Bilibili assigns a different team ID to each division of the same club.
// Keep room routing on the stable club codes used by saved desks.
export const season = seed;
const badges = new Map(
  Object.entries(seed.badges).map(([id, badge]) => [
    badge.team + '/' + badge.division,
    { ...badge, id: Number(id), src: '/s4/' + id + '.webp' },
  ]),
);
export const teamBadge = (team, division) => badges.get(team + '/' + division);
export const clubName = team => teamBadge(team, '师父')?.title || team;
export const divisions = ['师父', '徒弟'];

export function fixture({ id, start, homeId, awayId, status, stage } = {}) {
  const a = seed.badges[homeId],
    b = seed.badges[awayId];
  if (
    !a ||
    !b ||
    a.team === b.team ||
    a.division !== b.division ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    !Number.isSafeInteger(start) ||
    start < Date.UTC(2026, 10, 1) ||
    start >= Date.UTC(2027, 5, 1)
  )
    return null;
  return {
    id,
    start,
    homeId,
    awayId,
    teamA: a.team,
    teamB: b.team,
    division: a.division,
    status: [1, 2, 3].includes(status) ? status : 0,
    stage: typeof stage === 'string' && stage.trim() ? stage.trim().slice(0, 20) : seed.stage,
  };
}
export const localSchedule = {
  checkedAt: seed.checkedAt,
  stale: true,
  fixtures: seed.fixtures.map(fixture),
};

// Competition clocks and day cutoffs are all in Beijing, including on a
// machine in a different time zone. There is no DST during this season.
const beijing = ms => new Date(ms + 8 * 3600_000);
export const dayKey = ms => beijing(ms).toISOString().slice(0, 10);
export const timeText = ms => beijing(ms).toISOString().slice(11, 16);
export function dayText(ms) {
  const d = beijing(ms);
  return d.getUTCMonth() + 1 + '月' + d.getUTCDate() + '日 周' + '日一二三四五六'[d.getUTCDay()];
}
