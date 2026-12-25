import test from 'node:test';
import assert from 'node:assert/strict';
import { presentSnapshot, teamGraphics } from '../src/services/broadcast.js';
import { totals } from '../src/services/scorecard.js';

const teams = ['BZB', 'BJL'];
const names = ['霓虹', '零', '猎枭', '黑梦', '暮蝶'];
const roster = teams.flatMap((team, i) =>
  names.map((name, n) => ({ roomId: 5 * i + n + 1, team, uname: team + (n + 1) })),
);
const view = (room, ts, change = {}) => ({
  ...room,
  detectedAgent: names[(room.roomId - 1) % 5],
  agent: names[(room.roomId - 1) % 5],
  telemetry: { ts, gamePhase: 'live', hudVisible: true, alive: true, health: 85, ...change },
});
const hit = { ts: 1000, team: teams[0], killer: '霓虹', victim: '零', views: 4 };
function step(last, viewerTime, opts = {}) {
  const {
    round = 1,
    phase = 'live',
    home = names,
    away = names,
    kills = [],
    broadcasts = [],
    squad,
  } = opts;
  return presentSnapshot(last, {
    viewerTime,
    roundNumber: round,
    matchPhase: phase,
    squad: squad || roster.map(r => view(r, viewerTime)),
    tactics: {
      teams,
      home: home.length,
      away: away.length,
      homeAgents: home,
      awayAgents: away,
      sources: 8,
      kills,
      broadcasts,
    },
  });
}
const entries = s => Object.fromEntries(s.squad.map(r => [r.roomId, r]));
const rows = (s, main = 1, list = roster) =>
  teamGraphics(s, entries(s), main, list).flatMap(w => w.lineup);
const stats = s => rows(s).map(r => [r.kills, r.deaths]);
const events = s => s.onAir.book.events;

test('同一条播报跨机位、重复帧、本人确认只增加一次，双方同英雄分开计数', () => {
  const start = step(null, 200, { phase: 'buy_phase' });
  const a = step(start, 1000, { broadcasts: [hit, hit] });
  const vote = { ...hit, ts: 1540, roomId: 1, confirmed: true, killer: null };
  const b = step(a, 1560, { kills: [vote], broadcasts: [hit] });
  const c = step(b, 5500, { kills: [vote], broadcasts: [{ ...hit, ts: 5300 }, hit] });
  assert.equal(events(c).length, 1);
  assert.equal(events(c)[0].roomId, 1);
  const scores = stats(c);
  assert.deepEqual(scores[0], [1, 0]);
  assert.deepEqual(scores[6], [0, 1]);
  assert.deepEqual(scores[1], [0, 0]);
  assert.deepEqual(scores[5], [0, 0]);
  assert.equal(rows(c)[0].roundKills, 1);
  assert.equal(events(a)[0].roomId, null);
  assert.equal(c.onAir.book.partial, false);
});

test('快速多杀逐一入账，迟到的单路信息、未来画面、准备期残留和镜像不计', () => {
  const a = step(null, 900, { phase: 'buy_phase', broadcasts: [{ ...hit, ts: 800 }] });
  const b = step(a, 1700, {
    broadcasts: [
      hit,
      { ...hit, victim: '猎枭', ts: 1100 },
      { ...hit, victim: '黑梦', ts: 1450 },
      { ...hit, ts: 1701, victim: '暮蝶' },
      { ...hit, views: 1, victim: '霓虹' },
    ],
    squad: roster.map(r => ({ ...view(r, 1700), repeatOf: r.roomId === 4 ? 1 : null })),
    kills: [{ ...hit, victim: '暮蝶', confirmed: true, roomId: 4 }],
  });
  assert.equal(events(b).length, 3);
  assert.equal(rows(b)[0].roundKills, 3);
  assert.deepEqual(totals(b.onAir.book, teams, 1070).scores['BZB/霓虹'].kills, 1);
  const c = step(b, 29000, { round: 2, phase: 'buy_phase', broadcasts: [hit] });
  assert.equal(rows(c)[0].roundKills, 0);
  assert.equal(rows(c)[0].kills, 3);
  const d = step(c, 32800, { round: 2, broadcasts: [{ ...hit, ts: 32700 }] });
  assert.equal(rows(d)[0].kills, 4);
  assert.equal(rows(d)[6].deaths, 2);
  assert.equal(d.onAir.book.partial, true);
});

test('仅在看到阵亡及持续复活之后才允许同一回合再击杀同一英雄', () => {
  const away = names.filter(a => a !== '零');
  let s = step(null, 400);
  s = step(s, 1100, { away, broadcasts: [hit] });
  s = step(s, 2500, { away });
  s = step(s, 6300);
  s = step(s, 7200);
  s = step(s, 9800, { away, broadcasts: [{ ...hit, ts: 9750, views: 4 }] });
  assert.equal(rows(s)[6].deaths, 2);
  assert.equal(rows(s)[0].roundKills, 2);
  s = step(s, 13400, { away, broadcasts: [{ ...hit, ts: 9750, views: 4 }] });
  assert.equal(rows(s)[0].roundKills, 2);
});

