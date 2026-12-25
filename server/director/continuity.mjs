import { atTime } from './samples.mjs';
import { hudChanges, hudOffset } from './anchors.mjs';

const locked = p => ['clock', 'audio', 'hud'].includes(p.syncSource);
const links = new WeakMap();
const active = (p, at) => {
  const f = atTime(p, at);
  return f?.gamePhase === 'live' &&
    f.hudVisible &&
    !f.shop &&
    !f.embeddedReplay &&
    at - f.ts - p.leadMs < 1100
    ? f
    : null;
};

// When the spike hides the round timer, team voice can still be aligned
// locally even though the two teams are temporarily disconnected. Remember
// the measured *relative media clocks* of this precise pair of relay runs.
// Never upgrade a room's public sync status from this camera-only grace.
export function alignedCameras(rooms, at, live) {
  const synced = rooms.filter(locked);
  if (!live) {
    for (const p of rooms) links.delete(p);
    return synced;
  }
  const eligible = [...synced],
    landmarks = new Map();
  const hud = s => {
    if (!landmarks.has(s)) landmarks.set(s, hudChanges(s, rooms[0].team, at - s.leadMs));
    return landmarks.get(s);
  };
  for (const p of rooms) {
    if (!p.relayId || !(locked(p) || p.syncSource === 'partial')) continue;
    const shown = active(p, at);
    if (!shown) continue;
    if (!links.has(p)) links.set(p, new WeakMap());
    const history = links.get(p);
    for (const q of synced) {
      if (!q.relayId || q.team === p.team) continue;
      const other = active(q, at);
      if (!other) continue;
      const previous = history.get(q);
      const delta = (p.originMs || 0) + p.leadMs - (q.originMs || 0) - q.leadMs;
      const elapsed = at - previous?.at;
      const same =
        elapsed >= 0 &&
        p.relayId === previous?.a &&
        q.relayId === previous?.b &&
        Math.abs(delta - previous.delta) < 160;
      if (locked(p)) {
        history.set(q, {
          a: p.relayId,
          b: q.relayId,
          delta,
          at,
          since: same && elapsed <= 1150 ? previous.since : at,
        });
        continue;
      }
      if (
        !same ||
        previous.at - previous.since < 1100 ||
        elapsed > 32000 ||
        !shown.spikePlanted ||
        !other.spikePlanted
      )
        continue;
      // An active bomb icon is common to other matches. Require a specific
      // shared HUD transition to hold beyond a brief clock dropout.
      if (elapsed > 6500 && !hudOffset(hud(p), hud(q), at, p.leadMs - q.leadMs)) continue;
      eligible.push(p);
      break;
    }
  }
  return eligible;
}
