import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseCamera } from '../server/director/camera.mjs';
import { DirectorHub } from '../server/director.mjs';

const start = 1_000_000;
function rig(phase = 'unknown', score = [0, 0]) {
  let now = start;
  const players = [11, 12, 21, 22].map(roomId => ({
    roomId,
    team: roomId < 20 ? 'A' : 'B',
    sourceStatus: 'live',
    frames: [],
    leadMs: roomId === 21 ? 2300 : 0,
    syncSource: roomId >= 20 ? 'partial' : 'audio',
    syncConf: roomId % 10 === 1 ? 90 : 80,
  }));
  const ready = new Set(players.map(p => p.roomId));
  const fill = (span = 250, elapsed = 0) => {
    for (const p of players)
      for (let dt = 250; dt <= span; dt += 250) {
        p.frames.push({
          ts: now - span + dt - p.leadMs,
          hudVisible: phase === 'buy_phase',
          alive: true,
          gamePhase: phase,
          clockSec: phase === 'buy_phase' ? 41 - elapsed : null,
          scoreboard: p.team === 'A' ? [...score] : [...score].reverse(),
        });
      }
  };
  fill(18500);
  const read = (args = {}) =>
    chooseCamera({
      players,
      phase,
      ready,
      currentId: 11,
      viewerTime: now,
      delaySec: 8,
      elapsed: 18500,
      ...args,
    });
  const tick = () => {
    now += 250;
    fill();
  };
  return { players, read, tick, ready };
}

test('赛前在两队间低频轮换，同队优先此前没上镜的选手，使用各自同步时钟', () => {
  const { read, tick } = rig();
  assert.equal(read({ elapsed: 16500 }), null);
  let current = 11,
    elapsed = 18000;
  const shots = [];
  for (let i = 0; i < 218; i++) {
    const decision = read({ currentId: current, elapsed });
    if (decision) {
      current = decision.roomId;
      shots.push([i * 250, current]);
      elapsed = 0;
    }
    tick();
    elapsed += 250;
  }
  assert.deepEqual(shots, [
    [0, 21],
    [17000, 12],
    [34000, 22],
    [51000, 11],
  ]);
});

test('首回合、换边准备、长暂停可切对侧，日常买枪、短暂丢失 HUD 以及非比赛画面不切', () => {
  for (const score of [
    [0, 0],
    [8, 4],
    [4, 3],
  ]) {
    const { read, players } = rig('buy_phase', score);
    assert.equal(read({ elapsed: 12000 }), null);
    assert.equal(read().roomId, 21);
    for (const s of players)
      for (const f of s.frames) f.clockSec = 26 + Math.floor((start - f.ts - s.leadMs) / 1000);
    if (score[0] === 4) assert.equal(read(), null);
    else assert.equal(read().roomId, 21);
    for (const s of players) s.frames.at(-1).clockSec = 10;
    assert.equal(read(), null);
  }
  const { read, players } = rig();
  players[0].frames.at(-9).gamePhase = 'live';
  players[0].frames.at(-9).hudVisible = true;
  assert.equal(read(), null);
  assert.equal(read({ phase: 'post_round' }), null);
});

test('正赛换边 9 比 3：长镜头跟完收尾，双方稳定进入买枪后切到另一边', () => {
  const halftime = () => {
    const { players, read } = rig('buy_phase', [9, 3]);
    for (const p of players)
      for (const f of p.frames) {
        const age = start - f.ts - p.leadMs;
        f.gamePhase = age >= 8500 ? 'live' : age >= 4500 ? 'post_round' : 'buy_phase';
        f.clockSec = f.gamePhase === 'buy_phase' ? 39 + Math.floor(age / 1000) : null;
      }
    return { players, read };
  };
  const { read } = halftime();
  assert.equal(read({ elapsed: 28000 }).roomId, 21);
  assert.equal(read({ elapsed: 10500 }), null);
  for (const issue of ['contact', 'stale', 'newScore', 'short']) {
    const { players, read } = halftime();
    if (issue === 'contact') players[1].frames.at(-13).gamePhase = 'live';
    for (const p of players.slice(2)) {
      if (issue === 'stale') p.frames.splice(0, p.frames.length - 10);
      if (issue === 'newScore') for (const f of p.frames.slice(0, -8)) f.scoreboard = [3, 8];
    }
    if (issue === 'short') for (const p of players) p.frames.at(-1).clockSec = 32;
    assert.equal(read(), null, issue);
  }
});

test('临近开打、残留交火、单边、未就绪、重复与非比赛机位都不能触发赛间切镜', () => {
  for (const block of [
    'isCoach',
    'isOb',
    'repeatOf',
    'differentMatch',
    'embeddedReplay',
    'shop',
    'spectating',
    'old',
    'wrong',
    'future',
    'offline',
    'unready',
    'single',
  ]) {
    const { players, read, ready } = rig('buy_phase', [7, 5]);
    for (const s of players.slice(2)) {
      const f = s.frames.at(-1);
      if (block === 'old') s.frames.splice(-9);
      else if (block === 'future') s.frames.push({ ...f, ts: f.ts + 1200, gamePhase: 'live' });
      else if (block === 'wrong') f.scoreboard = [7, 5];
      else if (block === 'offline') s.sourceStatus = 'reconnecting';
      else if (block === 'unready') ready.delete(s.roomId);
      else if (block === 'single') s.team = 'A';
      else if (['embeddedReplay', 'shop', 'spectating'].includes(block)) f[block] = true;
      else s[block] = true;
    }
    assert.equal(read(), null, block);
  }
  const { read, players } = rig('buy_phase');
  players[0].frames.push({ ...players[0].frames.at(-1), ts: start + 3800, gamePhase: 'live' });
  assert.equal(read(), null);
});

test('实际导播台只在自动模式轮换，用户接管时不发切镜消息', () => {
  const { players, ready } = rig();
  const desk = new DirectorHub(0, { find: () => null }, { worker: {}, autoTick: false });
  const events = [];
  desk.broadcast = m => events.push(m);
  desk.enabled = true;
  desk.currentDirectedRoomId = 11;
  desk.squad = new Map(players.map(s => [s.roomId, s]));
  const now = start + desk.delaySec * 1000;
  desk.lastSwitchAt = now - 18000;
  desk.readyReport = { ts: now, ids: ready };
  desk.manual = true;
  desk.tickDirector(now);
  assert.equal(desk.currentDirectedRoomId, 11);
  assert.equal(events.length, 0);
  desk.manual = false;
  desk.clients.add({});
  desk.lastState = now;
  desk.tickDirector(now + 440);
  assert.equal(desk.currentDirectedRoomId, 21);
  assert.deepEqual(
    events.map(e => e.type),
    ['director_switch', 'director_state'],
  );
  assert.equal(events[0].withState, true);
  assert.equal(events[1].data.serverTime, events[0].ts);
  assert.equal(events[1].data.currentDirectedRoomId, 21);
  assert.equal(events[1].data.squad.find(p => p.roomId === 21).leadMs, 2300);
  assert.equal(desk.lastState, now + 440);
});
