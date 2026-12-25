import { atTime, median } from './samples.mjs';
export { atTime };

function majority(items, needed) {
  const rows = new Map();
  for (const x of items) rows.set(x, 1 + (rows.get(x) || 0));
  const [first, second] = [...rows.entries()].sort((a, b) => b[1] - a[1]);
  if (!first || first[1] < needed || first[1] === second?.[1]) return null;
  return first[0];
}

// Some HUDs have no buy banner (including during a tactical pause).
// Two independent rooms on the same clock can sustain a previous buy.
// Starting one needs stronger evidence, including a moving clock.
function splitBuy(valid, now, score) {
  const fresh = valid.filter(
    ({ s, frame: f }) =>
      !s.isCoach &&
      !s.isOb &&
      !s.repeatOf &&
      !s.differentMatch &&
      f.hudVisible &&
      !f.embeddedReplay &&
      now - (s.leadMs || 0) - f.ts <= 1050,
  );
  if (
    fresh.length < 3 ||
    fresh.some(
      ({ frame: f }) =>
        f.spikePlanted ||
        f.takingDamage ||
        f.killBanner ||
        f.gamePhase === 'post_round' ||
        (f.clockSec > 46 && f.clockSec !== 60) ||
        ['plantSelf', 'plantAlly', 'defuse'].includes(f.objective),
    )
  )
    return;
  // The tactical timeout gets a separate 1:00 clock. At least three
  // quarters must still agree on the original buy countdown.
  const timed = fresh.filter(({ frame: f }) => Number.isFinite(f.clockSec) && f.clockSec !== 60);
  if (timed.length < 3 || timed.length * 4 < fresh.length * 3) return;
  const clock = Math.round(median(timed.map(({ frame: f }) => f.clockSec)));
  if (clock < 0 || clock > 45 || timed.some(({ frame: f }) => Math.abs(f.clockSec - clock) > 1)) return;
  const buyers = timed.filter(({ frame: f }) => f.gamePhase === 'buy_phase');
  const votes = new Set(buyers.map(({ s }) => s.roomId)).size;
  if (votes < 2) return;
  const alt = { clock, votes };
  if (
    votes < 3 ||
    votes * 5 < valid.length * 2 ||
    timed.length * 4 < valid.length * 3 ||
    fresh.some(({ frame: f }) => f.clockSec === 60)
  )
    return alt;
  const scored = f => f.scoreboard?.length === 2 && f.scoreboard[0] + f.scoreboard[1] === score;
  if (timed.some(({ frame: f }) => !scored(f))) return alt;
  // These feeds explicitly show the buy banner. Confirm progression on
  // their own preceding frames, never by extrapolating a paused timer.
  const moving = new Map();
  for (const { s, frame: f } of buyers) {
    if (!s.roomId || !s.team || s.team === 'FREE') continue;
    const before = atTime(s, now - 1150);
    if (
      !before?.hudVisible ||
      before.embeddedReplay ||
      before.spikePlanted ||
      !['live', 'buy_phase'].includes(before.gamePhase) ||
      !scored(before)
    )
      continue;
    const elapsed = f.ts - before.ts,
      tick = before.clockSec - f.clockSec;
    if (
      elapsed < 650 ||
      elapsed > 3500 ||
      tick < 1 ||
      !Number.isFinite(tick) ||
      Math.abs(elapsed - 1000 * tick) > 1350
    )
      continue;
    moving.set(s.roomId, s.team);
  }
  if (moving.size >= 3 && moving.size * 4 >= votes * 3 && new Set(moving.values()).size >= 2)
    alt.movingScore = score;
  return alt;
}

