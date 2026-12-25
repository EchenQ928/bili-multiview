import { spikeState } from './objective.mjs';
import { atTime } from './timeline.mjs';
import { sharedFeed } from './feed.mjs';

// Confirm the victim against the packed enemy bar only once that change
// actually reaches the viewer. A blank bar or a different missing agent
// is inconclusive, even if the count happens to decrease.
function eliminated(s, hit, victim, viewerTime) {
  if (!victim) return false;
  const before = s.frames.findLast(
    f => f.ts <= hit.ts && hit.ts - f.ts < 1600 && f.hudVisible && f.aliveEnemies?.includes(victim),
  );
  if (!before) return false;
  return s.frames.some(
    f =>
      f.ts > hit.ts &&
      f.ts + s.leadMs <= viewerTime &&
      f.ts - hit.ts <= 1950 &&
      f.hudVisible &&
      f.gamePhase === 'live' &&
      f.aliveEnemies?.length > 0 &&
      f.aliveEnemies.length < before.aliveEnemies.length &&
      !f.aliveEnemies.includes(victim) &&
      f.aliveEnemies.every(name => before.aliveEnemies.includes(name)),
  );
}

function consensus(samples, key) {
  const tally = new Map();
  for (const sample of samples) {
    if (sample == null) continue;
    const name = key(sample);
    const group = tally.get(name) || { value: sample, count: 0 };
    group.count++;
    tally.set(name, group);
  }
  const ranked = [...tally.values()].sort((a, b) => b.count - a.count);
  if (!ranked.length || ranked[0].count === ranked[1]?.count) return null;
  return ranked[0].value;
}

export function tactics(players, viewerTime, order, history = players) {
  const teams = order?.length ? order : [...new Set(players.map(s => s.team))];
  const frames = players
    .map(s => ({ team: s.team, t: atTime(s, viewerTime) }))
    .filter(({ t }) => t?.hudVisible);
  const left = teams[0];
  const votes = field =>
    frames.map(({ team, t }) =>
      (team === left) === (field === 'home') ? t.aliveAllies : t.aliveEnemies,
    );
  const count = field =>
    consensus(
      votes(field).map(a => a?.length),
      n => n,
    );
  const agents = field => consensus(votes(field), a => [...a].sort().join('/'));
  const scores = frames.map(
    ({ team, t }) => t.scoreboard && (team === left ? t.scoreboard : [...t.scoreboard].reverse()),
  );
  const home = count('home'),
    away = count('away');
  const lastKills = [];
  for (const s of history) {
    let streak = 0,
      previous = 0;
    for (const f of s.frames) {
      const age = viewerTime - f.ts - s.leadMs;
      if (!f.selfKillByFeed || f.spectating || age < 0 || age > 15500) continue;
      const details = f.killDetails || [f.feed?.find(hit => hit.row === f.killRow && hit.ally) || {}];
      for (const { victim = null, headshot = false, weapon = null } of details) {
        const removed = eliminated(s, f, victim, viewerTime);
        if (f.killBanner) {
          streak = previous && f.ts - previous <= 5200 ? streak + 1 : 1;
          previous = f.ts;
        }
        lastKills.push({
          roomId: s.roomId,
          team: s.team,
          name: s.uname,
          ts: f.ts + s.leadMs,
          confirmed: Boolean(f.killBanner),
          emblem: Boolean(f.killEmblemPulse),
          sound: Boolean(f.killAudioChime),
          soundScore: f.killAudioScore ?? 0,
          victim,
          headshot,
          weapon,
          roster: removed,
          streak: f.killBanner ? streak : 0,
        });
      }
    }
  }
  const objective = spikeState(players, viewerTime, history);
  const carrier =
    objective?.elapsed != null
      ? null
      : consensus(
          frames
            .filter(({ t }) => t.spikeCarrier)
            .map(({ team, t }) => ({ team, agent: t.spikeCarrier })),
          c => c.team + '/' + c.agent,
        );
  const broadcasts = sharedFeed(history, viewerTime, teams).filter(hit => {
    const own = lastKills.find(
      k =>
        k.team === hit.team &&
        k.victim === hit.victim &&
        (!hit.roomId || k.roomId === hit.roomId) &&
        Math.abs(k.ts - hit.ts) < 1450,
    );
    if (!own) return true;
    own.views = hit.views;
    if (hit.tradeMs) own.tradeMs = hit.tradeMs;
    return false;
  });
  return {
    teams,
    home,
    away,
    carrier,
    homeAgents: agents('home'),
    awayAgents: agents('away'),
    score: consensus(scores, s => s.join('-')),
    sources: frames.length,
    spikeElapsed: objective?.elapsed ?? null,
    objective,
    kills: lastKills.sort((a, b) => b.ts - a.ts || b.streak - a.streak).slice(0, 6),
    broadcasts: broadcasts.reverse().slice(0, 6),
    clutch: Boolean(home && away && (home === 1 || away === 1)),
  };
}
