import { anticipate } from './anticipation.mjs';
import { coverage, setupShot, approach } from './coverage.mjs';
import { alignedCameras } from './continuity.mjs';
import { objectiveRun } from './objective.mjs';
import { atTime } from './timeline.mjs';
import { sharedFeed, witnessedDuels, encounterRuns } from './feed.mjs';
import { spectatorView } from './spectator.mjs';
import { intermissionShot } from './intermission.mjs';

const HOLD_MS = 7000;
const FAST_HOLD_MS = 2000;
const RESULT_MS = 1350;
const SETUP_MS = 480;

const inContact = t => t?.minimap?.selfImminent && !t.minimap.wallBlocked;
const witnessed = t => t?.takingDamage || t?.enemyInSight || t?.shooting;
const playable = f =>
  f &&
  f.alive !== false &&
  !f.spectating &&
  !f.embeddedReplay &&
  f.hudVisible &&
  f.gamePhase !== 'unknown' &&
  !f.shop;

function evidence(frame, repeated, solo) {
  const here = inContact(frame);
  const duel = witnessed(frame) || (here && repeated);
  // A single yellow rim can be a spike or a teammate's marker. Map-only
  // evidence has to persist, and the engagement must involve this player.
  let value = Math.min(duel ? 100 : 20, (frame.combatScore || 0) * (duel ? 1 : 0.57));
  if (frame.enemyInSight && here) value += 16;
  if (frame.shooting && (frame.enemyInSight || frame.takingDamage)) value += 18;
  if (frame.objective) value += frame.objective === 'defuse' ? 75 : 55;
  if (frame.carryingSpike && (duel || frame.objective)) value += 12;
  if (solo) value += 20;
  return value;
}

function evaluate(s, viewerTime, horizon, solo, witness, onAir) {
  const current = atTime(s, viewerTime);
  if (!playable(current) || current.gamePhase !== 'live' || s.isCoach || s.isOb) return null;
  const at = viewerTime - s.leadMs;
  let high = 0,
    sum = 0,
    steps = 0,
    killIn = null,
    deathIn = null;
  let lastMap = -Infinity,
    realEvidence = false,
    closed = false,
    continuation = false;
  const events = [];
  for (const t of s.frames) {
    const dt = t.ts - at;
    if (dt < -900) continue;
    if (dt > horizon) break;
    if (t.gamePhase !== 'live') {
      if (dt > 0 && t.gamePhase !== 'unknown') break;
      continue;
    }
    if (t.alive === false || t.spectating) {
      if (dt >= 0) deathIn = dt;
      break;
    }
    if (!t.hudVisible) continue;
    if (t.killBanner) {
      if (dt >= (onAir ? 0 : SETUP_MS)) {
        killIn ??= dt;
        events.push({ at: dt, count: Math.max(1, t.killDetails?.length || 0) });
      } else if (dt >= -850) closed = true;
    }
    if (dt >= SETUP_MS && (witnessed(t) || t.objective)) continuation = true;
    const repeated = inContact(t) && t.ts - lastMap <= 850;
    if (inContact(t)) lastMap = t.ts;
    if (witnessed(t) || repeated || t.objective) realEvidence = true;
    const w = dt < 0 ? 0.8 : 1 - dt / (horizon * 2.8);
    const score = evidence(t, repeated, solo) * w;
    high = Math.max(high, score);
    sum += score;
    steps++;
  }
  // Don't chase the lingering banner unless the next duel is here.
  if (closed && !onAir && !events.length && !continuation) return null;
  let value = high * 0.6 + (sum / Math.max(1, steps)) * 0.4;
  const task = objectiveRun(s.frames, at, horizon);
  const fastBeat = current.spikeBeatMs && current.spikeBeatMs <= 500;
  if (task) value += task === 'defuse' ? (fastBeat ? 67 : 48) : 20;
  if (killIn !== null && killIn < 3600) value += 145;
  else if (witness != null && witness >= SETUP_MS && witness < 3200 && realEvidence) {
    value += 86;
    killIn = witness;
  }
  if (deathIn !== null && deathIn < 1000 && killIn === null) value -= 65;
  // Even if a later frame guided the cut, describe only the frame on screen.
  const reason =
    current.objective === 'defuse'
      ? '拆包视角'
      : current.objective === 'plant'
        ? '下包视角'
        : solo
          ? '残局'
          : witnessed(current)
            ? '正面交火'
            : inContact(current)
              ? '接敌视角'
              : '跟随选手';
  return { roomId: s.roomId, team: s.team, value, reason, killIn, current, realEvidence, task, events };
}