export function sampleMatch(players, viewerTime) {
  const valid = players
    .map(s => ({ s, frame: atTime(s, viewerTime) }))
    .filter(x => x.frame && x.frame.gamePhase !== 'unknown');
  // Lower confidence when only one POV still has a visible HUD.
  const needed = Math.max(1, Math.floor(valid.length / 2) + 1);
  const phase = majority(
    valid.map(v => v.frame.gamePhase),
    needed,
  );
  const totals = valid
    .filter(v => v.frame.scoreboard?.length === 2)
    .map(v => v.frame.scoreboard[0] + v.frame.scoreboard[1]);
  const scoreTotal = majority(totals, needed);
  const same = valid.filter(v => v.frame.gamePhase === phase);
  const spike = same.filter(v => v.frame.spikePlanted).length >= needed;
  const seconds = same
    .filter(v => Number.isFinite(v.frame.clockSec))
    .map(({ s, frame }) => frame.clockSec - (viewerTime - s.leadMs - frame.ts) / 1000);
  const clock = seconds.length && !spike ? Math.max(0, Math.round(median(seconds))) : null;
  return {
    phase: phase || 'unknown',
    clock,
    spike,
    scoreTotal,
    votes: same.length,
    shop: same.some(v => v.frame.shop),
    continuation:
      (!phase || phase === 'live') && !spike && scoreTotal > 0 && (clock == null || clock <= 46)
        ? splitBuy(valid, viewerTime, scoreTotal)
        : undefined,
  };
}

export class MatchTimeline {
  phase = 'unknown';
  since = 0;
  round = 1;
  score = null;
  scoreAdvanced = false;
  waitingForScore = false;
  endedAt = 0;
  lastLive = 0;
  clock = null;
  spike = false;
  pending = '';
  pendingAt = 0;
  observedScore = null;
  scoreAt = 0;
  lastEvidence = 0;
  buyEvidence = 0;
  endCountdown = 0;
  multiView = false;

