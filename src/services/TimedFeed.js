import { timeForOverlay } from '../media/clock.js';

// A Douyin picture keeps the player's Bilibili ID for cuts and statistics.
// Use the actual transport for chat, including during a roster refresh.
export function chatRoomIds(players, stats) {
  return players.filter(p => (stats[p.roomId]?.platform || p.platform) !== 'douyin').map(p => p.roomId);
}

// Keep pending chat for all warm cameras. Only the current room is drained.
// A burst yields two recent lines, never a backlog of invisible messages.
export class TimedFeed {
  rooms = new Map();
  seen = new Set();
  receive(message, now = Date.now()) {
    const { type, roomId, user, text, ts, messageId } = message;
    if (
      type !== 'danmaku' ||
      !Number.isSafeInteger(roomId) ||
      roomId <= 0 ||
      !Number.isFinite(ts) ||
      ts < now - 30000 ||
      ts > now + 3000 ||
      typeof text !== 'string' ||
      !text.trim()
    )
      return;
    const key = roomId + ':' + (messageId || JSON.stringify([ts, user, text]));
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (this.seen.size > 1600) this.seen.delete(this.seen.values().next().value);
    if (!this.rooms.has(roomId)) {
      if (this.rooms.size >= 12) this.rooms.delete(this.rooms.keys().next().value);
      this.rooms.set(roomId, []);
    }
    const room = this.rooms.get(roomId);
    room.push({ roomId, ts, key, text: text.slice(0, 160), user: String(user || '观众').slice(0, 24) });
    if (room.length > 256) room.shift();
  }
  visible(id, entry, delaySec, now = Date.now()) {
    const rows = this.rooms.get(id);
    if (!rows) return [];
    const fresh = [];
    for (let i = rows.length - 1; i >= 0; i--) {
      const age = now - timeForOverlay(rows[i], entry, delaySec);
      if (age > 4500) rows.splice(i, 1);
      else if (age >= 0 && fresh.length < 2) fresh.unshift(rows[i]);
    }
    return fresh;
  }
}
