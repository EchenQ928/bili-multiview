// Match one agent per player and team. Optimize the full lineup so a close
// second on one POV doesn't prevent a clear match on another. A missing
// portrait is preferable to forcing a weak assignment to fill five slots.
function teamAssignments(roster) {
  const byAgent = new Map();
  for (const [index, s] of roster.entries()) {
    const t = s.telemetry || {};
    const candidates = new Map();
    if (!t.spectating) {
      for (const [name, confidence] of Object.entries(t.agentCandidates || {})) {
        if (Number.isFinite(confidence) && confidence >= 0.36) candidates.set(name, confidence);
      }
    }
    if (t.detectedAgent)
      candidates.set(
        t.detectedAgent,
        Math.max(candidates.get(t.detectedAgent) || 0, t.detectedAgentConf || 0.36) + 0.12,
      );
    const best = Math.max(0, ...candidates.values());
    for (const [name, confidence] of candidates) {
      if (t.allyAgents?.length === 5 && !t.allyAgents.includes(name)) continue;
      if (confidence < best - 0.26 || (confidence < best && confidence < 0.42)) continue;
      if (!byAgent.has(name)) byAgent.set(name, []);
      byAgent.get(name).push({ index, name, weight: confidence - 0.34 });
    }
  }
  // At most 2^10 player subsets for custom groups, normally 2^5.
  let states = new Map([[0, { total: 0, assignments: [] }]]);
  for (const options of byAgent.values()) {
    const next = new Map(states);
    for (const { index, name, weight } of options) {
      const bit = 1 << index;
      for (const [used, state] of states) {
        if (used & bit) continue;
        const total = state.total + weight;
        const key = used | bit;
        if ((next.get(key)?.total || 0) >= total) continue;
        next.set(key, { total, assignments: [...state.assignments, [roster[index], name]] });
      }
    }
    states = next;
  }
  return [...states.values()].reduce((best, v) => (v.total > best.total ? v : best)).assignments;
}

export function identifyAgents(entries) {
  const groups = new Map();
  for (const s of entries) {
    if (s.isCoach || s.isOb || s.repeatOf || s.differentMatch) continue;
    if (!groups.has(s.team)) groups.set(s.team, []);
    groups.get(s.team).push(s);
  }
  const assignments = new Map();
  for (const roster of groups.values()) {
    for (const [s, name] of teamAssignments(roster)) assignments.set(s.roomId, name);
  }
  return entries.map(s => ({ ...s, detectedAgent: assignments.get(s.roomId) || undefined }));
}
