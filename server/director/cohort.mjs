import { atTime } from './samples.mjs';

// The Valorant category may include unrelated ranked games. Compare stable
// observations at the *same displayed instant*, in the same team direction.
// Incomplete or briefly occluded HUDs should abstain, not outvote a full one.
export function scoreboardAt(s, ts) {
  const seen = new Map();
  for (let i = s.frames.length - 1; i >= 0; i--) {
    const f = s.frames[i];
    if (f.ts > ts) continue;
    if (ts - f.ts > 2600) break;
    if (f.gamePhase === 'unknown' || !f.scoreboard || f.scoreboard.length !== 2) continue;
    const key = f.scoreboard.join('/');
    const first = seen.get(key);
    if (first && first.ts - f.ts >= 550 && first.count >= 2) return f.scoreboard;
    if (first) first.count++;
    else seen.set(key, { ts: f.ts, count: 1 });
  }
  return null;
}

export function sameScore(a, b, mirror) {
  return !a || !b || (a[0] === b[+mirror] && a[1] === b[1 - Number(mirror)]);
}

// The round score alone is a weak identifier at 0–0 or a tied score. The
// recognized team rosters are independent of current HP, deaths and revives.
// Never infer a mismatch from a short side or a single uncertain portrait.
export function rostersAt(s, ts) {
  const result = [null, null];
  if (s.isCoach) return result;
  const latest = [null, null];
  for (let i = s.frames.length - 1; i >= 0; i--) {
    const f = s.frames[i];
    if (f.ts > ts) continue;
    if (ts - f.ts > 2650 || f.embeddedReplay || result.every(Boolean)) break;
    if (!f.hudVisible) continue;
    const sides = [f.allyAgents, f.enemyAgents];
    for (let j = 0; j < 2; j++) {
      const agents = sides[j];
      if (result[j] || !agents || agents.length < 4 || agents.length > 5) continue;
      if (!latest[j]) latest[j] = { names: new Set(agents), at: f.ts };
      else if (
        latest[j].at - f.ts >= 580 &&
        latest[j].names.size === agents.length &&
        agents.every(name => latest[j].names.has(name))
      )
        result[j] = latest[j].names;
    }
  }
  return result;
}

export function sameRosters(a, b, mirror) {
  return a.every((team, i) => {
    const other = b[mirror ? 1 - i : i];
    return !team || !other || new Set([...team, ...other]).size <= 6;
  });
}

// A player can rotate or zoom the radar at any time. Only two consistent
// geometry matches on separate frames can veto a coincident score.
export function layoutAt(s, ts) {
  if (s.isCoach) return null;
  let last;
  for (let i = s.frames.length - 1; i >= 0; i--) {
    const f = s.frames[i];
    if (f.ts > ts) continue;
    if (ts - f.ts > 2600 || f.embeddedReplay) break;
    const layout = f.hudVisible && f.minimap?.layout;
    if (!layout || layout.inliers < 9 || layout.contrast < 0.3) continue;
    if (!last) last = { key: layout.key, ts: f.ts };
    else if (last.key !== layout.key) return null;
    else if (last.ts - f.ts >= 550) return layout.key;
  }
  return null;
}

export const sameLayout = (a, b) => !a || !b || a === b;

// Two POVs can be a few HUD frames apart at round end. Do not discard
// the winning shot only because it displayed the new score first.
function scoreTransition(players, scoreOf, now, home, groups) {
  if (groups.size !== 2) return new Set();
  const [old, fresh] = [...groups.keys()]
    .map(key => key.split('/').map(Number))
    .sort((a, b) => a[0] + a[1] - b[0] - b[1]);
  if (fresh.some((x, i) => x < old[i]) || fresh[0] + fresh[1] !== old[0] + old[1] + 1) return new Set();
  const continuity = new Set(),
    sides = new Set();
  let end = false;
  for (const p of players) {
    const key = scoreOf.get(p.roomId);
    if (!key) continue;
    const past = scoreboardAt(p, now - (p.leadMs || 0) - 1450);
    if (!past || !sameScore(old, past, home !== p.team)) continue;
    const f = atTime(p, now);
    if (
      key === fresh.join('/') &&
      (f?.gamePhase === 'post_round' || (Number.isFinite(f?.clockSec) && f.clockSec <= 7))
    )
      end = true;
    continuity.add(p.roomId);
    sides.add(key);
  }
  return end && sides.size === 2 ? continuity : new Set();
}

