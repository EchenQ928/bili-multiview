import { projectPoint } from './radar.mjs';
import { atTime } from './samples.mjs';

const point = v =>
  Array.isArray(v) && v.length === 2 && v.every(n => Number.isFinite(n) && n > 0 && n < 1);
const trackable = f =>
  f?.gamePhase === 'live' &&
  f.hudVisible &&
  f.alive &&
  !f.spectating &&
  !f.embeddedReplay &&
  !f.shop &&
  f.minimap?.valid &&
  f.minimap.layout?.contrast >= 0.31 &&
  f.minimap.layout?.inliers >= 8 &&
  f.minimap.selfConfidence >= 0.68 &&
  point(f.minimap.selfPt) &&
  f.scoreboard?.length === 2 &&
  f.detectedAgent &&
  f.detectedAgentConf >= 0.55 &&
  f.floorMask?.length === 512;
const valid = s =>
  !s.isCoach &&
  !s.isOb &&
  !s.differentMatch &&
  !s.repeatOf &&
  s.team &&
  s.team !== 'FREE' &&
  ['clock', 'hud', 'audio'].includes(s.syncSource);
const distance = (a, b) => 64 * Math.hypot(a[0] - b[0], a[1] - b[1]);

// Sample only inside the corridor. The first and last two cells are
// covered by the HUD portraits. Both calibrated floors must agree.
function clearRoute(mask, from, to) {
  if (!point(from) || !point(to) || mask?.length !== 512) return false;
  const range = distance(from, to);
  if (range < 6 || range > 22) return false;
  const n = Math.ceil(range);
  let hits = 0,
    preceding = false;
  for (let i = 2; i < n - 1; i++) {
    const x = Math.floor((from[0] + ((to[0] - from[0]) * i) / n) * 64);
    const y = Math.floor((from[1] + ((to[1] - from[1]) * i) / n) * 64);
    const k = y * 64 + x;
    const wall = !(mask[k >> 3] & (128 >> (k % 8)));
    if (wall && (preceding || ++hits > (n - 3) * 0.18)) return false;
    preceding = wall;
  }
  return true;
}

// Private, anonymous camera-selection evidence. A projection is never
// added to HUD dots, the client payload, the kill feed or player stats.
export function sharedRoute(room, f, rooms) {
  if (!trackable(f) || !valid(room) || f.minimap.enemyPts?.length) return null;
  const when = f.ts + (room.leadMs || 0),
    m = f.minimap;
  let nearest;
  for (const other of rooms) {
    if (other.team === room.team || !valid(other)) continue;
    const g = atTime(other, when);
    if (
      !trackable(g) ||
      when - g.ts - (other.leadMs || 0) > 390 ||
      g.minimap.layout.key !== m.layout.key ||
      f.scoreboard[0] !== g.scoreboard[1] ||
      f.scoreboard[1] !== g.scoreboard[0] ||
      !g.aliveEnemies?.includes(f.detectedAgent) ||
      !f.aliveEnemies?.includes(g.detectedAgent)
    )
      continue;
    const b = g.minimap,
      p = projectPoint(b.selfPt, b.layout, m.layout);
    if (!p || !clearRoute(f.floorMask, m.selfPt, p)) continue;
    const q = projectPoint(m.selfPt, m.layout, b.layout);
    if (!q || !clearRoute(g.floorMask, b.selfPt, q)) continue;
    const d = distance(p, m.selfPt);
    const [dx, dy] = [64 * (p[0] - m.selfPt[0]), 64 * (p[1] - m.selfPt[1])];
    const facing =
      Array.isArray(m.coneVec) && m.coneVec.length === 2 && m.coneVec.every(Number.isFinite)
        ? Math.max(0, Math.min(1, (dx * m.coneVec[0] + dy * m.coneVec[1]) / d))
        : 0;
    if (!nearest || nearest.range > d)
      nearest = { dx, dy, path: d, range: d, los: false, projected: other.roomId, facing };
  }
  return nearest || null;
}

// Trails are stabilized against the moving minimap by the vision worker.
// Require both movement and a decreasing distance to the site.
export function advancing(f, target) {
  const trail = f.minimap?.trails?.find(t => t.side === 'self' && t.spanMs >= 560);
  if (
    !point(target) ||
    !trail ||
    !Array.isArray(trail.points) ||
    trail.points.length < 3 ||
    !trail.points.every(point)
  )
    return 0;
  const path = trail.points;
  const end = distance(path.at(-1), target),
    start = distance(path[0], target);
  if (end > 23 || start - end < 1.5 || distance(path.at(-1), path[0]) < 2) return 0;
  const n = path
    .slice(1)
    .filter((p, i) => distance(p, target) <= distance(path[i], target) + 0.5).length;
  return n >= (path.length - 1) * 0.7 ? Math.min(1, (start - end) / 6) : 0;
}
