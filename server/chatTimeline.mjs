// A room has a single shared feed even with several control windows. Avoid a
// thundering herd on reconnect and give the two rooms actually on air priority.
// The fallback returns at most ten recent messages, including duplicates.
// Slow down idle rooms and reserve request slots for infrequent sources.
export function historyDelay(focused, fresh) {
  if (focused) return fresh >= 9 ? 2350 : fresh >= 4 ? 3150 : fresh > 0 ? 4200 : 5600;
  return fresh >= 9 ? 11800 : fresh > 0 ? 15700 : 22000;
}

function nextHistoryRoom(jobs, streak) {
  if (streak >= 2) {
    for (const room of jobs) if (!room.focused.size) return room;
  }
  for (const room of jobs) if (room.focused.size) return room;
  return jobs.values().next().value;
}

export class HistoryQueue {
  streak = 0;
  jobs = new Set();
  enqueue(room) {
    this.jobs.add(room);
    if (!this.timer) this.tick();
  }
  tick() {
    this.timer = null;
    const room = nextHistoryRoom(this.jobs, this.streak);
    if (!room) return;
    this.jobs.delete(room);
    this.streak = room.focused.size ? this.streak + 1 : 0;
    this.timer = setTimeout(() => this.tick(), 720);
    this.timer.unref();
    room.pollHistory();
  }
  cancel(room) {
    this.jobs.delete(room);
  }
}

export function historyLine(row) {
  const stamp = String(row?.timeline || '');
  const ts = Date.parse(stamp.replace(' ', 'T') + '+08:00');
  return { text: row?.text, user: row?.nickname, id: row?.id_str, ts };
}

export function liveLine(info, now = Date.now()) {
  let extra;
  try {
    extra = JSON.parse(info[0]?.[15]?.extra || '{}');
  } catch {}
  const stamp = Number(info[0]?.[4]);
  const ts = stamp > 1e12 ? stamp : stamp > 1e9 ? stamp * 1000 : now;
  return { text: info[1], user: info[2]?.[1], id: extra?.id_str, ts };
}

export class ChatTimeline {
  seen = new Map();
  constructor(roomId, start = Date.now()) {
    this.roomId = roomId;
    this.start = start;
  }
  accept(line, source, now = Date.now()) {
    const text = String(line.text || '').trim();
    const user = String(line.user || '观众');
    const ts = line.ts;
    if (
      !text ||
      !Number.isFinite(ts) ||
      ts < Math.max(this.start - 9000, now - 25000) ||
      ts > now + 3000
    )
      return null;
    const key = user + '\n' + text + '\n' + Math.floor(ts / 1000);
    const id = line.id && line.id !== '0' ? 'id:' + line.id : null;
    const prior = this.seen.get(key);
    if ((id && this.seen.has(id)) || (prior && (!id || !prior.id || prior.source !== source)))
      return null;
    if (id) this.seen.set(id, true);
    this.seen.set(key, { id, source });
    while (this.seen.size > 1600) this.seen.delete(this.seen.keys().next().value);
    const messageId = id && /^\d{1,35}$/.test(line.id) ? String(line.id) : undefined;
    return {
      type: 'danmaku',
      roomId: this.roomId,
      text: text.slice(0, 160),
      user: user.slice(0, 32),
      ts,
      source,
      messageId,
    };
  }
}