// A narrow HUD can collapse the left edge of "8" into "3". A room
// showing the same agents and the same moving timer can still contribute
// its own first-person replay. Neither a single timer nor a score suffices.
function equivalentMatch(a, b, now, strict = false) {
  const mirror = a.team !== b.team;
  const sides = s => rostersAt(s, now - (s.leadMs || 0));
  const left = sides(a),
    right = sides(b);
  const shared = left.filter((team, i) => {
    const other = right[mirror ? 1 - i : i];
    return team && other && [...team].filter(agent => other.has(agent)).length >= 4;
  });
  if (shared.length < (strict ? 2 : 1) || !sameRosters(left, right, mirror)) return false;
  const readings = [now, now - 1550].map(at => [atTime(a, at), atTime(b, at)]);
  const aligned = ([x, y]) =>
    x?.hudVisible &&
    y?.hudVisible &&
    x.gamePhase === y.gamePhase &&
    Number.isFinite(x.clockSec) &&
    Number.isFinite(y.clockSec) &&
    Math.abs(x.clockSec - y.clockSec) <= 1;
  const planted = ([x, y]) =>
    x?.gamePhase === 'live' && y?.gamePhase === 'live' && x.spikePlanted && y.spikePlanted;
  const [current, prior] = readings;
  if (strict) {
    // An isolated zero scoreboard is less informative than a confused
    // digit. Require both rosters and three aligned, advancing readings.
    // A frozen buy, a replay or a new-map reset alone cannot qualify.
    const earlier = [atTime(a, now - 3150), atTime(b, now - 3150)];
    if (
      ![current, prior, earlier].every(
        pair =>
          aligned(pair) &&
          pair.every(f => !f.embeddedReplay && ['buy_phase', 'live'].includes(f.gamePhase)),
      )
    )
      return false;
    const advances = i =>
      earlier[i].gamePhase === current[i].gamePhase &&
      prior[i].gamePhase === current[i].gamePhase &&
      earlier[i].clockSec > prior[i].clockSec &&
      prior[i].clockSec > current[i].clockSec &&
      earlier[i].clockSec - current[i].clockSec <= 5;
    return advances(0) && advances(1);
  }
  // In two corroborated feeds the round timer jumps up together at
  // buy -> live. At plant it vanishes together. Neither is clock drift.
  if (planted(current)) return shared.length === 2 && (planted(prior) || aligned(prior));
  if (!aligned(current) || !aligned(prior)) return false;
  return (
    current[0].clockSec < prior[0].clockSec ||
    (shared.length === 2 &&
      current[0].gamePhase !== prior[0].gamePhase &&
      current[0].clockSec > prior[0].clockSec + 10)
  );
}

function similarDigits(a, b) {
  const x = a.split('/'),
    y = b.split('/');
  return (
    x.filter((n, i) => n !== y[i]).length === 1 &&
    x.every((n, i) => n === y[i] || [n, y[i]].sort().join('') === '38')
  );
}

// A custom practice lobby may freeze at 1:40 with no opponent while
// the rest of the team waits for the next map. Require a sustained freeze
// and several other rooms in the lobby. A lone advancing clock still counts.
function soloPractice(players, viewerTime) {
  if (players.length < 3) return null;
  let source = null,
    idle = 0;
  for (const p of players) {
    const f = atTime(p, viewerTime);
    if (!f) continue;
    if (f.gamePhase === 'unknown' && !f.hudVisible) {
      idle++;
      continue;
    }
    if (source || f.gamePhase !== 'live' || f.clockSec !== 100 || f.aliveEnemies?.length) return null;
    source = p;
  }
  if (!source || idle < 2) return null;
  const at = viewerTime - (source.leadMs || 0);
  let reads = 0,
    first = at;
  for (let i = source.frames.length - 1; i >= 0; i--) {
    const f = source.frames[i];
    if (f.ts > at) continue;
    if (at - f.ts > 6500) break;
    if (
      f.spikePlanted ||
      f.killBanner ||
      f.aliveEnemies?.length ||
      (f.gamePhase === 'live' && Number.isFinite(f.clockSec) && f.clockSec !== 100)
    )
      return null;
    if (f.gamePhase === 'live' && f.clockSec === 100 && f.hudVisible) {
      reads++;
      first = f.ts;
    }
  }
  return reads >= 6 && at - first >= 3900 ? source : null;
}

