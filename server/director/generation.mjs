// A room keeps its analysis token across upstream reconnects. Until
// the decoder acknowledges a new header, never use the old clock for it.
export function pendingRelay(room, buffer) {
  return !!(room.relayId && buffer?.id && room.relayId !== buffer.id);
}

// Most ticks require no extra allocation. Keep the desk's full roster
// intact so the reconnecting player can still be watched manually.
export function confirmedSources(squad, pool) {
  let confirmed = squad;
  for (const room of squad.values()) {
    if (!pendingRelay(room, pool.find(room.roomId, room.qn)?.buffer)) continue;
    if (confirmed === squad) confirmed = new Map(squad);
    confirmed.delete(room.roomId);
  }
  return confirmed;
}
