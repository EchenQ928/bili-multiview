import assert from 'node:assert/strict';
import test from 'node:test';
import { matchGroup } from '../server/director/cohort.mjs';
const now = 99000;
const frame = (dt, scoreboard, other = {}) => ({
  ts: now + dt,
  scoreboard,
  hudVisible: !!scoreboard,
  gamePhase: scoreboard ? 'live' : 'unknown',
  clockSec: scoreboard ? 72 : undefined,
  ...other,
});
const run = (start, score, n = 5) => Array.from({ length: n }, (_, k) => frame(start + k * 300, score));
const views = (prev = [12, 9], current = [3, 4]) =>
  Array.from({ length: 8 }, (_, i) => ({
    roomId: i + 1,
    team: i >= 4 ? 'away' : 'home',
    leadMs: 0,
    frames: i ? run(-4500, null, 16) : [...run(-14200, prev), ...run(-1200, current)],
  }));
const excluded = items => [...matchGroup(items, now).different];
test('等候开局时仅一台在放旧集锦，连续比分不可能来自同一场时不采纳', () => {
  const v = views();
  assert.deepEqual(excluded(v), [1]);
  v[0].frames.push(frame(0, null));
  assert.deepEqual(excluded(v), [1]);
  v[1].frames = [frame(0, [0, 0], { clockSec: null, aliveEnemies: [], gamePhase: 'unknown' })];
  assert.deepEqual(excluded(v), [1]);
  v[0].frames.push(frame(0, [0, 0], { clockSec: 42, gamePhase: 'buy_phase' }));
  assert.deepEqual(excluded(v), []);
});
test('单人正赛、换边、正常加分、小幅读数变化和 3/8 误读不能触发隔离', () => {
  for (const [previous, score] of [
    [
      [5, 2],
      [5, 2],
    ],
    [
      [7, 6],
      [6, 7],
    ],
    [
      [8, 3],
      [8, 4],
    ],
    [
      [5, 4],
      [5, 3],
    ],
    [
      [8, 2],
      [3, 2],
    ],
    [
      [4, 8],
      [3, 4],
    ],
  ]) {
    const v = views(previous, score);
    v[0].frames.at(-1).killBanner = true;
    assert.deepEqual(excluded(v), []);
  }
});
test('首回合、其他人开始比赛、只有单队在等候或断流时不隔离', () => {
  const v = views();
  v[1].frames.push(frame(0, [0, 0], { shop: true, gamePhase: 'buy_phase' }));
  assert.deepEqual(excluded(v), []);
  v[1].frames = [frame(0, [3, 4])];
  assert.deepEqual(excluded(v), []);
  const one = views().map(p => ({ ...p, team: 'A' }));
  assert.deepEqual(excluded(one), []);
  const sparse = views();
  for (const p of sparse.slice(5)) p.frames = [frame(-4000, null)];
  assert.deepEqual(excluded(sparse), []);
});
test('忽略未播帧、旧证据和少量样本，按每路延迟读分', () => {
  const v = views();
  v[0].leadMs = 1300;
  assert.deepEqual(excluded(v), []);
  v[0].leadMs = 0;
  v[0].frames = [...run(-43000, [12, 9]), ...run(-4900, [5, 6], 3), ...run(-1200, [3, 4])];
  assert.deepEqual(excluded(v), []);
});