  update(sample, now) {
    if (sample.votes >= 3) this.multiView = true;
    // After a whole squad leaves, one streamer opening an earlier VOD can
    // look like a new buy and a fresh live clock. Discard it before changing
    // the phase or resetting a round, including gaps in that VOD's score.
    const resumed =
      this.multiView &&
      this.lastLive &&
      now - this.lastLive > 15000 &&
      this.phase === 'unknown' &&
      this.score > 0;
    const newMap = sample.scoreTotal === 0 && sample.phase === 'buy_phase' && sample.votes >= 2;
    // For a few seconds after the scoreboard advances, the only POV
    // left on screen may still be playing the just-completed round.
    // A planted spike on that delayed view must not start another round.
    const trailing =
      this.multiView &&
      this.endedAt &&
      this.scoreAdvanced &&
      (this.phase === 'post_round' || this.phase === 'unknown') &&
      sample.phase === 'live' &&
      sample.votes === 1 &&
      sample.scoreTotal != null &&
      sample.scoreTotal + 1 === this.score;
    const stale = Boolean(
      trailing ||
      (resumed &&
        !newMap &&
        sample.votes < 3 &&
        (sample.scoreTotal == null || sample.scoreTotal < this.score)),
    );
    const alt = sample.continuation;
    const split =
      alt &&
      !stale &&
      this.scoreAdvanced &&
      this.score === sample.scoreTotal &&
      !sample.spike &&
      !this.spike;
    // The four-second playout cutoff is not the start of live play.
    // Keep reading the last seconds until the actual round starts.
    const continuing =
      split &&
      this.phase === 'buy_phase' &&
      this.clock != null &&
      alt.clock <= this.clock + 1 &&
      alt.clock >= this.clock - 3 &&
      now - this.buyEvidence < (alt.movingScore === this.score ? 3500 : 1300);
    // The result clock ran down, the score settled, then both teams saw
    // the same new buy. A short live clock on its own cannot arm this.
    const opening =
      split &&
      alt.movingScore === this.score &&
      this.endedAt &&
      this.endCountdown >= this.endedAt &&
      now - this.endCountdown <= 9000 &&
      now - this.endedAt <= 16000 &&
      ((alt.clock >= 19 && alt.clock <= 30) || alt.clock >= 38);
    this.holdingBuy = !!(continuing && !opening);
    if (opening || continuing) sample = { ...sample, ...alt, phase: 'buy_phase' };
    const { phase, clock, spike, scoreTotal } = stale
      ? { phase: 'unknown', clock: null, spike: false, scoreTotal: null }
      : sample;
    const before = this.phase;
    let correctedRound = false;
    if (scoreTotal !== this.observedScore) {
      this.observedScore = scoreTotal;
      this.scoreAt = now;
    }
    if (scoreTotal !== null && now - this.scoreAt >= 750) {
      if (
        this.score == null ||
        (this.score > 0 &&
          scoreTotal === 0 &&
          phase === 'buy_phase' &&
          now - this.scoreAt >= 2400 &&
          (!this.multiView || newMap))
      ) {
        this.score = scoreTotal;
        this.round = Math.max(1, scoreTotal + (phase === 'post_round' ? 0 : 1));
        this.scoreAdvanced = false;
        this.waitingForScore = false;
        this.endedAt = 0;
        this.endCountdown = 0;
      } else if (scoreTotal === this.score + 1) {
        this.score = scoreTotal;
        // If the previous score was unreadable throughout the buy, a
        // correction in the next live round must not trigger a phantom reel.
        const late = this.waitingForScore && phase === 'live' && clock > 7 && !spike;
        if (late) {
          this.round = scoreTotal + 1;
          correctedRound = true;
        }
        this.waitingForScore = false;
        this.scoreAdvanced = !late;
        if (!late && this.lastLive && !this.endedAt) this.endedAt = now;
      }
    }
    if (
      this.endedAt &&
      this.scoreAdvanced &&
      scoreTotal === this.score &&
      !spike &&
      sample.votes >= 2 &&
      (phase === 'post_round' || phase === 'live') &&
      clock != null &&
      clock >= 0 &&
      clock <= 7
    )
      this.endCountdown = now;
    if (phase !== this.pending) {
      this.pending = phase;
      this.pendingAt = now;
    }
    if (phase !== 'unknown') this.lastEvidence = now;
    // Enter play quickly, leave play cautiously. One bright frame must never
    // interrupt the live game with a reel.
    // On a side swap, several feeds can show the 0:29 buy timer a
    // second before the buy banner. Treat that short vote as unconfirmed
    // after a settled round. It cannot start a reel or discard a finish.
    // A real opening clock, spike, or a sustained live vote still wins.
    const possibleBuy =
      phase === 'live' &&
      this.phase === 'post_round' &&
      this.scoreAdvanced &&
      this.endedAt &&
      now - this.endedAt < 20000 &&
      this.score === scoreTotal &&
      !spike &&
      clock >= 10 &&
      clock <= 46;
    const threshold = possibleBuy ? 2200 : phase === 'live' ? 180 : phase === 'unknown' ? 3000 : 650;
    if (phase !== this.phase && now - this.pendingAt >= threshold) {
      this.phase = phase;
      this.since = now;
    }
    if (phase === this.phase) {
      this.clock = clock;
      this.spike = spike;
    }
    if (this.phase === 'live' && phase === 'live') this.lastLive = now;
    if (phase === 'buy_phase' && clock !== null && clock <= 46 && sample.votes >= 2)
      this.buyEvidence = now;
    const changed = before !== this.phase;
    if (changed && this.phase === 'post_round' && this.lastLive && !this.endedAt) this.endedAt = now;
    if (changed && this.phase === 'buy_phase' && this.lastLive && !this.endedAt) this.endedAt = now;
    const nextRound =
      changed &&
      this.phase === 'live' &&
      (before === 'buy_phase' ||
        (this.endedAt &&
          now - this.endedAt > 7000 &&
          (this.clock > 75 || (this.scoreAdvanced && (this.clock > 7 || this.spike)))));
    if (nextRound) {
      this.waitingForScore = Boolean(this.endedAt && !this.scoreAdvanced);
      if (this.score !== null) this.round = this.score + 1;
      else if (this.endedAt) this.round += 1;
      this.endedAt = 0;
      this.endCountdown = 0;
      this.scoreAdvanced = false;
      this.buyEvidence = 0;
    }
    return { changed, nextRound: Boolean(nextRound), correctedRound, stale };
  }

  describe() {
    const t = this.clock;
    return {
      matchPhase: this.phase,
      matchClockSec: t,
      roundNumber: this.round,
      matchClockText: this.spike
        ? '已下包'
        : t === null
          ? null
          : Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'),
    };
  }
}
