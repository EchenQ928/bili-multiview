import test from 'node:test';
import assert from 'node:assert/strict';
import { Synchronizer } from '../server/director/sync.mjs';

// Ten players and two mics. Only teammates share speech. The two sides
// are linked by independently observed countdowns, never cross-team audio.
function match() {
  const sync = new Synchronizer(),
    rooms = new Map();
  const base = [0, 246, 163, 507, 862, 124, 375, 133, 144, 21, 423, 0];
  base.forEach((_, i) =>
    rooms.set(i + 1, {
      roomId: i + 1,
      token: i + 1,
      team: i < 5 || i === 11 ? 'A' : 'B',
      isCoach: i === 4 || i === 10,
      relayId: i + 70,
      sourceStatus: 'live',
      originMs: 3000,
      leadMs: 0,
      syncSource: 'calibrating',
      frames: [],
      images: [],
    }),
  );
  const slow = rooms.get(12);
  let now = 100000;
  function step(lag, { offline = [], shiftB = 0, noAudio = false, repeats, different, delay = 8 } = {}) {
    now += 660;
    const offsets = base.map((n, i) => (i === 11 ? -lag : i >= 5 ? n - shiftB : n));
    const samples = [];
    for (const [i, s] of rooms) {
      s.sourceStatus = offline.includes(i) ? 'waiting' : 'live';
      const end = now + 57000 - offsets[i - 1],
        seconds = Math.ceil((end - now) / 1000);
      s.frames = [2, 1, 0].map(n => ({
        ts: end - (seconds + n) * 1000,
        clockSec: seconds + n,
        gamePhase: 'live',
        hudVisible: true,
      }));
      for (const [j, b] of rooms)
        if (
          j > i &&
          s.team === b.team &&
          !(j === 12 && noAudio) &&
          !offline.includes(i) &&
          !offline.includes(j)
        ) {
          samples.push({
            a: i,
            b: j,
            tokenA: i,
            tokenB: j,
            mediaDeltaMs: offsets[i - 1] - offsets[j - 1],
            confidence: 0.96,
          });
        }
    }
    sync.observeAudio(samples, rooms, now);
    sync.apply(rooms, now, different, repeats, delay);
    return [...rooms.values()].map(s => s.leadMs);
  }
  function warm() {
    for (let n = 0; n < 10; n++) step(0, { offline: [12] });
  }
  return { sync, slow, rooms, warm, step, base: base.slice(0, -1), now: () => now };
}

test('双队第十路机位加入时慢七秒，其余九名选手和两位教练不能反复倒带', () => {
  const { sync, slow, warm, step, base } = match();
  warm();
  for (let i = 0; i < 120; i++) {
    assert.deepEqual(step(7360).slice(0, -1), base);
    assert.equal(sync.waiting(slow), true);
    assert.equal(slow.syncSource, 'calibrating');
  }
  for (let i = 0; i < 6; i++) {
    assert.deepEqual(step(7360, { offline: [2, 3, 4, 5] }).slice(0, -1), base);
    assert.equal(sync.waiting(slow), true);
  }
  for (let i = 0; i < 32; i++) step(0);
  assert.equal(sync.waiting(slow), false);
  assert.equal(slow.leadMs, 0);
});

test('双队晚入但可在预读范围内播出时只调整该路，余量缩小时保护其余镜头', () => {
  const { sync, slow, warm, step, base } = match();
  warm();
  for (let i = 0; i < 12; i++) {
    assert.deepEqual(step(1840), [...base, -1840]);
    assert.equal(sync.waiting(slow), false);
  }
  assert.deepEqual(step(1840, { delay: 6 }).slice(0, -1), base);
  assert.equal(sync.waiting(slow), true);
  step(1840, { different: new Set([12]) });
  assert.equal(sync.waiting(slow), false);
});

test('开场就存在的延迟和一整队统一的直播延迟仍按正常算法对齐', () => {
  for (const team of [true, false]) {
    const { sync, slow, warm, step, rooms } = match();
    if (team) warm();
    for (let i = 0; i < 70; i++) step(team ? 0 : 7100, { shiftB: team ? 5900 : 0 });
    assert.equal(sync.waiting(slow), false);
    assert.ok(rooms.get(1).leadMs > (team ? 5800 : 7000));
  }
});

test('晚到机位保留 4.8 秒缓冲，用户缩短等待时间时只收回该机位的提前量', () => {
  const { sync, slow, warm, step, base } = match();
  warm();
  assert.deepEqual(step(7360), [...base, -3200]);
  assert.equal(sync.waiting(slow), true);
  assert.deepEqual(step(7360, { delay: 5 }), [...base, -200]);
  assert.equal(sync.waiting(slow), true);
});
