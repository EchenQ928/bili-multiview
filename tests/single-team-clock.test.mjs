import test from 'node:test';
import assert from 'node:assert/strict';
import { Synchronizer } from '../server/director/sync.mjs';
import { DirectorHub } from '../server/director.mjs';
// Observed inter-room differences on a one-sided, four-player desk. A
// player with a stream delay appears after three POVs and the team mic.
function training({ team = 'A', mic = true } = {}) {
  const sync = new Synchronizer(),
    rooms = new Map();
  const base = [405, 108, 0, 923, 0];
  for (let i = 0; i < base.length; i++)
    rooms.set(i + 1, {
      roomId: i + 1,
      relayId: i + 200,
      token: i + 1,
      team: i === 4 ? team : 'A',
      isCoach: mic && i === 3,
      sourceStatus: 'live',
      leadMs: 0,
      syncSource: 'calibrating',
      frames: [],
      images: [],
      originMs: 3000,
    });
  const slow = rooms.get(5);
  let now = 100000;
  function step(lag, delay = 8, { clock = true, skip = false, different, repeats } = {}) {
    now += 660;
    const offset = base.slice(),
      samples = [];
    offset[4] = -lag;
    for (const [i, s] of rooms) {
      const end = now + 58000 - offset[i - 1],
        seconds = Math.ceil((end - now) / 1000);
      s.frames =
        !clock || (i === 5 && skip)
          ? []
          : [2, 1, 0].map(n => ({
              ts: end - (seconds + n) * 1000,
              clockSec: seconds + n,
              gamePhase: 'live',
              hudVisible: true,
            }));
      for (const [j] of rooms)
        if (j > i && !(skip && j === 5))
          samples.push({
            a: i,
            b: j,
            tokenA: i,
            tokenB: j,
            mediaDeltaMs: offset[i - 1] - offset[j - 1],
            confidence: 0.96,
          });
    }
    sync.observeAudio(samples, rooms, now);
    sync.apply(rooms, now, different, repeats, delay);
    return [...rooms.values()].map(s => s.leadMs);
  }
  function reconnect() {
    Object.assign(slow, {
      leadMs: 0,
      relayId: slow.relayId + 10,
      syncSource: 'calibrating',
      lastSync: 0,
    });
  }
  for (let i = 0; i < 9; i++) step(0, 8, { skip: true });
  return { old: base.slice(0, 4), slow, rooms, step, reconnect, sync, time: () => now };
}
test('单边晚到七秒的机位不倒拉已经对齐的三路和教练', t => {
  const { old, slow, rooms, step, sync, time } = training();
  for (let i = 0; i < 100; i++) {
    const a = step(7360);
    assert.deepEqual(a.slice(0, 4), old);
    assert.ok(a[4] >= -3200);
    assert.ok(sync.waiting(slow));
    assert.equal(slow.syncSource, 'calibrating');
  }
  const desk = new DirectorHub(1, { find: () => null }, { worker: { shutdown() {} }, autoTick: false });
  t.after(() => desk.shutdown());
  desk.squad = rooms;
  desk.sync = sync;
  const result = desk.cameras(time(), time() - 8000);
  assert.deepEqual(
    result.players.map(r => r.roomId),
    [1, 2, 3],
  );
  assert.equal(result.different.has(5), false);
  const late = desk.getStateSnapshot(time()).squad.at(-1);
  assert.equal(late.lateCamera, true);
  assert.equal(late.telemetry, null);
  assert.equal(late.differentMatch, undefined);
  slow.relayId++;
  assert.equal(sync.waiting(slow), false);
});
test('队友掉线或暂时没有教练旁证时，不能让旧机位改写其余视角的时间', () => {
  for (const id of [2, 4]) {
    const { old, step, slow, sync, rooms } = training();
    step(7400);
    for (let i = 0; i < 8; i++) {
      rooms.get(id).sourceStatus = 'waiting';
      const offsets = step(7400);
      assert.ok(sync.waiting(slow));
      assert.deepEqual(offsets.slice(0, 4), old);
    }
    rooms.get(id).sourceStatus = 'live';
    for (let i = 0; i < 3; i++) assert.deepEqual(step(7400).slice(0, 4), old);
  }
});
test('异场后不能沿用单边校准', () => {
  const { step, slow, sync } = training();
  step(7400);
  for (let i = 0; i < 3; i++) step(7400, 8, { skip: true });
  assert.ok(sync.waiting(slow));
  step(7400, 8, { different: new Set([5]) });
  assert.equal(sync.waiting(slow), false);
});
test('同路网络延迟自行恢复时可重新切入，镜像不能替独立队员投票', () => {
  const { step, slow, sync, old } = training();
  step(7400);
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(
      step(7400, 8, {
        repeats: new Map([
          [1, 2],
          [3, 2],
        ]),
      }).slice(0, 4),
      old,
    );
    assert.ok(sync.waiting(slow));
  }
  for (let i = 0; i < 25; i++) assert.deepEqual(step(0).slice(0, 4), old);
  assert.equal(sync.waiting(slow), false);
  assert.equal(slow.leadMs, 0);
});
test('单边可用预读足够时立即纳入，网络恢复后同一房间重新参加切镜', () => {
  const { old, slow, step, sync, reconnect } = training();
  for (let i = 0; i < 8; i++) {
    const a = step(1850);
    assert.deepEqual(a.slice(0, 4), old);
    assert.equal(a[4], -1850);
    assert.equal(sync.waiting(slow), false);
  }
  reconnect();
  for (let i = 0; i < 30; i++) assert.deepEqual(step(7360).slice(0, 4), old);
  assert.equal(sync.waiting(slow), true);
  reconnect();
  for (let i = 0; i < 30; i++) assert.deepEqual(step(1200).slice(0, 4), old);
  assert.equal(slow.leadMs, -1200);
  assert.equal(sync.waiting(slow), false);
});
test('未启用预读、双队或无教练不能触发单边保护', () => {
  for (const opts of [{ delay: 0 }, { team: 'B' }, { mic: false }]) {
    const { step, sync } = training(opts);
    for (let i = 0; i < 5; i++) step(7600, opts.delay);
    assert.equal(sync.solo, undefined);
  }
});
