// The same two portraits can recur after Clove returns. Require an actual
// death, recovery and a fresh fight on synchronized cameras.
const aligned = s =>
  ['audio', 'clock', 'hud'].includes(s.syncSource) ||
  (s.syncSource === 'partial' && Number.isInteger(s.syncConf) && s.syncConf >= 72 && s.syncConf <= 100);

function recovery(s, agent, at) {
  const lead = s.leadMs || 0;
  let previous = null,
    armed = false,
    down = null,
    fell = null,
    up = null,
    alive = 0,
    last = null;
  for (let i = s.frames.length - 1; i >= 0; i--) {
    const f = s.frames[i],
      t = f.ts + lead;
    if (t > at) continue;
    if (
      at - t > 14200 ||
      f.embeddedReplay ||
      f.shop ||
      f.gamePhase !== 'live' ||
      (previous == null && at - t > 900) ||
      (previous != null && previous - t > 920)
    )
      break;
    previous = t;
    if (!f.hudVisible) continue;
    const identified = f.detectedAgent && f.detectedAgentConf >= 0.45;
    if (!f.spectating && identified && f.detectedAgent !== agent) break;
    if (f.alive === false) {
      if (up == null) {
        if (at - t > 700) break;
        continue;
      }
      down ??= t;
      fell = t;
      continue;
    }
    if (!f.alive || f.spectating || !identified) continue;
    if (fell != null) {
      if (
        down - fell < 500 ||
        fell - t > 1200 ||
        at - fell < 3550 ||
        alive < 3 ||
        !armed ||
        last - up < 700
      )
        return null;
      return up;
    }
    if (!(f.health > 0)) continue;
    if (last == null && at - t > 900) return null;
    last ??= t;
    up = t;
    alive++;
    if (f.ammo > 0 || f.shooting) armed = true;
  }
  return null;
}

export function revivedBefore(players, team, agent, at) {
  let found = null;
  for (const s of players) {
    if (
      !s.team ||
      s.team === team ||
      s.isCoach ||
      s.isOb ||
      s.differentMatch ||
      s.repeatOf ||
      !aligned(s)
    )
      continue;
    const restored = recovery(s, agent, at);
    if (restored == null) continue;
    if (found) return null;
    found = { room: s.roomId, at: Math.round(restored) };
  }
  return found;
}
