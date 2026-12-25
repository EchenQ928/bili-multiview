// A dead teammate can supply the picture without becoming the killer.
// Keep the game's feed identity separate from the room carrying the picture.
const at = (s, f) => f.ts + (s.leadMs || 0);
const eligible = s =>
  s.roomId &&
  !s.isCoach &&
  !s.isOb &&
  !s.differentMatch &&
  (['audio', 'hud', 'clock'].includes(s.syncSource) ||
    (s.syncSource === 'partial' && s.syncConf >= 0.72));
const game = f => f.hudVisible && !f.shop && !f.embeddedReplay && f.gamePhase === 'live';

// A covered spectator portrait may be inferred only for the last survivor.
// Require repeated matching bars in independent rooms, and veto a second
// living ally. Mirrored pictures do not contribute an extra vote.
function lastAlive(players, team, agent, ts) {
  let votes = 0;
  for (const s of players) {
    if (!eligible(s) || s.repeatOf || !s.team) continue;
    let yes = 0,
      no = 0;
    for (let i = s.frames.length - 1; i >= 0; i--) {
      const f = s.frames[i],
        dt = at(s, f) - ts;
      if (dt > 0) continue;
      if (dt < -1950) break;
      if (!game(f)) continue;
      const bar = s.team === team ? f.aliveAllies : f.aliveEnemies;
      if (!bar?.length) continue;
      if (bar.length === 1 && bar[0] === agent) yes++;
      else no++;
    }
    if (no >= 2 && no >= yes) return false;
    if (yes >= 2 && yes > no) votes++;
  }
  return votes >= 2;
}

function coverage(s, agent, first, last, until, solo) {
  if (!eligible(s)) return null;
  const frames = [];
  for (let i = s.frames.length - 1; i >= 0; i--) {
    const f = s.frames[i],
      ts = at(s, f);
    if (ts > until || ts > last + 540) continue;
    if (ts < first - 4350) break;
    // The victory banner can remove the spectator control just after the
    // decisive shot. Do not count a post-round card as proof of identity.
    if (ts > last - 180 && f.gamePhase === 'post_round' && !f.embeddedReplay) continue;
    if (ts > last && !frames.length && !f.spectating) continue;
    if (
      !game(f) ||
      f.alive !== false ||
      !f.spectating ||
      (f.observedAgent && f.observedAgent !== agent) ||
      (frames.length && frames.at(-1).ts - ts > 950)
    ) {
      if (ts >= first - 600 && ts <= last) return null;
      if (ts > last) {
        frames.length = 0;
        continue;
      }
      break;
    }
    frames.push({ ts, portrait: f.observedAgent === agent });
  }
  if (frames.length < 3 || frames[0].ts < last - 580 || frames.at(-1).ts > first - 720) return null;
  const proof = frames.filter(f => f.portrait);
  if (
    !solo &&
    (proof.length < 2 ||
      proof.at(-1).ts > first + 80 ||
      proof[0].ts < last - 610 ||
      proof.some((f, i) => i && proof[i - 1].ts - f.ts > 1350 && proof[i - 1].ts > first))
  )
    return null;
  const start = solo ? frames.at(-1).ts : Math.max(frames.at(-1).ts, proof.at(-1).ts - 400);
  const lead = Math.floor(first - start);
  if (lead < 720) return null;
  const score =
    Math.min(3550, lead) +
    (900 * proof.length) / frames.length +
    Math.min(500, frames[0].ts - last) +
    (s.syncSource === 'partial' ? 0 : 250);
  return { source: s, lead, score, inferred: !proof.length };
}

export function spectatorView(run, players, until, rooms = players) {
  const first = run[0],
    last = run.at(-1);
  if (
    !first?.team ||
    !first.killer ||
    !last ||
    last.ts > until ||
    run.some(h => h.team !== first.team || h.killer !== first.killer || h.views < 2)
  )
    return null;
  const solo = lastAlive(players, first.team, first.killer, first.ts);
  const options = [];
  for (const s of rooms) {
    if (s.team !== first.team || run.some(h => h.roomId === s.roomId)) continue;
    const view = coverage(s, first.killer, first.ts, last.ts, until, solo);
    if (view) options.push({ ...view, solo });
  }
  return options.sort((a, b) => b.score - a.score || a.source.roomId - b.source.roomId)[0] || null;
}
