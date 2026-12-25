import { median } from './samples.mjs';
import { hudChanges, hudOffset } from './anchors.mjs';
import { sameScore, scoreboardAt, rostersAt, sameRosters, layoutAt, sameLayout } from './cohort.mjs';

// The same game event appears at local arrival time t[i]. Solve for the
// relative t[i] values, then delay each source by max(t) - t[i].
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

function clockOrigin(entry, now) {
  const recent = entry.frames.filter(
    t =>
      now - t.ts < 5800 &&
      t.ts <= now + 200 &&
      Number.isFinite(t.clockSec) &&
      t.clockSec > 2 &&
      !t.spikePlanted,
  );
  const last = recent.at(-1);
  if (!last || now - last.ts > 2800 || last.gamePhase === 'unknown') return null;
  const phase = recent.filter(t => t.gamePhase === last.gamePhase);
  if (!phase.some(t => t.clockSec > last.clockSec)) return null;
  const ends = phase.map(t => t.ts + t.clockSec * 1000);
  const mid = median(ends);
  if (
    ends.length < 2 ||
    Math.abs(last.ts + last.clockSec * 1000 - mid) > 1250 ||
    median(ends.map(t => Math.abs(t - mid))) > 700
  )
    return null;
  return { end: mid, phase: last.gamePhase, at: last.ts };
}

// In four or more rooms the same delay can be measured on more than one
// route. If two other rooms agree on a conflicting lag, a single loud echo
// must not move the clocks of both endpoints. Abstain on split votes.
function checkedAudio(edges, now) {
  const neighbors = new Map();
  const add = (a, b, d, e) => {
    if (!neighbors.has(a)) neighbors.set(a, new Map());
    neighbors.get(a).set(b, { d, fresh: !e.pending && now - e.ts <= 4500 });
  };
  for (const e of edges) {
    add(e.a, e.b, e.delta, e);
    add(e.b, e.a, -e.delta, e);
  }
  return edges.filter(edge => {
    const { a, b, delta } = edge;
    const alternatives = [];
    let verified = 0;
    for (const [id, x] of neighbors.get(a)) {
      const y = neighbors.get(b).get(id);
      if (!y) continue;
      alternatives.push(x.d - y.d);
      if (x.fresh && y.fresh && Math.abs(x.d - y.d - delta) <= 55) verified++;
    }
    if (alternatives.length < 2) return true;
    const support = alternatives.filter(d => Math.abs(d - delta) < 85).length;
    const conflict = alternatives.some(
      d =>
        Math.abs(d - delta) > 110 &&
        alternatives.filter(v => Math.abs(v - d) <= 65).length > support + 1,
    );
    // At startup the acoustic window is short. Two other microphones
    // closing the same triangles permit an earlier lock. Do not let a
    // previously held value supply its own corroboration.
    if (!conflict && verified >= 2 && !edge.pending && now - edge.ts <= 4500) edge.verifiedAt = now;
    return !conflict;
  });
}

// Iterative weighted least squares on a small graph (at most 11 sources).
// An isolated room remains explicitly "calibrating".
export function solveOffsets(ids, edges) {
  const graph = new Map(ids.map(id => [id, []]));
  for (const { a, b, delta, weight, source, confidence } of edges) {
    if (!graph.has(a) || !graph.has(b) || !Number.isFinite(delta) || Math.abs(delta) > 18500) continue;
    graph.get(a).push({ id: b, delta: -delta, weight, source, confidence });
    graph.get(b).push({ id: a, delta, weight, source, confidence });
  }
  const result = new Map();
  for (const id of ids) {
    if (result.has(id) || !graph.get(id).length) continue;
    const offsets = new Map([[id, 0]]);
    for (const [i, value] of offsets) {
      for (const e of graph.get(i)) if (!offsets.has(e.id)) offsets.set(e.id, value - e.delta);
    }
    for (let k = 0; k < 24; k++) {
      for (const [i] of offsets) {
        let weight = 0,
          sum = 0;
        for (const e of graph.get(i)) {
          const estimate = offsets.get(e.id) + e.delta;
          const residual = Math.abs(estimate - offsets.get(i));
          const w = e.weight * (k < 4 ? 1 : Math.min(1, 480 / Math.max(1, residual)));
          sum += w * estimate;
          weight += w;
        }
        offsets.set(i, sum / weight);
      }
    }
    const slowest = Math.max(...offsets.values());
    for (const [i, value] of offsets) {
      const best = graph.get(i).reduce((a, b) => (a.weight > b.weight ? a : b));
      result.set(i, {
        leadMs: clamp(Math.round(slowest - value), 0, 18000),
        source: best.source,
        confidence: best.confidence,
        group: id,
        count: offsets.size,
      });
    }
  }
  return result;
}

