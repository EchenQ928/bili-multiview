import { bufferedWindow, clockOrigin } from './clock.js';

// Seeking a playing FLV can stop its playhead while the decoder refills.
// Only learn this cost from the same muted, off-air media element.
function measuring(player) {
  return (
    player.video.muted &&
    !player.video.paused &&
    !player.manual &&
    !player.settings.visible &&
    !player.settings.audible &&
    !globalThis.document?.hidden
  );
}

export function rememberCutSeek(player, position, now) {
  if (player.cutClock) player.cutClock.seek = measuring(player) ? { position, at: now } : null;
}

function measureSeek(clock, player, now) {
  const video = player.video;
  const elapsed = now - clock.seek.at;
  const advanced = (video.currentTime - clock.seek.position) * 1000;
  if (elapsed > 750 || !measuring(player)) clock.seek = null;
  else if (elapsed >= 150 && !video.seeking && video.readyState >= 2 && advanced > 15) {
    const cost = elapsed - advanced;
    if (cost >= -25 && cost <= 300) {
      clock.cost = Math.min(0.12, Math.max(0, cost / 1000));
      clock.measured = now;
    }
    clock.seek = null;
  }
}

// The synchronizer moves a locked source in steps of up to 220 ms. One
// such step is inside the normal cut tolerance, but the next one may put
// an already visible picture almost half a second off. Observe the actual
// playout target instead of the raw source offset.
export function observeCutClock(player, entry, origin, now) {
  if (!Number.isFinite(origin) || !Number.isFinite(entry?.syncTargetLagSec)) {
    player.cutClock = null;
    return false;
  }
  const target = origin + entry.syncTargetLagSec * 1000;
  const clock = player.cutClock;
  if (!clock || clock.relay !== entry.relayId || now < clock.at || now - clock.at > 1800) {
    player.cutClock = { relay: entry.relayId, at: now, target, since: -Infinity, moved: -Infinity };
    return false;
  }
  if (clock.seek) measureSeek(clock, player, now);
  const advance = clock.target - target;
  const step = Math.abs(advance);
  if (step >= 140) {
    // Two consecutive decreases in delay can leave the decoder behind
    // again as soon as it lands. Split the difference between stopping
    // here and one more step. Never project a reversal or a large jump.
    const forward = advance > 0 && step <= 240;
    clock.headroom =
      forward && clock.advance && now - clock.moved <= 1250
        ? Math.min(100, advance / 2, clock.advance / 2) / 1000
        : 0;
    clock.advance = forward ? advance : 0;
    if (now - clock.moved >= 900) clock.since = now;
    clock.moved = now;
    clock.step = step;
  }
  clock.target = target;
  clock.at = now;
  // Never postpone a shot indefinitely if the reference keeps moving.
  return now - clock.moved < 900 && now - clock.since < 1250;
}

// A ready flag may predate the new clock in the very snapshot requesting
// this shot. Check the actual playhead just before switching. Never seek
// the current picture, an audible player, or a manual view here.
export function readyForCut(player, entry = player?.settings?.entry, now = Date.now()) {
  if (
    !player?.state.ready ||
    player.disposed ||
    player.manual ||
    entry?.lateCamera ||
    entry?.relayPending ||
    entry?.differentMatch ||
    entry?.telemetry?.embeddedReplay
  )
    return false;
  const v = player.video;
  if (v.paused || v.seeking || v.readyState < 2) return false;
  const origin = clockOrigin(player.meta, entry);
  if (
    !Number.isFinite(origin) ||
    !Number.isFinite(entry.syncTargetLagSec) ||
    !['clock', 'audio', 'hud'].includes(entry.syncSource)
  ) {
    // HLS has no relay timestamp. A replaced FLV must wait for its header.
    return !(player.meta?.relayId && entry?.relayId && player.meta.relayId !== entry.relayId);
  }
  if (globalThis.document?.hidden || player.settings.visible || player.settings.audible) return true;
  const target = (now - origin) / 1000 - entry.syncTargetLagSec;
  const moving = observeCutClock(player, entry, origin, now);
  const error = Math.abs(target - v.currentTime);
  if (!Number.isFinite(error)) return false;
  if (error < 0.28) return !moving || error < 0.085;
  // A first 220 ms step plus ordinary decoder lag can just cross 280 ms.
  // Do not spend the seek cooldown on that intermediate position.
  const clock = player.cutClock;
  if (moving && clock.moved === clock.since && clock.step <= 240 && error < 0.38) return false;
  if (!v.muted || now - player.lastCorrection < 1200) return false;
  const range = bufferedWindow(v);
  const cost = clock.measured != null && now - clock.measured < 30000 ? clock.cost : 0;
  const headroom = now - clock.moved < 600 ? clock.headroom : 0;
  const seek = target > v.currentTime ? target + cost + headroom : target;
  if (!range || target - range.start <= 0.35 || range.end - seek <= 0.75) return false;
  // Only the camera actually requested by the director gets an expedited
  // correction. The next normal player poll must confirm readiness.
  try {
    v.currentTime = seek;
  } catch {
    return false;
  }
  rememberCutSeek(player, seek, now);
  player.lastCorrection = player.lastWait = now;
  player.skewSince = 0;
  player.update({ ready: false });
  return false;
}
