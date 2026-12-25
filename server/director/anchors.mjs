import { median } from './samples.mjs';

// A deployed spike hides the round clock. Team voice chat may be completely
// different on opposing teams. Shared changes in HUD state can still bridge
// the two teams, without comparing map coordinates or either team's audio.
export function hudChanges(s, home, now) {
  const landmarks = new Map();
  let previous = null,
    feedTime = null,
    spike = null;
  const seen = new Set(),
    pending = new Map();
  const left = s.team === home;
  for (const f of s.frames) {
    if (f.ts > now) break;
    if (now - f.ts > 36500) continue;
    if (f.embeddedReplay || f.gamePhase === 'buy_phase' || f.gamePhase === 'post_round') {
      landmarks.clear();
      seen.clear();
      pending.clear();
      previous = feedTime = spike = null;
      continue;
    }
    if (!f.hudVisible || f.gamePhase !== 'live' || f.shop) continue;
    if (f.spikePlanted && previous) {
      if (
        previous.spikePlanted === false &&
        Number.isFinite(previous.clockSec) &&
        f.ts - previous.ts <= 650
      ) {
        spike = (previous.ts + f.ts) / 2;
      } else if (previous.spikePlanted && spike != null && f.ts - spike < 1100) {
        landmarks.set('spike', spike);
      }
    } else spike = null;
    previous = f;
    if (!f.feedFresh || !Array.isArray(f.feed)) continue;
    for (const row of f.feed) {
      if (!row.victim || typeof row.ally !== 'boolean') continue;
      const side = row.ally === left ? 'home' : 'away';
      const key = side + '/' + row.victim;
      // A row already on screen when we joined has no reliable onset.
      // Remember even an incomplete read of a victim to avoid stale votes.
      if (!seen.has(key)) {
        seen.add(key);
        if (feedTime != null && f.ts > feedTime && f.ts - feedTime <= 950 && row.killer) {
          pending.set(key, { killer: row.killer, at: (feedTime + f.ts) / 2, observed: f.ts });
        }
      } else {
        const candidate = pending.get(key);
        if (
          candidate &&
          row.killer === candidate.killer &&
          f.ts > candidate.observed &&
          f.ts - candidate.observed <= 1550
        ) {
          landmarks.set(key + '/' + row.killer, candidate.at);
        }
      }
    }
    feedTime = f.ts;
  }
  return landmarks;
}

export function hudOffset(first, second, now, prior = null) {
  const votes = [];
  for (const [key, ts] of first) {
    const other = second.get(key);
    if (other == null || Math.abs(other - ts) > 18000 || now - Math.max(ts, other) > 24500) continue;
    // Two rows appearing in a single UI update count as one timing cue.
    if (votes.some(p => Math.abs(p.a - ts) < 450 || Math.abs(p.b - other) < 450)) continue;
    votes.push({ a: ts, b: other, offset: other - ts });
  }
  if (!votes.length) return null;
  const center = median(votes.map(p => p.offset));
  const valid = votes.filter(p => Math.abs(p.offset - center) <= 320);
  if (!valid.length || valid.length <= votes.length / 2) return null;
  const delta = Math.round(median(valid.map(v => v.offset)));
  if (valid.length === 1) {
    // A lone change can keep an existing reference alive, never establish
    // one. Hold the prior to avoid shifting a voice-locked room by a frame.
    if (!Number.isFinite(prior) || Math.abs(delta - prior) > 480) return null;
    return { delta: prior, weight: 0.45, confidence: 0.46 };
  }
  if (Number.isFinite(prior) && Math.abs(delta - prior) > 850) return null;
  return { delta, weight: 0.9, confidence: 0.64 };
}
