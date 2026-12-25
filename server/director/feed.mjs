// Normalize each POV's team colours before comparing the same elimination.
// Only a fresh visual read is a vote. Cached rows and vertically shifting
// notifications must never create events at the start of a stream.
function observe(s, opponent, until, start, finish) {
  const results = [],
    pending = new Map();
  const lead = s.leadMs || 0;
  let previous = null,
    lastLive = -Infinity;
  for (const f of s.frames) {
    const ts = f.ts + lead;
    if (ts < start - 6400) continue;
    if (ts > until) break;
    if (!f.hudVisible || f.shop || f.embeddedReplay) continue;
    if (f.gamePhase === 'live') lastLive = ts;
    else if (!finish || f.gamePhase !== 'post_round' || ts - lastLive > 2100) continue;
    if (f.feedFresh === false || !f.feed) continue;
    for (const row of f.feed) {
      if (!row.victim || typeof row.ally !== 'boolean') continue;
      const key = Number(row.ally) + '/' + row.victim;
      let record = pending.get(key);
      if (!record || ts - record.last > 4800) {
        const personal = f.killBanner && row.ally && f.killDetails?.some(k => k.row === row.row);
        const fresh = personal || (previous != null && ts - previous <= 1350);
        const team = row.ally ? s.team : opponent;
        record = {
          ts,
          team,
          ally: row.ally,
          victim: row.victim,
          votes: new Map(),
          weapons: new Set(),
          room: s.roomId,
        };
        pending.set(key, record);
        if (fresh && ts >= start) results.push(record);
      }
      record.last = ts;
      if (row.killer && ts - record.ts <= 1300) {
        record.votes.set(row.killer, (record.votes.get(row.killer) || 0) + 1);
        if (row.weapon) record.weapons.add(row.weapon);
      }
    }
    previous = ts;
  }
  return results.flatMap(item => {
    const [first, second] = [...item.votes].sort((a, b) => b[1] - a[1]);
    if (!first || first[1] === second?.[1]) return [];
    const field = item.ally ? 'aliveEnemies' : 'aliveAllies';
    const before = s.frames.findLast(
      f =>
        f.ts + lead <= item.ts &&
        f.ts + lead >= item.ts - 1650 &&
        f.hudVisible &&
        f[field]?.includes(item.victim),
    );
    const removed =
      !!before &&
      s.frames.some(
        f =>
          f.ts + lead > item.ts &&
          f.ts + lead <= until &&
          f.ts + lead - item.ts <= 2050 &&
          f.hudVisible &&
          f.gamePhase === 'live' &&
          f[field]?.length &&
          f[field].length < before[field].length &&
          !f[field].includes(item.victim) &&
          f[field].every(a => before[field].includes(a)),
      );
    return [{ ...item, killer: first[0], repeat: first[1] >= 2, removed }];
  });
}

