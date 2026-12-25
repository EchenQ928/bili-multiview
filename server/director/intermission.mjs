import { atTime } from './samples.mjs';
import { sameScore } from './cohort.mjs';

// The observer can stay connected between maps. Only a long quiet interval,
// pistol-round preparation or a frozen buy clock is a break. A missing HUD
// in an ongoing fight, an ordinary buy and a reel are not breaks.
const inPlay = f =>
  !f.embeddedReplay &&
  f.hudVisible &&
  (f.gamePhase === 'live' ||
    f.gamePhase === 'post_round' ||
    f.spikePlanted ||
    f.killBanner ||
    f.selfKillByFeed);
function stillBuying(s, now, clock) {
  const at = now - (s.leadMs || 0);
  let first = at,
    count = 0;
  for (let i = s.frames.length - 1; i >= 0; i--) {
    const f = s.frames[i];
    if (f.ts > at) continue;
    if (at - f.ts > 12000 || f.gamePhase !== 'buy_phase' || f.embeddedReplay) break;
    if (!Number.isFinite(f.clockSec)) continue;
    if (f.clockSec !== clock) break;
    first = f.ts;
    count++;
  }
  return count >= 5 && at - first >= 8000;
}

// Halftime can leave only 10–13 live seconds before a full five-angle reel.
// Verify a stable buy on both sides before shortening the post-round guard.
function halftimeBuy(s, frame, now) {
  const prior = atTime(s, now - 3100);
  return (
    prior?.hudVisible &&
    !prior.embeddedReplay &&
    prior.gamePhase === 'buy_phase' &&
    prior.ts + (s.leadMs || 0) >= now - 4100 &&
    Number.isFinite(prior.clockSec) &&
    prior.clockSec >= frame.clockSec &&
    prior.clockSec <= frame.clockSec + 5 &&
    Array.isArray(prior.scoreboard) &&
    sameScore(prior.scoreboard, frame.scoreboard, false)
  );
}

export function intermissionShot(rooms, current, now, elapsed, phase, history) {
  const buy = phase === 'buy_phase';
  if (
    (!buy && phase !== 'unknown') ||
    !current?.team ||
    elapsed < (buy ? 13500 : 17000) ||
    !rooms.some(s => s.team && s.team !== current.team)
  )
    return null;
  const shown = atTime(current, now);
  if (!shown || shown.embeddedReplay || shown.gamePhase !== phase) return null;
  let halftime = false;
  if (buy) {
    const score = shown.scoreboard;
    if (
      !shown.hudVisible ||
      !Number.isFinite(shown.clockSec) ||
      shown.clockSec < 14 ||
      !Array.isArray(score) ||
      score.length !== 2
    )
      return null;
    const total = score[0] + score[1];
    if (total !== 0 && total !== 12 && !stillBuying(current, now, shown.clockSec)) return null;
    halftime =
      total === 12 && shown.clockSec >= 37 && shown.clockSec <= 46 && halftimeBuy(current, shown, now);
  }
  if (shown.shop && !halftime) return null;
  // Protect the last play, the results screen and the return to live. A
  // single POV about to enter play is enough to hold the current program.
  if (
    rooms.some(s =>
      s.frames.some(f => {
        const dt = f.ts + (s.leadMs || 0) - now;
        return dt >= (halftime ? -3900 : -12500) && dt <= 4200 && inPlay(f);
      }),
    )
  )
    return null;
  const options = [];
  for (const s of rooms) {
    if (!s.team || s.team === current.team || (s.sourceStatus && s.sourceStatus !== 'live')) continue;
    const f = atTime(s, now),
      at = now - (s.leadMs || 0);
    if (
      !f ||
      at - f.ts > 1450 ||
      f.gamePhase !== phase ||
      f.embeddedReplay ||
      f.shop ||
      f.spectating ||
      (buy &&
        (!f.hudVisible ||
          f.alive === false ||
          f.clockSec < 14 ||
          !Number.isFinite(f.clockSec) ||
          Math.abs(f.clockSec - shown.clockSec) > 1 ||
          !Array.isArray(f.scoreboard) ||
          !sameScore(shown.scoreboard, f.scoreboard, true)))
    )
      continue;
    if (halftime && !halftimeBuy(s, f, now)) continue;
    if (
      !s.frames.some(
        t => at - t.ts >= 1700 && at - t.ts <= 3400 && t.gamePhase === phase && !t.embeddedReplay,
      ) ||
      s.frames.some(
        t => t.ts > at && t.ts - at < 2600 && (t.shop || t.embeddedReplay || t.gamePhase !== phase),
      )
    )
      continue;
    options.push({
      id: s.roomId,
      last: history.recent.get(s.roomId) ?? -Infinity,
      confidence: s.syncConf || 0,
    });
  }
  options.sort((a, b) => a.last - b.last || b.confidence - a.confidence);
  if (options.length) return { roomId: options[0].id, reason: buy ? '另一队的准备视角' : '赛间视角' };
  return null;
}
