export function bufferedWindow(video, includePlaylist = false) {
  const ranges = video.buffered;
  if (!ranges?.length) return null;
  const last = ranges.length - 1;
  let first = last;
  while (first && ranges.start(first) - ranges.end(first - 1) < 0.14) first--;
  let start = ranges.start(first),
    end = ranges.end(last);
  // WebKit may buffer only a few seconds when native HLS is paused even
  // though a longer part of the playlist is seekable on the local proxy.
  const seekable = includePlaylist && video.seekable;
  if (seekable?.length) {
    const a = seekable.start(seekable.length - 1),
      b = seekable.end(seekable.length - 1);
    if (Number.isFinite(a + b) && b >= start && a < end && b - end < 35) {
      start = Math.min(start, a);
      end = Math.max(end, b);
    }
  }
  return { start, end };
}

const bound = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// A freshly mounted stream accumulates the entire target delay off air. Once
// on air, correct gradually, without recurring visible/audible hard seeks.
export function playbackPlan({
  current,
  start,
  end,
  targetLag,
  mediaOrigin,
  now,
  visible,
  primed,
  initialLock,
  followVoice = false,
  precise = false,
  shortWindow = false,
  rejoin = false,
}) {
  const saved = Math.max(0, end - start);
  const delayed = targetLag > 0;
  const intended =
    delayed && mediaOrigin ? (now - mediaOrigin) / 1000 - targetLag : end - (targetLag || 1.6);
  const target = bound(intended, start + 0.08, Math.max(start + 0.08, end - 0.45));
  const error = target - current;
  const limited = delayed && intended < start - 0.65;
  const warm = !primed && delayed && ((!shortWindow && intended < start + 0.08) || saved < 0.75);
  const progress = delayed ? bound(1 + (intended - start - 0.08) / targetLag, 0, 1) : 1;
  if (warm) return { wait: true, progress, rate: 1, error };
  const hard =
    !primed ||
    ((!visible || initialLock || rejoin) && delayed && Math.abs(error) >= 0.8) ||
    current < start - 0.1 ||
    current > end + 1;
  // With a relay PTS origin, an 80 ms cold-start error would otherwise
  // remain audible for the entire match. HLS needs a wider tolerance.
  const fine = delayed && precise && mediaOrigin != null;
  const seek = hard && Math.abs(error) > (fine ? 0.035 : 0.14) && saved > 0.5;
  let rate = 1;
  if (delayed && Math.abs(error) > (fine ? 0.032 : 0.085)) {
    rate = bound(1 + error * (fine ? 0.135 : 0.064), 0.965, 1.035);
  }
  // The reference can move *during* a long shot. Only a silent picture
  // following independent commentary can safely converge faster. Taper
  // continuously into normal fine control without touching either PTS.
  if (
    followVoice &&
    visible &&
    fine &&
    primed &&
    !seek &&
    !limited &&
    target - start > 0.35 &&
    end - Math.max(target, current) > 0.75 &&
    Math.abs(error) > 0.115
  ) {
    const delta = 0.135 * Math.abs(error) + 0.25 * (Math.abs(error) - 0.115);
    rate = 1 + Math.sign(error) * Math.min(0.085, delta);
  }
  if (!delayed && error > 2) rate = 1.025;
  if (end - current < 0.35 && rate > 1) rate = 1;
  return { rate: seek ? 1 : rate, seek: seek ? target : null, error, limited, wait: false, progress: 1 };
}

// Media rate writes can flush WebKit's render queue. Ignore tiny variation
// while following a drift, but always release to normal speed immediately.
export function changeRate(current, rate, since) {
  const delta = Math.abs(current - rate);
  return delta > 0.002 && (rate === 1 || delta >= 0.012 || (since >= 700 && delta >= 0.004));
}

export function clockOrigin(meta, entry) {
  if (!entry?.originMs || !meta || entry.relayId !== meta.relayId) return null;
  return entry.originMs + meta.firstDts;
}

export function timeForOverlay(msg, entry, delaySec) {
  return msg.ts + (entry?.leadMs || 0) + (delaySec || 0) * 1000;
}