// A room hears its own microphone directly and its teammates through
// voice chat. When speakers change, the winning peak can move hundreds of
// milliseconds even on an uninterrupted media clock. Successive matches
// share up to 24 seconds of data, so they are not independent votes.
function speechPeak(previous, raw, now) {
  const gap = previous ? Math.abs(raw - previous.mediaDelta) : 0;
  // A repeatedly observed second lag that always reverted is evidence
  // of a direct microphone vs. voice-chat delay. Count separate turns,
  // never the number of overlapping FFT samples within a turn.
  let alternate = previous?.alternate;
  if (alternate && now - alternate.at > 120000) alternate = null;
  if (previous && gap > 85) {
    const last = previous.pending;
    const pending =
      last && now - previous.ts < 5500 && Math.abs(raw - last.peak) <= 55
        ? { peak: raw, since: last.since, count: last.count + 1 }
        : { peak: raw, since: now, count: 1 };
    const locked =
      (previous.seen >= 5 && previous.acceptedAt - previous.since >= 7500) ||
      (previous.seen >= 3 &&
        previous.verifiedAt != null &&
        previous.acceptedAt - previous.verifiedAt < 5500);
    const recurring = alternate?.repeated && Math.abs(raw - alternate.peak) <= 55;
    const holdMs = locked ? (gap >= 850 ? 4100 : recurring ? 48000 : 24000) : 0;
    if (
      previous.seen >= 3 &&
      (pending.count < 2 || now - pending.since < holdMs) &&
      now - previous.acceptedAt <= Math.max(5300, holdMs + 3200)
    ) {
      const { mediaDelta, history, seen, since, acceptedAt } = previous;
      return {
        mediaDelta,
        history,
        seen,
        since,
        acceptedAt,
        pending,
        alternate,
        verifiedAt: previous.verifiedAt,
      };
    }
    previous = null;
    alternate = null;
  } else if (previous?.pending?.count >= 3) {
    const { peak, since } = previous.pending;
    if (Math.abs(peak - raw) < 850) {
      const same = alternate && Math.abs(peak - alternate.peak) <= 55;
      const first = same ? alternate.first : since;
      alternate = { peak, first, at: now, repeated: since - first >= 24000 };
    }
  }
  const history = [...(previous?.history.slice(-4) || []), raw];
  return {
    mediaDelta: Math.round(median(history)),
    history,
    seen: (previous?.seen || 0) + 1,
    since: previous?.since ?? now,
    acceptedAt: now,
    pending: null,
    alternate,
    verifiedAt: previous?.verifiedAt,
  };
}

export class Synchronizer {
  edges = new Map();
  clockEdges = new Map();
  lastRun = 0;
  relayRuns = new WeakMap();

  // The first GOPs on a replacement relay can arrive in a burst or stall
  // while the CDN reconnects. Do not let it become the slowest reference
  // for a running group before its arrival clock has settled. Singles,
  // startup and ordinary joins keep their existing acquisition time.
  stableOffsets(active, edges, now) {
    const warm = new Set(),
      anchors = [];
    for (const s of active) {
      const run = this.relayRuns.get(s);
      if (!run || run.id !== s.relayId) {
        this.relayRuns.set(s, { id: s.relayId, until: run?.id && s.relayId ? now + 5900 : 0 });
      }
      if (now < this.relayRuns.get(s).until) warm.add(s.roomId);
      else if (s.lastSync && now - s.lastSync < 3500) anchors.push(s);
    }
    const ids = active.map(s => s.roomId),
      all = solveOffsets(ids, edges);
    if (!warm.size || anchors.length < 3) return all;
    const affected = new Map();
    for (const s of anchors) {
      const match = all.get(s.roomId);
      if (!match || match.leadMs - s.leadMs < 350) continue;
      affected.set(match.group, (affected.get(match.group) || 0) + 1);
    }
    const hold = new Set();
    for (const id of warm) {
      const match = all.get(id);
      if (match?.leadMs < 180 && affected.get(match.group) >= 3) hold.add(id);
    }
    return hold.size
      ? solveOffsets(
          ids.filter(id => !hold.has(id)),
          edges,
        )
      : all;
  }