test('名单稳定，只有四个英雄锁定后才推断第五人，观战高亮实际选手，错误映射留空', () => {
  const squad = roster.filter(p => p.roomId % 5 !== 0);
  const a = step(null, 1000, {
    squad: squad.map(r => view(r, 1000)),
    broadcasts: [{ ...hit, victim: '暮蝶' }],
  });
  assert.equal(rows(a)[9].deaths, null);
  const b = step(a, 1800, { squad: squad.map(r => view(r, 1800)) });
  assert.equal(rows(b)[9].deaths, 1);
  assert.equal(rows(b)[9].inferred, true);
  const c = step(b, 2400, {
    squad: squad.map(r =>
      view(r, 2400, r.roomId === 1 ? { spectating: true, observedAgent: '零', alive: false } : {}),
    ),
  });
  assert.deepEqual(
    rows(c)
      .filter(p => p.pov)
      .map(p => p.id),
    [2],
  );
  assert.deepEqual(
    rows(c).map(p => p.id),
    roster.map(r => r.roomId),
  );
  assert.ok(!Object.hasOwn(rows(c)[0], 'health'));
  const stale = { ...c, viewerTime: c.viewerTime + 3000 };
  assert.deepEqual(
    rows(stale)
      .filter(p => p.pov)
      .map(p => p.id),
    [1],
  );
  const d = step(null, 3000, {
    squad: squad.map(r => ({ ...view(r, 3000), agent: '零', detectedAgent: '零' })),
  });
  assert.equal(rows(d)[9].inferred, false);
  assert.equal(rows(d)[0].deaths, null);
});

test('换边保留统计，新图清零，断线中途接入明确标为部分数据', () => {
  const a = step(null, 1300, { round: 12, broadcasts: [hit] });
  const b = step(a, 3000, { round: 13, phase: 'buy_phase' });
  const c = step(b, 5000, { round: 1, phase: 'buy_phase' });
  assert.equal(a.onAir.book.partial, true);
  assert.equal(rows(b)[0].kills, 1);
  assert.equal(events(c).length, 0);
  assert.equal(c.onAir.book.partial, false);
});

test('单边仅展示本队五个固定位置，三路在线与教练同看也可识别对方击杀', async () => {
  const { tactics } = await import('../server/director/tactics.mjs');
  const rosterA = roster.slice(0, 5);
  const live = rosterA.filter(r => [1, 3, 5].includes(r.roomId));
  const frames = [{ ts: 1000 }, { ts: 1510 }, { ts: 2100 }, { ts: 2490 }].map(f => ({
    ...f,
    hudVisible: true,
    alive: true,
    feedFresh: true,
    gamePhase: 'live',
    aliveAllies: f.ts >= 2100 ? names.filter(n => n !== '猎枭') : names,
    aliveEnemies: f.ts >= 2100 ? names.filter(n => n !== '黑梦') : names,
    feed:
      f.ts >= 1510
        ? [
            { row: 1, killer: '霓虹', victim: '黑梦', ally: true },
            { row: 2, killer: '霓虹', victim: '猎枭', ally: false },
          ]
        : [],
  }));
  const players = live.map((r, k) => ({
    ...r,
    leadMs: 0,
    frames: frames.map(f => ({ ...f, detectedAgent: names[k * 2], detectedAgentConf: 0.76 })),
  }));
  const coach = { roomId: 38, team: 'BZB', isCoach: true, uname: '教练' };
  const sample = (prev, now, cameras = players) =>
    presentSnapshot(prev, {
      viewerTime: now,
      matchPhase: 'live',
      roundNumber: 3,
      squad: [...live.map(r => view(r, now, { carryingSpike: r.roomId === 1 })), coach],
      tactics: tactics(cameras, now, ['BZB']),
    });
  let s = sample(null, 1000);
  s = sample(s, 2100);
  s = sample(s, 2490);
  assert.deepEqual(s.tactics.teams, ['BZB']);
  assert.equal(s.tactics.broadcasts.find(e => e.team === null).victim, '猎枭');
  const wings = teamGraphics(s, entries(s), 1, [...rosterA, coach]);
  assert.equal(wings.length, 1);
  assert.equal(wings[0].role, 'attack');
  assert.deepEqual(
    wings[0].lineup.map(p => p.id),
    [1, 2, 3, 4, 5],
  );
  assert.equal(wings[0].lineup[0].kills, 1);
  assert.equal(wings[0].lineup[2].deaths, 1);
  assert.equal(wings[0].lineup[1].deaths, null);
  assert.equal(wings[0].lineup[3].kills, null);
  assert.equal(wings[0].lineup.filter(p => p.pov).length, 1);
  assert.equal(events(s).length, 2);
  const one = sample(null, 2490, players.slice(0, 1));
  assert.equal(events(one).length, 2);
  assert.equal(teamGraphics(s, entries(s), 38, rosterA).length, 0);
  const reset = step(s, 3100, { round: 3 });
  assert.equal(events(reset).length, 0);
});

test('单边排除对手来源不确定的播报，未开局不给侧栏，拒绝教练和非本场房间', () => {
  const squad = [view(roster[0], 1000)];
  const tactics = {
    teams: ['BZB'],
    home: 5,
    away: 5,
    homeAgents: names,
    awayAgents: names,
    sources: 1,
    broadcasts: [
      { ...hit, team: null, views: 1 },
      { ...hit, team: null, roomId: 1 },
      { ...hit, team: 'BJL' },
    ],
  };
  const data = { viewerTime: 1000, squad, roundNumber: 1, matchPhase: 'live', tactics };
  const s = presentSnapshot(null, data);
  assert.equal(events(s).length, 0);
  assert.equal(rows(s).length, 5);
  assert.equal(rows(presentSnapshot(s, { ...data, matchPhase: 'unknown' })).length, 0);
  assert.equal(teamGraphics(s, { 1: { ...squad[0], differentMatch: true } }, 1, roster).length, 0);
});
