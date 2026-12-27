import assert from 'node:assert/strict';
import test from 'node:test';
import { matchGroup, scoreboardAt } from '../server/director/cohort.mjs';
import { Synchronizer } from '../server/director/sync.mjs';

const now = 90000;
const roster = ['a', 'b', 'c', 'd', 'e'],
  rival = ['f', 'g', 'h', 'i', 'j'];
function game({ good = [0, 0], bad = [0, 8], glare = 2700, phase = 'buy_phase', shift = false } = {}) {
  return Array.from({ length: 4 }, (_, i) => {
    const home = i < 2,
      leadMs = shift ? i * 480 : 0;
    const frames = [];
    for (let d = 25200; d >= 0; d -= 300) {
      const pair = i === 0 && d <= glare ? bad : good;
      frames.push({
        ts: now - d - leadMs,
        gamePhase: phase,
        scoreboard: home ? pair : [pair[1], pair[0]],
        hudVisible: true,
        clockSec: phase === 'live' ? 69 + Math.floor(d / 1000) : 41,
        allyAgents: home ? roster : rival,
        enemyAgents: home ? rival : roster,
      });
    }
    return {
      roomId: i + 1,
      token: i + 1,
      team: home ? 'A' : 'B',
      frames,
      leadMs,
      originMs: 100,
      sourceStatus: 'live',
      lastSync: now - 1100,
      syncSource: 'audio',
    };
  });
}
const excluded = cams => matchGroup(cams, now).different.has(1);

test('同一局首回合暂停期间，单路比分 0 被读成 8 或 6，不丢失该选手视角', () => {
  for (const k of [5, 6, 8]) {
    const cams = game({ bad: [0, k], glare: 13800, shift: true });
    assert.equal(excluded(cams), false);
    assert.deepEqual(scoreboardAt(cams[0], now), [0, k]);
    assert.equal(excluded(cams.reverse()), false);
  }
});
test('双方三路独立佐证、倒计时和十个英雄必须都匹配', () => {
  const views = () => game({ phase: 'live', shift: true, good: [1, 2], bad: [1, 7] });
  assert.equal(excluded(views()), false);
  for (const modify of [
    v => v.pop(),
    v => (v[3].roomId = 3),
    v => (v[3].isCoach = true),
    v => (v[1].repeatOf = 3),
    v => (v[1].frames.at(-1).clockSec -= 4),
    v => v[0].frames.splice(-6),
    v => v[2].frames.splice(-6),
    v => (v[0].frames.at(-1).embeddedReplay = true),
    v => v[0].frames.forEach(f => (f.allyAgents = roster.slice(0, 4))),
    v => v[1].frames.forEach(f => (f.enemyAgents = [...rival.slice(1), 'q'])),
    v =>
      v[0].frames.forEach(f => (f.minimap = { layout: { key: 'wrong', inliers: 20, contrast: 0.8 } })),
  ]) {
    const cams = views();
    for (const cam of cams.slice(1))
      for (const f of cam.frames) f.minimap = { layout: { key: 'live', inliers: 20, contrast: 0.8 } };
    modify(cams);
    assert.ok(excluded(cams), String(modify));
  }
  const one = game();
  one[1].team = 'B';
  for (const f of one[1].frames) {
    f.allyAgents = rival;
    f.enemyAgents = roster;
  }
  assert.ok(excluded(one));
});
test('新地图、普通一分变化、断流、跨阶段和历史画面不得靠多数票复活', () => {
  for (const opts of [
    { good: [4, 0], bad: [0, 0] },
    { bad: [1, 0] },
    { bad: [5, 3] },
    { glare: 22200 },
  ]) {
    assert.ok(excluded(game(opts)), JSON.stringify(opts));
  }
  for (const change of [
    v => v.frames.splice(-20, 10),
    v => (v.frames.at(-11).gamePhase = 'live'),
    v => (v.frames.at(-11).embeddedReplay = true),
    v => (v.frames.at(-11).clockSec = 89),
    v => v.frames.splice(0, v.frames.length - 11),
  ]) {
    const views = game();
    change(views[0]);
    assert.ok(excluded(views), String(change));
  }
});
test('近端同步只延续有历史证据的链路，重复画面、已排除和新接入均不作证', () => {
  function linked(change = () => {}, different, repeats) {
    const views = game(),
      s = new Synchronizer();
    change(views);
    const m = new Map(views.map(v => [v.roomId, v]));
    s.observeAudio([{ a: 1, b: 2, tokenA: 1, tokenB: 2, mediaDeltaMs: 0, confidence: 0.95 }], m, now);
    s.apply(m, now, different, repeats);
    assert.deepEqual(scoreboardAt(views[0], now), [0, 8]);
    return views[0].lastSync === now;
  }
  assert.ok(linked());
  assert.ok(!linked(v => (v[0].lastSync = 0)));
  assert.ok(!linked(v => (v[1].lastSync = now - 8000)));
  assert.ok(!linked(undefined, new Set([3])));
  assert.ok(!linked(undefined, undefined, new Map([[4, 3]])));
});
