// Match totals from already displayed evidence only. A player's own pip
// and the same feed row read on eight screens are one elimination. Keep the
// original team + agent so later manual bindings also correct earlier rows.
const actorKey = (team, agent) => team + '/' + agent;
const roomKey = (team, id) => team + '#' + id;
const real = r =>
  r && !r.isCoach && !r.isOb && !r.repeatOf && !r.differentMatch && !r.telemetry?.embeddedReplay;
// Single-side feeds use null for an enemy elimination, even though no
// opposing room is connected. This internal ID must never become a camera.
const OPPONENT = '@enemy';
const sides = teams => (teams?.length === 1 ? [teams[0], OPPONENT] : teams);
const other = (teams, t) => teams.find(id => id !== t);
const named = p => typeof p === 'string' && !!p;
const observed = (r, now) => {
  if (!real(r)) return null;
  const t = r.telemetry;
  if (!t?.hudVisible || t.embeddedReplay || t.shop) return null;
  const age = now - t.ts - (r.leadMs || 0);
  return t.ts == null || (age >= 0 && age <= 1550) ? t : null;
};

function identify(prev, squad, now, teams) {
  const next = { ...prev };
  for (const room of squad) {
    const t = observed(room, now);
    if (!t || !teams.includes(room.team) || t.spectating || t.alive === false) continue;
    const agent = room.detectedAgent || (t.detectedAgentConf >= 0.43 ? t.detectedAgent : null);
    if (!named(agent)) continue;
    const key = roomKey(room.team, room.roomId);
    const old = next[key];
    if (old?.name === agent && !old.trying) continue;
    const fresh = old?.trying !== agent;
    const from = fresh ? now : old.from;
    const enough = now - from >= (old?.name ? 2900 : 450);
    next[key] = enough ? { name: agent } : { name: old?.name, trying: agent, from };
  }
  return next;
}

function currentEvents(state, start) {
  const { tactics: t, viewerTime: now } = state;
  const result = [];
  const single = t.teams.length === 1;
  const broadcasts = (t.broadcasts || []).map(k =>
    single && k.team === null && !k.roomId && k.killer && k.victim ? { ...k, team: OPPONENT } : k,
  );
  for (const k of [...(t.kills || []), ...broadcasts]) {
    if (
      !Number.isFinite(k.ts) ||
      k.ts > now ||
      k.ts < start ||
      now - k.ts > 16500 ||
      !sides(t.teams).includes(k.team) ||
      !(k.confirmed || k.views >= 2 || (single && k.views === 1 && k.roster && k.victim))
    )
      continue;
    if (!k.roomId && !k.killer) continue;
    const source = state.squad?.find(r => r.roomId === k.roomId);
    if (source && (!real(source) || source.team !== k.team)) continue;
    result.push({
      ts: k.ts,
      team: k.team,
      victim: k.victim || null,
      killer: k.killer || null,
      roomId: k.roomId || null,
      confirmed: !!k.confirmed,
      views: k.views || 0,
      roster: !!k.roster,
    });
  }
  return result.sort((a, b) => a.ts - b.ts || Number(b.confirmed) - Number(a.confirmed));
}

const sameActor = (a, b) =>
  a.roomId && b.roomId ? a.roomId === b.roomId : !!a.killer && a.killer === b.killer;
function include(events, hit, round, revived) {
  const exact = events.findLastIndex(
    e => e.team === hit.team && e.victim && e.victim === hit.victim && Math.abs(hit.ts - e.ts) < 1550,
  );
  const i =
    exact >= 0
      ? exact
      : events.findLastIndex(
          e =>
            e.team === hit.team &&
            (e.victim && hit.victim
              ? e.victim === hit.victim &&
                (Math.abs(e.ts - hit.ts) < 6200 ||
                  (e.round === round &&
                    !(revived > e.ts && hit.ts > revived && (hit.confirmed || hit.views >= 3))))
              : sameActor(e, hit) && Math.abs(e.ts - hit.ts) < 1250),
        );
  if (i < 0) {
    events.push({ ...hit, round });
    return;
  }
  const old = events[i];
  // A personal confirmation outranks a delayed observer read. Don't move
  // a confirmed kill to a different POV when a noisy late vote appears.
  const stronger = (hit.confirmed && !old.confirmed) || (!old.confirmed && hit.views > old.views);
  const disagree = hit.roomId && old.roomId && hit.roomId !== old.roomId;
  if (!stronger && disagree) return;
  events[i] = {
    ...old,
    ts: Math.min(hit.ts, old.ts),
    confirmed: old.confirmed || hit.confirmed,
    killer: (stronger && hit.killer) || old.killer || hit.killer,
    roomId: (stronger && hit.roomId) || old.roomId || hit.roomId,
    victim: old.victim || hit.victim,
    views: Math.max(old.views, hit.views),
  };
}