// At most two new shots fit in a 4.2 s lookahead at a 2 s minimum hold.
// Score what each first shot actually lets us show. A follow-up on another
// camera needs room for the result of the first duel and its own lead-in.
function rankShots(choices, currentId, elapsed) {
  for (const shot of choices) {
    const [first] = shot.events;
    if (!first || first.at >= 3600) continue;
    const hold = shot.roomId === currentId ? Math.max(0, FAST_HOLD_MS - elapsed) : FAST_HOLD_MS;
    let count = 0,
      best = 1;
    for (const event of shot.events) {
      count += event.count;
      const nextAt = Math.max(hold, event.at + RESULT_MS) + SETUP_MS;
      let more = 0;
      for (const other of choices) {
        if (other === shot) continue;
        const hits = other.events.reduce((sum, h) => sum + (h.at >= nextAt ? h.count : 0), 0);
        more = Math.max(more, hits);
      }
      best = Math.max(best, count + more);
    }
    shot.value += Math.min(3, best - 1) * 127;
  }
  return choices.sort((a, b) => b.value - a.value);
}

// Show an already visible, stable teammate spectator when the final ally's
// own camera is missing and a multi-room burst lies in the normal lookahead.
// Never send the upcoming eliminations or their count to the audience.
function watchLastAlly(players, candidates, current, now, horizon) {
  const watching = candidates.filter(s => {
    const f = atTime(s, now);
    return (
      f?.spectating &&
      f.alive === false &&
      f.hudVisible &&
      !f.shop &&
      !f.embeddedReplay &&
      f.gamePhase === 'live' &&
      now - f.ts - (s.leadMs || 0) < 800
    );
  });
  if (!watching.length) return null;
  const possible = watching.filter(
    s => !players.some(p => s.team === p.team && playable(atTime(p, now))),
  );
  if (!possible.length) return null;
  const end = now + horizon;
  const hits = sharedFeed(players, end, null, horizon + 5000, true)
    .filter(h => !h.roomId && possible.some(s => s.team === h.team))
    .map(h => ({ ...h, ts: Math.round(h.ts) }));
  const considered = new Set();
  for (const run of encounterRuns(hits)) {
    // The last three kills of a four-kill burst cannot start a second
    // switch window after the first shot is already on screen.
    if (considered.has(run[0])) continue;
    for (const hit of run) considered.add(hit);
    const first = run[0].ts,
      last = run.at(-1).ts;
    if (first - now > 3500 || last < now - 1250) continue;
    const options = possible.filter(
      s => s.team === run[0].team && (first - now >= SETUP_MS || s === current),
    );
    if (!options.length) continue;
    const selected = options.includes(current) && spectatorView(run, players, end, [current]);
    const view = selected || spectatorView(run, players, end, options);
    if (!view?.solo || view.lead < first - now + 260) continue;
    if (
      current &&
      view.source !== current &&
      current.frames.some(f => {
        const delta = f.ts + (current.leadMs || 0) - now;
        return (
          delta >= -RESULT_MS && delta < first - now && playable(f) && (f.killBanner || f.selfKillByFeed)
        );
      })
    )
      continue;
    return view.source;
  }
  return null;
}

