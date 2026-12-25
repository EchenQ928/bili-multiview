// Pressure comes from the foreground decoder and audio scheduler. A switch
// resets per-stream deltas; cumulative values from another room do not count.
const nonnegative = n => (Number.isSafeInteger(n) && n >= 0 ? n : null);
const increase = (now, before) => (now != null && before != null ? Math.max(0, now - before) : 0);
export class PlaybackLoad {
  level = 0;
  recent = [];
  lastActivity = 0;
  changedAt = 0;

  change(level, now) {
    if (this.level === level) return;
    this.level = level;
    this.changedAt = now;
    if (!level) {
      this.recent = [];
    }
  }
  observe(m, now) {
    if (!Number.isSafeInteger(m.main) || m.main <= 0 || m.hidden) return;
    const last = this.last;
    if (last && now - last.at < 480) return;
    const next = {
      at: now,
      id: m.main,
      stalls: nonnegative(m.stalls),
      drops: nonnegative(m.dropped),
      sound: m.sound,
      gaps: nonnegative(m.gaps),
    };
    this.last = next;
    const continuous = last && now - last.at <= 2350;
    const same = continuous && last.id === next.id;
    const audio = continuous && !m.silent && next.sound && next.sound === last.sound;
    const drops = same ? increase(next.drops, last.drops) : 0;
    const stalls = same ? increase(next.stalls, last.stalls) : 0;
    const gaps = audio ? increase(next.gaps, last.gaps) : 0;
    const heavy = drops >= Math.max(5, Math.round((m.fps || 30) * 0.14));
    const failed = !!(stalls || gaps || heavy);
    this.recent = this.recent.filter(t => now - t <= 6500);
    if (failed) {
      this.recent.push(now);
      this.lastActivity = now;
      if (!this.level && (gaps || stalls || this.recent.length >= 2)) this.change(1, now);
      else if (this.level === 1 && this.recent.length >= 3 && now - this.changedAt >= 2250)
        this.change(2, now);
    }
    this.recover(now);
  }
  recover(now) {
    if (!this.level) return;
    if (!this.last || now - this.last.at > 22000) {
      this.change(0, now);
      return;
    }
    if (now - Math.max(this.lastActivity, this.changedAt) >= (this.level === 2 ? 12500 : 17000)) {
      this.change(this.level - 1, now);
      this.recent = [];
    }
  }
}

export function protectPicture(room, primary) {
  if (room.isCoach || room.isOb || primary.has(room.roomId)) return true;
  const frame = room.frames.at(-1);
  if (
    !frame ||
    !frame.hudVisible ||
    frame.gamePhase !== 'live' ||
    frame.embeddedReplay ||
    frame.objective ||
    frame.minimap?.selfImminent ||
    frame.enemyInSight ||
    frame.takingDamage ||
    frame.shooting ||
    frame.killBanner ||
    frame.selfKillByFeed ||
    (frame.spikeBeatMs > 0 && frame.spikeBeatMs < 600) ||
    frame.aliveAllies?.length <= 2 ||
    frame.aliveEnemies?.length <= 2
  )
    return true;
  return false;
}
