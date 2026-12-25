// Controlled timing test, never a measure of real contact prediction.
// Run the identical 10-player, 220 ms timeline through two independent
// exposure histories. All media/clock fields are constructed in memory.
import assert from 'node:assert/strict';
import { chooseCamera } from '../server/director/camera.mjs';

const ticks = 1500,
  clock = 220;
import { frame } from './synthetic.mjs';
const inputs = Array.from({ length: 10 }, (_, i) =>
  Array.from({ length: Math.ceil((ticks * clock + 18000) / 300) }, (_, n) => frame(i, 300 * n)),
);
const desks = ['off', 'rules'].map(mode => ({
  mode,
  forecast: mode === 'rules',
  currentId: 1,
  since: 10000,
  cut: 0,
  short: 0,
  time: [],
  changes: [],
  players: inputs.map((_, i) => ({
    roomId: i + 1,
    relayId: i + 1,
    team: i < 5 ? 'BZB' : 'BJL',
    syncSource: 'clock',
    leadMs: 0,
  })),
}));
for (let tick = 0; tick < ticks; tick++) {
  const at = 10000 + tick * clock;
  const ready = new Set(inputs.map((_, i) => i + 1));
  const window = inputs.map(frames =>
    frames.slice(Math.max(0, Math.floor((at - 17000) / 300)), Math.floor((at + 6800) / 300) + 1),
  );
  // Exercise both ordering directions to avoid always warming for one desk.
  for (const desk of tick % 2 ? [...desks].reverse() : desks) {
    const { players, forecast, currentId } = desk;
    for (const [i, p] of players.entries()) p.frames = window[i];
    const elapsed = at - desk.since;
    const start = performance.now();
    const next = chooseCamera({
      players,
      currentId,
      viewerTime: at,
      delaySec: 8,
      phase: 'live',
      elapsed,
      ready,
      forecast,
    });
    if (tick > 49) desk.time.push(performance.now() - start);
    if (!next || next.roomId === currentId) continue;
    assert.ok(ready.has(next.roomId));
    if (elapsed < 2000) desk.short++;
    const active = players[currentId - 1].frames.findLast(f => f.ts <= at);
    if (/观察回防|观察拐角|接敌站位/.test(next.reason)) {
      assert.ok(elapsed >= 5400);
      assert.ok(!active.shooting && !active.enemyInSight);
    }
    desk.currentId = next.roomId;
    desk.since = at;
    desk.changes.push([at, next.roomId, next.reason]);
    desk.cut++;
  }
}
const rows = desks.map(d => {
  const ordered = d.time.sort((a, b) => a - b);
  const ms = p => Number(ordered[Math.ceil(ordered.length * p) - 1].toFixed(3));
  assert.equal(d.short, 0);
  assert.ok(d.changes.length >= 20);
  const predicted = d.changes.filter(([, , why]) => /观察回防|观察拐角|接敌站位/.test(why)).length;
  if (d.mode === 'rules') assert.ok(predicted > 0);
  else assert.equal(predicted, 0);
  return {
    mode: d.mode,
    ticks,
    changes: d.cut,
    predicted,
    short: d.short,
    p50Ms: ms(0.5),
    p95Ms: ms(0.95),
    p99Ms: ms(0.99),
    maxMs: ms(1),
  };
});
console.log('10 路合成比赛时钟，单次选镜耗时，不代表实际解码或预判准确率');
console.table(rows);
