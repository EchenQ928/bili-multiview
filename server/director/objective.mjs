import { atTime, median } from './samples.mjs';

const current = f => f?.gamePhase === 'live' && f.hudVisible && !f.shop && !f.embeddedReplay;
const personal = f => current(f) && f.alive && !f.spectating && f.objectiveConfirmed;
const action = f => f.objective || (f.notice === 'plantAlly' ? 'ally' : null);
const observed = (r, when) => r.frames.filter(f => f.ts + (r.leadMs || 0) <= when);
const unique = items => {
  const values = new Set(items.filter(Boolean));
  return values.size === 1 ? [...values][0] : null;
};
const siteOf = f => f?.zone?.match(/^([ABC]区)\s*部署区$/)?.[1];

// A teammate can be halfway across the map while seeing the same bar.
// Only the deployer or defuser can localize the spike by their zone text.
function actor(room, frame) {
  if (!room || !personal(frame) || !['plant', 'defuse'].includes(frame.objective)) return null;
  const last = room.frames.findLast(
    f => f.ts <= frame.ts && frame.ts - f.ts < 1600 && current(f) && f.alive && !f.spectating && f.zone,
  );
  return {
    roomId: room.roomId,
    team: room.team,
    name: room.uname,
    agent: frame.detectedAgent || null,
    site: siteOf(last) || null,
  };
}

function oneActor(pairs) {
  const valid = pairs.filter(Boolean);
  return valid.length && unique(valid.map(a => a.roomId)) ? valid[0] : null;
}

function activeBar(rows, kind) {
  const mine = rows.filter(({ f }) => personal(f) && f.objective === kind);
  const other =
    kind === 'plant'
      ? rows.filter(({ f }) => action(f) === 'ally' && Number.isFinite(f.objectiveProgress))
      : [];
  if (!mine.length && !other.length) return null;
  const trusted = mine.length ? mine : other;
  const who = oneActor(mine.map(({ s, f }) => actor(s, f)));
  const values = trusted.map(({ f }) => f.objectiveProgress).filter(Number.isFinite);
  return {
    kind,
    actor: who,
    site: who?.site || null,
    team: unique(trusted.map(({ s }) => s.team)),
    progress: values.length ? Math.round(median(values) * 100) / 100 : null,
  };
}

export function spikeState(players, viewerTime, history = players) {
  const active = s => !s.isCoach && !s.isOb && !s.differentMatch;
  const rows = players
    .filter(active)
    .map(s => ({ s, f: atTime(s, viewerTime) }))
    .filter(({ s, f }) => current(f) && viewerTime - f.ts - (s.leadMs || 0) < 1450);
  const visible = rows.filter(({ f }) => f.spikePlanted);
  if (!visible.length) return activeBar(rows, 'plant');
  const first = Math.min(
    ...visible.map(({ s, f }) => f.ts + (s.leadMs || 0) - Math.max(0, f.spikeElapsedSec || 0) * 1000),
  );
  const prior = [];
  let witnessed = false;
  const teams = [];
  for (const s of history.filter(active)) {
    const before = observed(s, viewerTime).filter(
      f =>
        current(f) &&
        !f.spikePlanted &&
        Math.abs(f.ts + (s.leadMs || 0) - first) < 1450 &&
        action(f) &&
        f.objectiveProgress >= 0.65,
    );
    const last = before.at(-1);
    if (!last) continue;
    if (last.notice === 'plantAlly' || (personal(last) && last.objective === 'plant')) {
      witnessed = true;
      teams.push(s.team);
      prior.push(actor(s, last));
    }
  }
  const deployed = oneActor(prior);
  const defuse = activeBar(visible, 'defuse');
  // The calibrated minimap can show the planted glyph even when the
  // deployer isn't streaming. The detector requires two fresh observations.
  const radar = [];
  for (const s of history.filter(active)) {
    // A deployed spike cannot move. Keep its site through temporary visual
    // occlusions, but only for the current deployment. Never carry a pixel.
    const marker = s.frames.findLast(
      f =>
        f.ts + (s.leadMs || 0) <= viewerTime &&
        f.ts + (s.leadMs || 0) >= first - 750 &&
        current(f) &&
        f.spikePlanted &&
        f.alive &&
        !f.spectating &&
        f.minimap?.spikeMarker?.kind === 'planted' &&
        /^[ABC]$/.test(f.minimap.spikeMarker.site),
    );
    if (marker) radar.push(marker.minimap.spikeMarker.site + '区');
  }
  const site = unique([deployed?.site, defuse?.site, ...radar]);
  const beatMs = unique(visible.map(({ f }) => f.spikeBeatMs).filter(v => [1000, 500, 250].includes(v)));
  return {
    kind: defuse ? 'defuse' : 'planted',
    site,
    beatMs,
    actor: defuse ? defuse.actor : deployed,
    team: defuse ? defuse.team : unique(teams),
    progress: defuse?.progress ?? null,
    elapsed: Math.max(0, Math.floor((viewerTime - first) / 1000)),
    witnessed,
  };
}

// A sustained personal progress bar can warrant an earlier cut. Require
// consecutive increasing readings from the actual subject of the shot.
export function objectiveRun(frames, at, horizon) {
  let previous;
  for (const f of frames) {
    if (f.ts < at - 750) continue;
    if (f.ts > at + Math.min(1900, horizon)) break;
    if (!personal(f) || !f.objective || !Number.isFinite(f.objectiveProgress)) {
      previous = null;
      continue;
    }
    if (
      previous &&
      f.ts >= at &&
      f.objective === previous.objective &&
      f.ts - previous.ts <= 800 &&
      f.objectiveProgress > previous.objectiveProgress + 0.016 &&
      f.objectiveProgress < previous.objectiveProgress + 0.33
    )
      return f.objective;
    previous = f;
  }
  return null;
}