export function sharedFeed(players, until, order, windowMs = 15500, finish = false) {
  const teams = order?.length ? order : [...new Set(players.map(p => p.team))];
  const votes = [];
  for (const s of players) {
    if (s.differentMatch || s.isCoach || s.isOb) continue;
    const opponent = teams.find(id => id !== s.team) || null;
    votes.push(...observe(s, opponent, until, until - windowMs, finish));
  }
  const groups = [];
  for (const row of votes.sort((a, b) => a.ts - b.ts)) {
    const match = groups.findLast(
      g => g.team === row.team && g.victim === row.victim && row.ts - g.ts <= 1450,
    );
    if (match) match.views.set(row.room, row);
    else
      groups.push({ team: row.team, ts: row.ts, victim: row.victim, views: new Map([[row.room, row]]) });
  }
  const events = [];
  for (const { team, victim, views } of groups) {
    const counts = new Map();
    for (const v of views.values()) counts.set(v.killer, (counts.get(v.killer) || 0) + 1);
    const [best, other] = [...counts].sort((a, b) => b[1] - a[1]);
    if (other && other[1] === best[1]) continue;
    const killer = best[0],
      list = [...views.values()].filter(v => v.killer === killer);
    const roster = list.some(v => v.removed);
    if (list.length < 2 && !(roster && list[0].repeat)) continue;
    const ts = Math.min(...list.map(v => v.ts));
    const shooters = players.filter(s => {
      if (s.team !== team || s.isCoach || s.isOb || s.differentMatch) return false;
      const frame = s.frames.findLast(
        f =>
          f.ts + (s.leadMs || 0) <= ts &&
          f.ts + (s.leadMs || 0) > ts - 1350 &&
          f.hudVisible &&
          !f.spectating &&
          f.alive !== false &&
          f.gamePhase === 'live',
      );
      return frame?.detectedAgent === killer && frame.detectedAgentConf >= 0.41;
    });
    const shooter = shooters.length === 1 ? shooters[0] : null;
    const weapons = new Set(list.flatMap(v => [...v.weapons]));
    const weapon =
      weapons.size === 1
        ? [...weapons][0]
        : weapons.size === 2 && weapons.has('狂徒') && weapons.has('步枪')
          ? '步枪'
          : null;
    events.push({
      ts,
      team,
      killer,
      victim,
      weapon,
      views: list.length,
      roster,
      roomId: shooter?.roomId || null,
      name: shooter?.uname || null,
    });
  }
  return markTrades(events);
}

function markTrades(events) {
  events.sort((a, b) => a.ts - b.ts);
  for (const event of events) {
    const previous = events.findLast(
      e =>
        e.team !== event.team &&
        e.killer === event.victim &&
        event.ts - e.ts > 0 &&
        event.ts - e.ts <= 4200,
    );
    if (previous) event.tradeMs = event.ts - previous.ts;
    else delete event.tradeMs;
  }
  return events;
}

// If a player's own notification was obscured, two independent readings of
// the same killer and victim can help locate a duel. Still require direct
// on-screen evidence by that uniquely identified shooter. This never
// manufactures a personal kill or a clip.
export function witnessedDuels(players, start, horizon) {
  if (players.length < 2) return new Map();
  const through = start + horizon;
  const hits = sharedFeed(players, through, null, horizon);
  const found = new Map();
  for (const hit of hits) {
    if (hit.views < 2 || !hit.roomId || found.has(hit.roomId)) continue;
    const s = players.find(p => p.roomId === hit.roomId);
    if (
      !s ||
      !s.frames.some(f => {
        const ts = f.ts + (s.leadMs || 0);
        return (
          ts <= through &&
          ts >= hit.ts - 1200 &&
          ts <= hit.ts + 400 &&
          f.hudVisible &&
          f.gamePhase === 'live' &&
          f.alive &&
          !f.spectating &&
          (f.shooting || f.enemyInSight || (f.takingDamage && f.minimap?.selfLos))
        );
      })
    )
      continue;
    found.set(hit.roomId, hit.ts - start);
  }
  return found;
}

// Deduplicate the same victim across multiple HUDs.
export function* encounterRuns(fights, round) {
  const hits = fights
    .filter(
      h =>
        (h.roomId || h.team) &&
        h.views >= 2 &&
        h.victim &&
        h.killer &&
        Number.isSafeInteger(h.ts) &&
        (!h.round || h.round === round),
    )
    .sort((a, b) => a.ts - b.ts);
  for (const hit of hits) {
    const victims = new Set();
    const run = hits.filter(h => {
      if (
        (h.roomId && hit.roomId && h.roomId !== hit.roomId) ||
        h.team !== hit.team ||
        h.killer !== hit.killer ||
        h.ts < hit.ts ||
        h.ts - hit.ts > 10000 ||
        victims.has(h.victim)
      )
        return false;
      victims.add(h.victim);
      return true;
    });
    if (
      run.length < 3 ||
      run.length > 5 ||
      new Set(run.map(h => h.roomId).filter(Boolean)).size > 1 ||
      run.filter(
        h => h.confirmed || h.targetId || h.views >= 4 || (!h.roomId && (h.views >= 3 || h.roster)),
      ).length < 3
    )
      continue;
    yield run;
  }
}