function lifeState(s, book) {
  const { viewerTime: now, tactics: t } = s;
  const log = { ...book };
  if (s.matchPhase !== 'live' || !(t.sources >= 2)) return log;
  sides(t.teams).forEach((team, i) => {
    const agents = i ? t.awayAgents : t.homeAgents;
    if (!agents?.length || agents.length !== (i ? t.away : t.home)) return;
    const key = team + '/roster';
    const before = log[key] || [];
    if (!before.length && agents.length < 5) return;
    if (agents.length === 5 && !before.length) log[key] = [...agents];
    for (const a of log[key] || before) {
      const id = actorKey(team, a),
        prior = log[id];
      const alive = agents.includes(a);
      if (prior?.alive === alive) {
        if (alive && prior.fell && !prior.back && now - prior.from >= 750)
          log[id] = { ...prior, back: prior.from };
        if (!alive && !prior.fell && now - prior.from >= 1100) log[id] = { ...prior, fell: true };
        continue;
      }
      log[id] = { alive, from: now, fell: alive && prior?.fell, back: alive ? 0 : prior?.back || 0 };
    }
  });
  return log;
}

export function trackScorecard(old, state) {
  const { viewerTime: now, tactics: t, roundNumber, matchPhase: phase } = state;
  if (!t || ![1, 2].includes(t.teams?.length) || !Number.isFinite(now)) return null;
  const key = t.teams.join('|');
  const round = Number.isInteger(roundNumber) && roundNumber > 0 ? roundNumber : old?.round || 1;
  const changed =
    old?.key !== key ||
    (round === 1 && old.round > 1 && phase === 'buy_phase') ||
    (round < old?.round && now - old?.now > 45000);
  const last = changed ? null : old;
  const entry = last?.round !== round;
  const start = entry ? (last ? now - 900 : now - 16500) : last.start;
  const events = [...(last?.events || [])];
  const identities = identify(last?.identities, state.squad || [], now, t.teams);
  const life = lifeState(state, entry ? {} : last.life);
  if (phase === 'live' || phase === 'post_round')
    for (const hit of currentEvents(state, start)) {
      const victim = actorKey(other(sides(t.teams), hit.team), hit.victim);
      include(events, hit, round, life[victim]?.back || 0);
    }
  const partial = !last
    ? round > 1 || phase !== 'buy_phase'
    : last.partial || round > last.round + 1 || now - last.now > 7000;
  return { key, round, start, now, events, identities, life, partial };
}

export function totals(book, teams, now) {
  const scores = {};
  const add = (key, field, event) => {
    const item = (scores[key] ||= { kills: 0, deaths: 0, round: 0 });
    item[field]++;
    if (field === 'kills' && event.round === book.round) item.round++;
  };
  for (const e of book?.events || []) {
    if (e.ts > now) continue;
    if (e.roomId) add(roomKey(e.team, e.roomId), 'kills', e);
    else if (e.killer) add(actorKey(e.team, e.killer), 'kills', e);
    if (e.victim) add(actorKey(other(sides(teams), e.team), e.victim), 'deaths', e);
  }
  return { scores };
}

// Slot order belongs to the match roster, not to the changing alive bar.
// A fifth unobserved player may be inferred only by elimination from a
// complete lineup after the other four had stable, distinct assignments.
export function lineupRows(team, roster, entries, state, main, counts) {
  const book = state.onAir?.book;
  const registered = roster.filter(r => r.team === team && !r.isCoach && !r.isOb).slice(0, 5);
  const rooms = registered.map(room => {
    const r = entries[room.roomId];
    const id = roomKey(team, room.roomId);
    const known = book?.identities?.[id]?.name;
    const manual = r?.agent && r.agent !== r.detectedAgent && real(r);
    return {
      room,
      r: real(r) ? r : null,
      id,
      agent: manual ? r.agent : known || (real(r) ? r.agent : null) || null,
      known: manual || !!known,
    };
  });
  const knownSet = state.onAir?.[state.tactics.teams[0] === team ? 'home' : 'away'];
  const seen = new Set(rooms.map(p => p.agent).filter(Boolean));
  const unused = knownSet?.filter(a => !seen.has(a));
  const sole =
    rooms.length === 5 &&
    rooms.filter(p => p.known).length === 4 &&
    seen.size === 4 &&
    unused?.length === 1 &&
    knownSet.length === 5;
  const current = entries[main];
  const watcher = observed(current, state.viewerTime);
  return rooms.map(p => {
    const { room, r, id } = p;
    const inferred = !!(sole && !p.agent);
    const agent = inferred ? unused[0] : p.agent;
    const unique = agent && rooms.filter(u => u.agent === agent).length <= 1;
    const owned = counts.scores[id];
    const tag = unique ? actorKey(team, agent) : null;
    const byAgent = counts.scores[tag];
    const pov = watcher?.spectating
      ? current?.team === team && !!unique && watcher.observedAgent === agent
      : room.roomId === main;
    return {
      id: room.roomId,
      inferred,
      pov,
      kills: book && (owned || tag || r) ? (owned?.kills || 0) + (byAgent?.kills || 0) : null,
      deaths: book && tag ? byAgent?.deaths || 0 : null,
      roundKills: (owned?.round || 0) + (byAgent?.round || 0),
    };
  });
}
