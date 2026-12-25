// Associate exposure with a particular desk's camera objects, never global
// room IDs. Only the actual program selection counts, not a proposed cut.
const sessions = new WeakMap();
export function coverage(rooms, current, at, elapsed, live) {
  const last = rooms.map(s => sessions.get(s)).find(h => h && at >= h.at && at - h.at < 1650);
  const h = last || {
    at,
    team: current?.team,
    teamSince: at - Math.min(elapsed, 12000),
    recent: new Map(),
  };
  for (const room of rooms) sessions.set(room, h);
  if (h.team !== current?.team) {
    h.team = current?.team;
    h.teamSince = Math.max(h.at, at - elapsed);
  }
  if (current) h.recent.set(current.roomId, at);
  if (h.proposed) {
    h.setup = h.proposed === current?.roomId ? h.proposed : null;
    h.proposed = null;
  } else if (h.setup !== current?.roomId || elapsed > 5000) h.setup = null;
  if (!live) {
    h.liveSince = null;
    h.elimination = false;
    h.setup = null;
  } else {
    h.liveSince ??= last ? at : at - Math.min(elapsed, 12000);
    if (!h.elimination)
      h.elimination = rooms.some(s =>
        s.frames.some(f => {
          const dt = at - (f.ts + (s.leadMs || 0));
          return (
            dt >= 0 &&
            dt < 1200 &&
            f.gamePhase === 'live' &&
            !f.embeddedReplay &&
            (f.killBanner || f.selfKillByFeed || (f.feedFresh && f.feed?.length))
          );
        }),
      );
  }
  h.at = at;
  return h;
}

const usable = f =>
  f?.gamePhase === 'live' &&
  f.hudVisible &&
  !f.shop &&
  !f.embeddedReplay &&
  !f.spectating &&
  f.alive !== false;

// A nearby enemy on a teammate's radar is not enough. Only count the
// player's own unobstructed line of sight or a short traversable approach.
// Match two distinct timestamps so a single ping cannot trigger a cut.
export function approach(s, at, horizon) {
  let seen = 0,
    risk = 0,
    evidence = 0,
    last = -Infinity,
    first = Infinity;
  let previous = null,
    until = 0,
    busy = false;
  for (const f of s.frames) {
    const dt = f.ts + (s.leadMs || 0) - at;
    if (dt < -450) continue;
    if (dt > Math.min(horizon, 2850)) break;
    if (!usable(f)) {
      if (
        dt > 0 &&
        (f.shop || f.spectating || f.alive === false || f.embeddedReplay || f.gamePhase === 'post_round')
      )
        break;
      continue;
    }
    if (dt >= 0) until = dt;
    seen++;
    const m = f.minimap;
    const lane =
      m &&
      !m.wallBlocked &&
      (m.selfLos ||
        m.selfImminent ||
        (m.selfPathDist != null && m.selfPathDist <= 19 && m.coneAlign > 0.35));
    const contact = f.enemyInSight || f.takingDamage || (f.shooting && lane);
    if (dt < 1350 && (contact || f.objective || (f.shooting && dt <= 400))) busy = true;
    if (!lane && !contact) continue;
    if (dt - last > 820) {
      first = dt;
      previous = null;
    }
    if (dt - first >= 145) {
      const closing = previous != null && m?.selfPathDist != null && previous - m.selfPathDist >= 2;
      const score =
        (contact ? 38 : m.selfLos ? 29 : m.selfImminent ? 23 : 12) +
        (lane && m.coneAlign > 0.45 ? 6 : 0) +
        (closing ? 5 : 0) +
        (f.shooting ? 5 : 0);
      risk = Math.max(risk, score * (dt < 0 ? 0.72 : 1 - dt / 11500));
      evidence++;
    }
    last = dt;
    previous = m?.selfPathDist;
  }
  return { risk: risk + Math.min(6, evidence * 2), stable: seen >= 3 && until >= 850, busy };
}

export function setupShot(ranked, current, rooms, h, elapsed, horizon) {
  const at = h.at,
    held = Math.min(elapsed, at - h.liveSince),
    teamHeld = at - h.teamSince;
  if (
    !current ||
    ranked.length < 2 ||
    held < 4750 ||
    current.task ||
    ranked.some(r => r.killIn != null || r.task) ||
    current.current.spikePlanted
  )
    return null;
  const roomFor = r => rooms.find(s => s.roomId === r.roomId);
  const present = approach(roomFor(current), at, horizon);
  if (present.busy || present.risk >= 23) return null;
  const preKill = !h.elimination;
  const due = held >= (preKill ? 8800 : 14500);
  const teamDue = teamHeld >= (preKill ? 11800 : 18700) && held >= 6600;
  let best = null,
    high = -Infinity;
  for (const shot of ranked) {
    if (shot === current || shot.current.spikePlanted || shot.current.embeddedReplay) continue;
    const other = shot.team !== current.team;
    const idle = at - (h.recent.get(shot.roomId) ?? -Infinity);
    const s = roomFor(shot);
    if (at - (shot.current.ts + (s.leadMs || 0)) > 850) continue;
    const next = approach(s, at, horizon);
    if (!next.stable || idle < 4500) continue;
    const contact = next.risk >= 26 && next.risk - present.risk >= 18;
    if (!contact && ((!due && !(other && teamDue)) || (idle < 8500 && !teamDue))) continue;
    const weight =
      next.risk +
      Math.min(12, shot.value * 0.16) +
      (other ? (teamDue ? 24 : 7) : 0) +
      Math.min(13, idle / 2000);
    if (weight > high) {
      high = weight;
      best = {
        roomId: shot.roomId,
        reason: contact ? shot.reason : other ? '对方站位' : '观察队友站位',
      };
    }
  }
  return best;
}