export function matchGroup(players, viewerTime) {
  const left = players[0]?.team,
    groups = new Map();
  const scoreOf = new Map();
  const different = new Set();
  const practice = soloPractice(players, viewerTime);
  for (const p of players) {
    if (p === practice || atTime(p, viewerTime)?.embeddedReplay) {
      different.add(p.roomId);
      continue;
    }
    const pair = scoreboardAt(p, viewerTime - (p.leadMs || 0));
    if (!pair) continue;
    const key = (left === p.team ? pair : [...pair].reverse()).join('/');
    groups.set(key, (groups.get(key) || 0) + 1);
    scoreOf.set(p.roomId, key);
  }
  const [winner, next] = [...groups.entries()].sort((a, b) => b[1] - a[1]);
  if (winner && next) {
    // If both sources disagree, stay on the first configured side until
    // evidence resolves the tie. Avoid automatic swaps between matches.
    const stable = scoreTransition(players, scoreOf, viewerTime, left, groups);
    for (const [id, key] of scoreOf) {
      if (key === winner[0] || stable.has(id)) continue;
      const source = players.find(s => s.roomId === id);
      if (
        key === '0/0' &&
        groups.get(key) === 1 &&
        winner[1] >= 3 &&
        source.syncSource === 'audio' &&
        source.syncConf >= 45 &&
        winner[0].split('/').some(v => Number(v) >= 2) &&
        players.filter(
          s => scoreOf.get(s.roomId) === winner[0] && equivalentMatch(source, s, viewerTime, true),
        ).length >= 3
      )
        continue;
      if (
        similarDigits(key, winner[0]) &&
        winner[1] >= 2 &&
        players.filter(
          s => scoreOf.get(s.roomId) === winner[0] && equivalentMatch(source, s, viewerTime),
        ).length >= 2
      )
        continue;
      different.add(id);
    }
  }
  const survivors = players.filter(s => !different.has(s.roomId));
  const layouts = new Map(survivors.map(s => [s, layoutAt(s, viewerTime - (s.leadMs || 0))]));
  const sides = new Map(survivors.map(s => [s, rostersAt(s, viewerTime - (s.leadMs || 0))]));
  // Drop the most contradicted POV first. In a tie retain the first
  // configured camera. A missing reading neither accuses nor defends anyone.
  while (survivors.length > 1) {
    let worst = null,
      votes = 0;
    for (const a of survivors) {
      const count = survivors.filter(
        b =>
          b !== a &&
          (!sameLayout(layouts.get(a), layouts.get(b)) ||
            !sameRosters(sides.get(a), sides.get(b), a.team !== b.team)),
      ).length;
      if (count && count >= votes) {
        votes = count;
        worst = a;
      }
    }
    if (!worst) break;
    different.add(worst.roomId);
    survivors.splice(survivors.indexOf(worst), 1);
  }
  return { different, players: survivors };
}

// Downscaled HUDs can split the room vote evenly between 3 and 8. Use
// the last accepted total only to disambiguate two actually observed
// scores. Don't manufacture a missing score or override unrelated games.
export function resolveScore(players, now, previous, home = players[0]?.team) {
  if (!Number.isInteger(previous) || players.length < 3) return null;
  const counts = new Map();
  for (const p of players) {
    const frame = atTime(p, now);
    if (!frame?.hudVisible || frame.embeddedReplay || frame.gamePhase === 'unknown') continue;
    const pair = scoreboardAt(p, now - (p.leadMs || 0));
    if (!pair) continue;
    const key = (p.team === home ? pair : [...pair].reverse()).join('/');
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  if (counts.size !== 2 || !similarDigits(...counts.keys())) return null;
  for (const [key, votes] of counts) {
    const pair = key.split('/').map(Number),
      total = pair[0] + pair[1];
    if (votes >= 2 && (total === previous || total === previous + 1)) return pair;
  }
  return null;
}