  observeAudio(samples, rooms, now) {
    for (const sample of samples) {
      const a = rooms.get(+sample.a),
        b = rooms.get(+sample.b);
      if (!a || !b || a.token !== sample.tokenA || b.token !== sample.tokenB || a.team !== b.team)
        continue;
      if (!a.originMs || !b.originMs || !Number.isFinite(sample.confidence) || sample.confidence < 0.34)
        continue;
      if (!Number.isFinite(sample.mediaDeltaMs)) continue;
      const raw = Math.round(sample.mediaDeltaMs);
      if (Math.abs(raw + b.originMs - a.originMs) > 15500) continue;
      const key = a.roomId + '/' + b.roomId;
      const previous = this.edges.get(key);
      const consistent =
        previous &&
        previous.tokenA === a.token &&
        previous.tokenB === b.token &&
        previous.relayA === a.relayId &&
        previous.relayB === b.relayId &&
        now - previous.ts < 12000;
      const lock = speechPeak(consistent ? previous : null, raw, now);
      const delta = lock.mediaDelta + b.originMs - a.originMs;
      const confidence = lock.pending ? Math.min(0.49, sample.confidence) : sample.confidence;
      this.edges.set(key, {
        a: a.roomId,
        b: b.roomId,
        delta,
        ...lock,
        ts: now,
        source: 'audio',
        confidence,
        weight: 5 + confidence * 10,
        tokenA: a.token,
        tokenB: b.token,
        relayA: a.relayId,
        relayB: b.relayId,
      });
    }
  }

