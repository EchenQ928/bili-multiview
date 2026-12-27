// One output at a time. Until the selected track is audible (including after
// a team change), fall back to the player currently visible on screen.
export function mixPlan({ main, wanted, volume, muted, active }) {
  const silent = muted || !main || !volume;
  const bus = !!wanted && wanted === active;
  return {
    native: main && !bus ? { [main]: { gain: 1 } } : {},
    master: volume,
    silent,
    volume: bus && !silent ? volume : 0,
  };
}
const number = value => (Number.isFinite(value) ? value : null);
// Positive means the commentary clock is ahead of the image. Only compare
// paired, still-current FLV generations on the same match timeline.
export function audioVideoSkew(video, sound, main, entries) {
  const clock = (stamp, entry) => {
    if (
      !stamp?.relayId ||
      stamp.relayId !== entry?.relayId ||
      entry.differentMatch ||
      !Number.isFinite(stamp.mediaMs) ||
      !Number.isFinite(entry.originMs) ||
      !Number.isFinite(entry.leadMs) ||
      !['audio', 'clock', 'hud'].includes(entry.syncSource)
    )
      return null;
    return number(stamp.mediaMs + entry.originMs + entry.leadMs);
  };
  const a = clock(sound, entries[sound?.roomId]),
    v = clock(video, entries[main]);
  return a == null || v == null ? null : Math.round(a - v);
}
