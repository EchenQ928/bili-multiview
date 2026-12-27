import { atTime } from './samples.mjs';
import { pendingRelay } from './generation.mjs';
import { identifyAgents } from './agents.mjs';
import { tactics } from './tactics.mjs';

// Deliberately narrow, late-bound projection. Do not serialize prediction
// candidates, room clocks from a previous relay or unpresented observations.
function presented(t) {
  if (!t?.hudVisible || t.embeddedReplay) return null;
  const {
    ts,
    gamePhase,
    alive,
    spectating,
    shop,
    carryingSpike,
    spikeCarrier,
    spikePlanted,
    objective,
    objectiveConfirmed,
    notice,
  } = t;
  return {
    ts,
    hudVisible: true,
    observedAgent: spectating ? t.observedAgent : undefined,
    gamePhase,
    alive,
    spectating,
    shop,
    carryingSpike,
    spikeCarrier,
    spikePlanted,
    objective,
    objectiveConfirmed,
    notice,
  };
}

function event({ ts, team, roomId, killer, victim, confirmed, views, roster }) {
  return { ts, team, roomId, killer, victim, confirmed, views, roster };
}

export function broadcastState(hub, now, analysis) {
  const viewerTime = hub.viewerTime(now);
  const { players, different, repeats } = analysis;
  const slots = [];
  for (const s of hub.squad.values()) {
    const buffer = hub.pool.find(s.roomId, s.qn)?.buffer;
    const stale = pendingRelay(s, buffer);
    const lateCamera = hub.sync?.waiting(s) || undefined;
    slots.push({
      lateCamera,
      relayPending: stale || undefined,
      roomId: s.roomId,
      team: s.team,
      isCoach: s.isCoach || undefined,
      repeatOf: repeats.get(s.roomId),
      differentMatch: different.has(s.roomId) || undefined,
      relayId: buffer?.id,
      originMs: buffer?.originMs,
      syncSource: stale ? 'calibrating' : s.syncSource,
      leadMs: stale ? 0 : s.leadMs,
      syncTargetLagSec: hub.delaySec + (stale ? 0 : s.leadMs) / 1000,
      telemetry: stale || lateCamera || s.isCoach ? null : atTime(s, viewerTime),
    });
  }
  const squad = identifyAgents(slots);
  for (const slot of squad) slot.telemetry = presented(slot.telemetry);
  const { teams, home, away, homeAgents, awayAgents, sources, objective, kills, broadcasts } = tactics(
    players,
    viewerTime,
    hub.matchTeams,
  );
  return {
    enabled: hub.enabled,
    viewerTime,
    serverTime: now,
    roundNumber: hub.match.round,
    matchPhase: hub.match.phase,
    squad,
    tactics: {
      teams,
      home,
      away,
      homeAgents,
      awayAgents,
      sources,
      objective: objective
        ? {
            team: objective.team,
            actor: !!objective.actor,
            witnessed: !!objective.witnessed,
            kind: objective.kind,
          }
        : null,
      kills: kills.map(event),
      broadcasts: broadcasts.map(event),
    },
    currentDirectedRoomId: hub.currentDirectedRoomId,
    manual: hub.manual,
  };
}