  apply(rooms, now) {
    if (now - this.lastRun < 600) return;
    this.lastRun = now;
    const active = Array.from(rooms.values()).filter(
      s => s.sourceStatus === 'live' && !s.frames.at(-1)?.embeddedReplay,
    );
    const clocks = new Map(active.map(r => [r.roomId, clockOrigin(r, now)]));
    const scores = new Map(active.map(s => [s.roomId, scoreboardAt(s, now)]));
    const sides = new Map(active.map(s => [s.roomId, rostersAt(s, now)]));
    const layouts = new Map(active.map(s => [s.roomId, layoutAt(s, now)]));
    const compatible = (a, b) => {
      const mirror = rooms.get(a).team !== rooms.get(b).team;
      return (
        sameScore(scores.get(a), scores.get(b), mirror) &&
        sameRosters(sides.get(a), sides.get(b), mirror) &&
        sameLayout(layouts.get(a), layouts.get(b))
      );
    };
    const audio = [];
    for (const [key, e] of this.edges) {
      const a = rooms.get(e.a),
        b = rooms.get(e.b);
      if (
        !a ||
        !b ||
        now - e.ts > 12000 ||
        e.tokenA !== a.token ||
        e.tokenB !== b.token ||
        !clocks.has(e.a) ||
        !clocks.has(e.b) ||
        a.relayId !== e.relayA ||
        b.relayId !== e.relayB
      ) {
        this.edges.delete(key);
        continue;
      }
      e.delta = e.mediaDelta + b.originMs - a.originMs;
      if (e.seen < 2 && e.confidence < 0.57) continue;
      if (!compatible(e.a, e.b)) continue;
      const c1 = clocks.get(e.a),
        c2 = clocks.get(e.b);
      if (c1 && c2 && c1.phase === c2.phase && Math.abs(c2.end - c1.end - e.delta) > 1500) continue;
      audio.push(e);
    }
    const edges = checkedAudio(audio, now);
    // A flash or the planted-spike icon temporarily hides the clock. Preserve
    // the previous inter-team reference briefly, unless a relay has changed.
    for (const [key, e] of this.clockEdges) {
      const a = rooms.get(e.a),
        b = rooms.get(e.b);
      if (
        !a ||
        !b ||
        !clocks.has(e.a) ||
        !clocks.has(e.b) ||
        e.tokenA !== a.token ||
        e.tokenB !== b.token ||
        a.relayId !== e.relayA ||
        b.relayId !== e.relayB ||
        now - e.ts > 8200 ||
        !compatible(e.a, e.b)
      )
        this.clockEdges.delete(key);
    }
    for (const [a, ca] of clocks) {
      if (!ca) continue;
      for (const [b, cb] of clocks) {
        if (
          a >= b ||
          !cb ||
          ca.phase !== cb.phase ||
          Math.abs(cb.end - ca.end) > 18000 ||
          !compatible(a, b)
        )
          continue;
        const key = a + '/' + b;
        const first = rooms.get(a),
          second = rooms.get(b);
        const delta = cb.end - ca.end;
        const e = this.clockEdges.get(key);
        if (e && Math.abs(delta - e.delta) > 1500) continue;
        this.clockEdges.set(key, {
          a,
          b,
          delta,
          weight: 1,
          source: 'clock',
          confidence: 0.65,
          ts: Math.min(ca.at, cb.at),
          tokenA: first.token,
          tokenB: second.token,
          relayA: first.relayId,
          relayB: second.relayId,
        });
      }
    }
    for (const e of this.clockEdges.values()) {
      edges.push(now - e.ts > 2600 ? { ...e, weight: 0.3, confidence: 0.45 } : e);
    }
    const landmarks = new Map();
    const changes = s => {
      if (!landmarks.has(s.roomId)) landmarks.set(s.roomId, hudChanges(s, active[0]?.team, now));
      return landmarks.get(s.roomId);
    };
    for (const [index, a] of active.entries()) {
      if (a.isCoach || !scores.get(a.roomId)) continue;
      for (const b of active.slice(index + 1)) {
        if (b.isCoach || !scores.get(b.roomId) || !compatible(a.roomId, b.roomId)) continue;
        // A trusted direct clock or audio match takes precedence.
        if (
          edges.some(
            e =>
              ((e.a === a.roomId && e.b === b.roomId) || (e.a === b.roomId && e.b === a.roomId)) &&
              (e.source === 'audio' || now - e.ts < 2600),
          )
        )
          continue;
        const prior =
          a.lastSync &&
          b.lastSync &&
          a.syncSource !== 'partial' &&
          b.syncSource !== 'partial' &&
          now - Math.min(a.lastSync, b.lastSync) < 8500
            ? a.leadMs - b.leadMs
            : null;
        const evidence = hudOffset(changes(a), changes(b), now, prior);
        if (evidence) edges.push({ a: a.roomId, b: b.roomId, source: 'hud', ...evidence });
      }
    }
    const resolved = this.stableOffsets(active, edges, now);
    const biggest = Math.max(0, ...Array.from(resolved.values(), x => x.count));
    const group = Array.from(resolved.values()).find(x => x.count === biggest)?.group;
    // If a group drops out, its slowest member no longer gives us a common
    // origin. Keep the last known offset until it can rejoin the same graph.
    const shifts = new Map();
    if (biggest < active.length) {
      for (const s of active) {
        const item = resolved.get(s.roomId);
        if (!item || !s.lastSync) continue;
        const shift = shifts.get(item.group) || [];
        shift.push(s.leadMs - item.leadMs);
        shifts.set(item.group, shift);
      }
    }
    for (const s of rooms.values()) {
      const match = resolved.get(s.roomId);
      if (match) {
        const shift = Math.max(0, median(shifts.get(match.group) || []) || 0);
        const diff = Math.min(18000, match.leadMs + shift) - (s.leadMs || 0);
        if (s.lastSync && Math.abs(diff) > 1900 && match.source === 'clock' && s.syncSource === 'audio')
          continue;
        const step = s.lastSync ? clamp(diff * 0.38, -220, 220) : diff;
        s.leadMs = Math.round((s.leadMs || 0) + step);
        s.syncSource = match.group === group ? match.source : 'partial';
        s.syncConf = Math.round(match.confidence * 100);
        s.lastSync = now;
      } else if (
        !s.lastSync ||
        now - s.lastSync > 5000 ||
        s.sourceStatus !== 'live' ||
        !clocks.has(s.roomId)
      ) {
        // Hold the previous offset through a planted spike / silent period,
        // without continuing to claim that the room is locked.
        s.syncSource = 'calibrating';
        s.syncConf = 0;
      }
    }
  }
}