export function chooseCamera({
  players,
  currentId,
  viewerTime,
  delaySec,
  elapsed,
  phase,
  ready,
  forecast,
}) {
  if (!ready?.size) return null;
  const connected = players.filter(
    s => !s.isCoach && !s.isOb && !s.differentMatch && !s.repeatOf && ready.has(s.roomId),
  );
  const synced = alignedCameras(connected, viewerTime, phase === 'live');
  const locked = synced.length >= 2 && synced.some(s => playable(atTime(s, viewerTime)));
  // A transient audio/calibration drop should not tear away a usable live
  // shot. During recovery only new destinations need to be fully aligned.
  const candidates = locked
    ? connected.filter(s => s.roomId === currentId || synced.includes(s))
    : connected;
  const current = candidates.find(s => s.roomId === currentId);
  const history = coverage(players, current, viewerTime, elapsed, phase === 'live');
  const horizon = Math.max(1000, Math.min(4200, (delaySec - 1) * 1000));
  if (phase === 'live' && (!current || elapsed >= FAST_HOLD_MS)) {
    const observer = watchLastAlly(players, candidates, current, viewerTime, horizon);
    if (observer) return observer === current ? null : { roomId: observer.roomId, reason: '队友观战' };
  }
  let completingShot = false;
  const evaluateGroup = () => {
    const witnesses = witnessedDuels(
      locked ? players.filter(s => ['clock', 'audio', 'hud'].includes(s.syncSource)) : players,
      viewerTime,
      horizon,
      currentId,
    );
    const remaining = witnesses.get(currentId);
    // Only a new camera needs time to establish the shot.
    completingShot = remaining != null && remaining < SETUP_MS;
    const entries = candidates
      .map(s => {
        const f = atTime(s, viewerTime);
        const solo = f?.hudVisible && f.aliveAllies?.length === 1 && f.aliveEnemies?.length > 0;
        return evaluate(s, viewerTime, horizon, solo, witnesses.get(s.roomId), s === current);
      })
      .filter(Boolean);
    return rankShots(entries, currentId, elapsed);
  };
  if (!current) {
    const hot = phase === 'live' && evaluateGroup()[0];
    if (hot && (hot.killIn != null || (hot.realEvidence && hot.value >= 42)))
      return { roomId: hot.roomId, reason: currentId ? '接替中断的视角' : hot.reason };
    const fallback =
      candidates.find(s => playable(atTime(s, viewerTime))) ||
      candidates.find(
        s => !atTime(s, viewerTime)?.spectating && atTime(s, viewerTime)?.alive !== false,
      ) ||
      candidates[0];
    return fallback
      ? { roomId: fallback.roomId, reason: currentId ? '接替中断的视角' : '进入比赛' }
      : null;
  }
  const displayed = atTime(current, viewerTime);
  if (phase !== 'live') {
    const other = intermissionShot(connected, current, viewerTime, elapsed, phase, history);
    if (other) return other;
    if (phase !== 'buy_phase' || elapsed < HOLD_MS || playable(displayed)) return null;
    // Brief weapon purchases are part of the round setup. Stay with the
    // same coach and player unless the menu is going to cover the shot.
    if (
      displayed?.shop &&
      current.frames.some(
        f =>
          f.ts + current.leadMs > viewerTime &&
          f.ts + current.leadMs <= viewerTime + 1950 &&
          playable(f),
      )
    )
      return null;
    const setup = candidates.find(
      s =>
        playable(atTime(s, viewerTime)) &&
        atTime(s, viewerTime).gamePhase === 'buy_phase' &&
        !s.frames.some(
          f => f.ts + s.leadMs > viewerTime && f.ts + s.leadMs < viewerTime + 1450 && f.shop,
        ),
    );
    return setup ? { roomId: setup.roomId, reason: '跟随赛前准备' } : null;
  }
  const ranked = evaluateGroup();
  const top = ranked[0],
    onAir = ranked.find(r => r.roomId === currentId);
  if (!top || elapsed < FAST_HOLD_MS) return null;
  if (
    completingShot &&
    displayed?.hudVisible &&
    !displayed.embeddedReplay &&
    displayed.gamePhase === 'live' &&
    !displayed.shop
  )
    return null;
  if (!onAir) {
    if (displayed?.alive === false || displayed?.spectating)
      return { roomId: top.roomId, reason: '切至存活选手' };
    const recent = current.frames.some(
      t =>
        t.ts + current.leadMs <= viewerTime && t.ts + current.leadMs >= viewerTime - 1900 && playable(t),
    );
    if (!recent && elapsed >= 3200) return { roomId: top.roomId, reason: '返回对局画面' };
    if (!top.realEvidence && top.killIn == null) return null;
  }
  // A teammate can trade immediately while the same coach remains on
  // air. Allow a shorter tail only for a confirmed, imminent second shot.
  // Keep the normal hold across teams, while a burst continues, and for
  // weaker feed-only predictions. Never cut in late to see just a badge.
  const next = top.events[0]?.at;
  const continuing = f => f?.shooting || f?.enemyInSight || f?.objective;
  const quick =
    top.team === current.team &&
    next >= SETUP_MS &&
    next <= 980 &&
    !continuing(displayed) &&
    !current.frames.some(
      f =>
        f.ts + current.leadMs > viewerTime &&
        f.ts + current.leadMs <= viewerTime + 650 &&
        (continuing(f) || f.killBanner || f.alive === false),
    );
  const tail = quick ? 650 : RESULT_MS;
  const aftermath = current.frames.some(
    t =>
      (t.killBanner || t.selfKillByFeed) &&
      viewerTime - (t.ts + current.leadMs) >= 0 &&
      viewerTime - (t.ts + current.leadMs) < tail,
  );
  if (aftermath || (onAir?.killIn != null && onAir.killIn < 2200)) return null;
  const baseline = setupShot(ranked, onAir, candidates, history, elapsed, horizon);
  const rotate = forecast
    ? anticipate({
        ranked,
        current: onAir,
        rooms: candidates,
        history,
        elapsed,
        horizon,
        baseline,
        approach,
      })
    : baseline;
  if (rotate) {
    history.proposed = rotate.roomId;
    return rotate;
  }
  if (top.roomId === currentId) return null;
  const urgent = top.killIn !== null && top.killIn >= SETUP_MS && top.killIn < 3400;
  // A new establishing shot deserves time to read. If there is still room
  // for a full lead-in, delay the next cut slightly instead of flashing past.
  if (
    history.setup === currentId &&
    elapsed < 3850 &&
    urgent &&
    top.killIn > 1420 &&
    !top.task &&
    !witnessed(top.current)
  )
    return null;
  const objective =
    top.task &&
    elapsed >= (top.task === 'defuse' ? 2500 : 4400) &&
    !onAir?.killIn &&
    !witnessed(onAir?.current) &&
    !onAir?.current.objective;
  if (!urgent && !objective && elapsed < HOLD_MS) return null;
  if (!top.realEvidence && !urgent) return null;
  const protecting = witnessed(onAir?.current) || onAir?.current.objective;
  if (top.value < 42 || top.value - (onAir?.value || 0) < (protecting ? 52 : 25)) return null;
  return { roomId: top.roomId, reason: top.reason };
}
