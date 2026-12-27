// The media playhead can lead the picture by several frames. Retain only
// timing for the visible player. A callback may describe the *next* vsync,
// so keep the previous frame until its successor is due.
const visible = video =>
  !globalThis.document?.hidden && !video.paused && !video.seeking && video.readyState >= 2;

// WebKit can answer the first request after a cut with the last frame
// queued when the tile left the screen. The playhead can meanwhile be in
// a different buffered range. Take a lower bound only on entry, never
// follow the moving playhead: genuine decoder lag must stay measurable.
function entryFloor(video) {
  const time = video.currentTime;
  const ranges = video.buffered;
  if (Number.isFinite(time) && ranges) {
    for (let i = ranges.length - 1; i >= 0; i--) {
      const start = ranges.start(i);
      if (start <= time && time <= ranges.end(i)) return Math.max(start - 0.15, time - 1);
    }
  }
  return -Infinity;
}

export class PresentedFrames {
  constructor(clock = () => performance.now()) {
    this.clock = clock;
  }

  watch(player) {
    const video = player?.video;
    if (!video?.requestVideoFrameCallback) return;
    const scope = (this.scope = { player });
    let callback;
    const clear = () => {
      scope.latest = scope.previous = null;
    };
    let floor = null;
    let serial = player.serial,
      relay = player.meta?.relayId,
      dts = player.meta?.firstDts;
    let invalidated = false;
    const seeking = () => {
      invalidated = true;
      clear();
    };
    const frame = (_time, meta) => {
      if (this.scope !== scope) return;
      const clock = player.meta;
      // A callback requested before a seek or source replacement must
      // never acquire the new clock merely because it ran after the change.
      const current =
        !invalidated &&
        serial === player.serial &&
        relay === clock?.relayId &&
        dts === clock?.firstDts &&
        visible(video);
      if (!current) floor = null;
      else floor ??= entryFloor(video);
      const valid = current && Number.isFinite(meta.mediaTime) && meta.mediaTime >= floor;
      if (clock && valid) {
        const { firstDts, relayId } = clock;
        const mediaMs = Math.round(firstDts + meta.mediaTime * 1000);
        // Some WebKit builds report expectedDisplayTime in another epoch
        // (including large negative values). Never mix it with page time.
        const time = this.clock();
        const expected = meta.expectedDisplayTime;
        const due =
          Number.isFinite(expected) && expected >= 0 && Math.abs(expected - time) <= 150
            ? expected
            : time;
        if (Number.isSafeInteger(mediaMs) && relayId) {
          scope.previous = scope.latest;
          scope.latest = { due, mediaMs, relayId, serial: player.serial, firstDts };
        } else clear();
      } else clear();
      invalidated = false;
      serial = player.serial;
      relay = clock?.relayId;
      dts = clock?.firstDts;
      callback = video.requestVideoFrameCallback(frame);
    };
    video.addEventListener('seeking', seeking);
    callback = video.requestVideoFrameCallback(frame);
    return () => {
      if (this.scope === scope) this.scope = null;
      video.removeEventListener('seeking', seeking);
      video.cancelVideoFrameCallback?.(callback);
    };
  }

  position(player, now = this.clock()) {
    const video = player?.video;
    if (!video || !visible(video) || player.manual) return null;
    if (!video.requestVideoFrameCallback) return player.position();
    const scope = this.scope;
    if (scope?.player !== player) return null;
    const row = scope.latest?.due <= now ? scope.latest : scope.previous;
    if (
      !row ||
      now < row.due ||
      now - row.due > 120 ||
      row.serial !== player.serial ||
      row.relayId !== player.meta?.relayId ||
      row.firstDts !== player.meta.firstDts
    )
      return null;
    return { relayId: row.relayId, mediaMs: row.mediaMs };
  }
}

export function videoSkew(video, entry, now) {
  if (
    !video?.relayId ||
    video.relayId !== entry?.relayId ||
    !Number.isFinite(entry.originMs) ||
    !Number.isFinite(entry.syncTargetLagSec) ||
    !Number.isFinite(video.mediaMs)
  )
    return null;
  return Math.round(now - entry.originMs - video.mediaMs - entry.syncTargetLagSec * 1000);
}
