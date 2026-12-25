// All features end at the displayed frame. The existing look-ahead
// remains in the outer camera policy.

import { sharedRoute, advancing } from './routes.mjs';
const clip = x => Math.max(0, Math.min(1, x));
const point = p =>
  Array.isArray(p) && p.length === 2 && p.every(n => Number.isFinite(n) && n >= 0 && n <= 1);
const distance = (p, q) => 64 * Math.hypot(p[0] - q[0], p[1] - q[1]);
const aligned = s => ['clock', 'hud', 'audio'].includes(s.syncSource);
const playable = f =>
  f?.gamePhase === 'live' &&
  f.hudVisible &&
  !f.embeddedReplay &&
  !f.shop &&
  f.alive !== false &&
  !f.spectating;
const involved = f => f?.enemyInSight || f?.takingDamage || f?.shooting || f?.objective;

// Look at a continuous track of one contact in player-relative coordinates.
// A ping, target swap, uncertain white arrow or a minimap that vanished for
// a few frames cannot turn into a high closing speed.
function geometry(f, room, rooms) {
  const m = f.minimap;
  if (!m?.valid || !point(m.selfPt) || !(m.selfConfidence >= 0.54)) return null;
  const foes = m.enemyPts?.filter(point);
  const foe = foes?.reduce(
    (a, p) => (!a || distance(p, m.selfPt) < distance(a, m.selfPt) ? p : a),
    null,
  );
  const marker = m.spikeMarker;
  const spike =
    f.spikePlanted && marker?.kind === 'planted' && marker.confidence >= 0.56 && point(marker.point)
      ? distance(marker.point, m.selfPt)
      : null;
  const blocked = m.selfWallBlocked ?? m.wallBlocked;
  const range = foe ? distance(m.selfPt, foe) : null;
  const path = Number.isFinite(m.selfPathDist) ? m.selfPathDist : m.selfLos ? range : null;
  const valid = foe && !blocked && Number.isFinite(path) && path >= 0 && path <= 26 && range <= 28;
  const indirect = !foe && !blocked ? sharedRoute(room, f, rooms) : null;
  return {
    spike,
    confidence: clip(m.selfConfidence) * (indirect ? 0.87 : 1),
    layout: m.layout?.key,
    facing: indirect?.facing ?? clip((Number.isFinite(m.coneAlign) ? m.coneAlign : 0) * 1.24 - 0.2),
    contact: valid
      ? {
          dx: 64 * (foe[0] - m.selfPt[0]),
          dy: 64 * (foe[1] - m.selfPt[1]),
          range,
          path,
          los: !!m.selfLos,
        }
      : indirect,
  };
}

function centre(f) {
  const box = f.crosshairBox;
  if (!f.enemyInSight) return 0;
  if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return 0.45;
  const [x, y, w, h] = box;
  return 0.45 + 0.55 * clip(1 - Math.hypot(x + w / 2 - 640, y + h / 2 - 360) / 170);
}

