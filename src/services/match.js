import { dayKey } from '../../server/season/catalog.js';
import { S4_TEAMS } from '../../server/shitubei-s4.mjs';
import names from '../../server/season/nicknames.json' with { type: 'json' };

export const clubs = S4_TEAMS.filter(t => t.id !== 'OB');
export const defaultRoster = clubs.flatMap(t =>
  t.members.map(m => ({ ...m, team: t.id, liveStatus: 0 })),
);
const usualVoice = { BZB: 5236391, BJL: 1508259, ZFEI: 11770282, LWT: 24160384 };
export const nickname = name => (Object.hasOwn(names, name) ? names[name] : name);
export const clubColor = team =>
  clubs.find(t => t.id === team)?.color ||
  (team === 'A 队' ? '#ff6473' : team === 'B 队' ? '#44c7df' : '#95a5bb');
export const live = member => member?.liveStatus === 1;
const isCoach = member => ['教练', '领队'].includes(member.role);
export function pickFixture(fixtures, now = Date.now()) {
  const liveMatch = fixtures.find(f => f.status === 2);
  const next = fixtures.find(f => f.status !== 3 && f.start >= now - 3 * 3600000);
  return liveMatch ?? next ?? fixtures.at(-1);
}
export function scheduleSelection(fixtures, id, now) {
  const current = fixtures.find(f => f.id === id) ?? pickFixture(fixtures, now);
  const days = [...new Set(fixtures.map(f => dayKey(f.start)))];
  const selected = days.indexOf(dayKey(current.start));
  const onDay = day => fixtures.filter(f => dayKey(f.start) === day);
  return {
    current,
    list: onDay(days[selected]),
    prev: onDay(days[selected - 1]).at(0),
    next: onDay(days[selected + 1]).at(0),
  };
}
export function lineups(match, members, choices) {
  const teams = [match.teamA, match.teamB].filter(Boolean);
  const sides = teams.map(team => {
    const all = members.filter(m => m.team === team);
    const players = all.filter(m => m.role === match.division);
    const coaches = all.filter(isCoach);
    const voiceKey = match.division + '-' + team;
    const id = choices[voiceKey] ?? usualVoice[team];
    const voice = id === 0 ? null : (coaches.find(m => m.roomId === id) ?? coaches[0] ?? null);
    return { team, players, coaches, voice, voiceKey };
  });
  const players = sides.flatMap(s => s.players.filter(live));
  const pair = sides.map(s => s.voice).filter(live);
  return { teams, sides, players, pair, division: match.division };
}

// A missing row in a single upstream response is common around stream changes.
// Wait for a second observation before disposing an active decoder.
export function mergeRoster(previous, incoming, watching) {
  if (!Array.isArray(incoming) || !incoming.length) return previous;
  if (!watching) return incoming;
  const map = new Map(previous.map(r => [r.roomId, r]));
  const fresh = incoming.map(r => {
    const prior = map.get(r.roomId);
    map.delete(r.roomId);
    return !live(r) && live(prior) && !prior.missing ? { ...prior, missing: true } : r;
  });
  const updated = new Set(incoming.map(r => r.uid).filter(Boolean));
  for (const absent of map.values()) {
    if (live(absent) && !absent.missing && !updated.has(absent.uid))
      fresh.push({ ...absent, missing: true });
  }
  return fresh;
}

export function standbyCamera(main, players, entries, stats) {
  if (!main || stats[main]?.ready) return null;
  const team = players.find(r => r.roomId === main)?.team;
  const ready = players.filter(
    ({ roomId: id }) => id !== main && stats[id]?.ready && !entries[id]?.differentMatch && !entries[id]?.lateCamera,
  );
  const distinct = ready.filter(r => !entries[r.roomId]?.repeatOf);
  const pool = distinct.length ? distinct : ready;
  return (pool.find(r => r.team === team) ?? pool[0])?.roomId ?? null;
}
