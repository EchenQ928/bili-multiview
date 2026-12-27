import { bufferedWindow, clockOrigin } from './clock.js';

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
  if (Math.abs(target - v.currentTime) < 0.28) return true;
  if (!v.muted || now - player.lastCorrection < 1200) return false;
  const range = bufferedWindow(v);
  if (!range || target - range.start <= 0.35 || range.end - target <= 0.75) return false;
  // Only the camera actually requested by the director gets an expedited
  // correction. The next normal player poll must confirm readiness.
  try {
    v.currentTime = target;
  } catch {
    return false;
  }
  player.lastCorrection = player.lastWait = now;
  player.skewSince = 0;
  player.update({ ready: false });
  return false;
}