export function features(room, at, rooms = []) {
  if (!aligned(room) || room.isCoach || room.isOb || room.repeatOf || room.differentMatch) return null;
  const limit = at - (room.leadMs || 0),
    frames = [];
  for (let i = room.frames.length - 1; i >= 0; i--) {
    const f = room.frames[i];
    if (f.ts > limit) continue;
    if (limit - f.ts > 2000 || !playable(f) || (f.relayId && room.relayId && f.relayId !== room.relayId))
      break;
    if (frames.length && frames.at(-1).ts - f.ts > 720) break;
    if (frames.at(-1)?.ts === f.ts) continue;
    frames.push(f);
  }
  const latest = frames[0];
  if (!latest || limit - latest.ts > 600 || frames.length < 3 || latest.ts - frames.at(-1).ts < 380)
    return null;
  const track = [],
    spike = [];
  let pressure = 0,
    target = 0,
    open = true,
    route = true;
  for (const f of frames) {
    const age = latest.ts - f.ts,
      fresh = clip(1 - age / 1200),
      pos = geometry(f, room, rooms);
    if (age <= 900) {
      pressure = Math.max(pressure, fresh * ((f.shooting ? 0.42 : 0) + (f.takingDamage ? 0.58 : 0)));
      target = Math.max(target, fresh * centre(f));
    }
    if (route && Number.isFinite(pos?.spike)) spike.push({ d: pos.spike, at: f.ts });
    else route = false;
    const other = track.at(-1),
      contact = pos?.contact;
    if (
      !open ||
      !contact ||
      (other &&
        (other.layout !== pos.layout ||
          other.projected !== contact.projected ||
          Math.hypot(other.dx - contact.dx, other.dy - contact.dy) > 6.5 ||
          Math.abs(other.path - contact.path) > 9))
    ) {
      open = false;
      continue;
    }
    track.push({ ...contact, ts: f.ts, weight: pos.confidence, aim: pos.facing, layout: pos.layout });
  }
  const now = track[0],
    then = track.at(-1),
    span = now?.ts - then?.ts;
  const stable = track.length >= 3 && span >= 380;
  let closing = 0,
    path = 0,
    aim = 0,
    exposure = 0,
    corner = 0,
    retake = 0;
  if (stable) {
    const average = fn => track.reduce((s, r) => s + fn(r), 0) / track.length;
    const confidence = average(p => p.weight);
    const closingPath = then.path - now.path,
      closingRange = then.range - now.range;
    const moving = track.slice(1).filter((v, i) => v.range >= track[i].range - 0.65).length;
    if (moving >= (track.length - 1) * 0.66 && closingRange > 1 && closingPath >= 1)
      closing = clip(((0.6 * closingRange + 0.4 * closingPath) * 1000) / (span * 6.5)) * confidence;
    path = clip((23 - now.path) / 15) * confidence;
    aim = average(p => p.aim) * confidence;
    exposure = average(p => Number(p.los)) * clip(span / 850) * confidence;
    if (now.projected) {
      // Require a closing trajectory on a shared route. Static opposing
      // positions alone must not qualify as an exposed contact.
      if (closing < 0.18 || aim < 0.38) {
        closing = 0;
        aim = 0;
        path = 0;
      }
    } else if (!now.los && now.path <= 15 && now.path >= now.range - 3 && aim > 0.32)
      corner = path * aim;
  }
  if (spike.length >= 3 && spike[0].at - spike.at(-1).at >= 480 && spike[0].d <= 24) {
    const gain = spike.at(-1).d - spike[0].d;
    if (gain > 1.4) retake = clip(gain / 5) * clip(1 - spike[0].d / 35);
  }
  const marker = latest.minimap?.spikeMarker;
  const advance =
    latest.spikePlanted && marker?.kind === 'planted' && marker.confidence >= 0.56
      ? advancing(latest, marker.point)
      : 0;
  if (advance > 0 && retake > 0.12) retake = Math.max(retake, advance);
  const evidence = { closing, path, aim, exposure, corner, target, pressure, retake };
  const rules =
    100 *
    clip(
      0.27 * closing +
        0.18 * path +
        0.13 * aim +
        0.26 * exposure +
        0.14 * corner +
        0.24 * retake +
        0.34 * target +
        0.27 * pressure,
    );
  return {
    ...evidence,
    roomId: room.roomId,
    rules,
    stable,
    projected: !!now?.projected,
    span: stable ? span : 0,
    contact: !!(
      (stable && (closing > 0.14 || exposure > 0.27 || corner > 0.34)) ||
      (retake > 0.35 && path > 0.2)
    ),
    busy: !!frames.some(f => latest.ts - f.ts < 900 && involved(f)),
  };
}

export function anticipate({ ranked, current, rooms, history, elapsed, horizon, baseline, approach }) {
  const at = history.at;
  if (
    !current ||
    ranked.length < 2 ||
    Math.min(elapsed, at - history.liveSince) < 5400 ||
    ranked.some(r => r.task || r.killIn != null) ||
    (current.current.spikeBeatMs > 0 && current.current.spikeBeatMs < 600)
  )
    return baseline;
  if (ranked.some(r => r.realEvidence && r.value >= 42) || involved(current.current)) return baseline;
  const allowed = new Set(ranked.map(r => r.roomId));
  const group = rooms.filter(s => allowed.has(s.roomId) && aligned(s));
  if (group.length !== ranked.length) return baseline;
  const active = group.find(s => s.roomId === current.roomId);
  if (!active || approach(active, at, horizon).busy) return baseline;
  const candidates = group.map(s => features(s, at, group)).filter(Boolean);
  if (candidates.length !== group.length) return baseline;
  const held = candidates.find(c => c.roomId === current.roomId);
  if (held.busy || held.rules >= 32 || current.current.aliveAllies?.length === 1) return baseline;
  const base = baseline?.roomId || current.roomId;
  const selected = candidates.find(c => c.roomId === base);
  if (!selected) return baseline;
  const rivals = candidates.filter(c => {
    if (c === held || !c.contact || c.busy || at - (history.recent.get(c.roomId) ?? -Infinity) < 6000)
      return false;
    const room = group.find(s => s.roomId === c.roomId);
    if (!approach(room, at, horizon).stable) return false;
    if (
      current.current.spikePlanted &&
      (c.retake < 0.3 || held.retake > 0.25 || current.current.aliveEnemies?.length === 1)
    )
      return false;
    if (
      at - history.teamSince >= 11800 &&
      room.team === current.team &&
      group.some(p => p.team !== current.team) &&
      !baseline
    )
      return false;
    return true;
  });

  const best = rivals.reduce(
    (prior, next) =>
      !prior || next.rules > prior.rules || (next.rules === prior.rules && next.roomId < prior.roomId)
        ? next
        : prior,
    null,
  );
  if (!best || best.rules < 38 || best.rules - selected.rules < 17 || best.rules - held.rules < 13)
    return baseline;
  return {
    roomId: best.roomId,
    reason: best.retake > 0.35 ? '观察回防' : best.corner > 0.33 ? '观察拐角' : '接敌站位',
  };
}
