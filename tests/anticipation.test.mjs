import test from 'node:test';
import assert from 'node:assert/strict';
import { features } from '../server/director/anticipation.mjs';
import { chooseCamera } from '../server/director/camera.mjs';

const time = 10100;
function player(id, style = '', opts = {}) {
  const frames = Array.from({ length: 32 }, (_, i) => {
    const delta = i * 200 - 2000;
    const d = Math.max(14, 24 - i);
    const minimap = {
      valid: true,
      selfPt: [0.43, 0.46],
      selfConfidence: 0.95,
      selfLos: false,
      wallBlocked: false,
      enemyPts: style ? [[0.43 + d / 64, 0.46]] : [],
      selfPathDist: style ? d : null,
      coneAlign: 0.93,
    };
    if (style === 'wall') minimap.selfWallBlocked = true;
    if (style === 'reverse') {
      minimap.enemyPts = [[0.43 + (24 - d / 2) / 64, 0.46]];
      minimap.selfPathDist = 24 - d / 2;
    }
    return {
      ts: time + delta,
      gamePhase: 'live',
      alive: true,
      hudVisible: true,
      minimap,
      combatScore: 2,
    };
  });
  return {
    roomId: id,
    relayId: 10 + id,
    team: id % 2 ? 'BZB' : 'BJL',
    syncSource: 'clock',
    leadMs: 0,
    frames,
    ...opts,
  };
}
const choose = (players, forecast, extra = {}) =>
  chooseCamera({
    players,
    forecast,
    currentId: 1,
    viewerTime: time,
    delaySec: 8,
    elapsed: 6400,
    phase: 'live',
    ready: new Set(players.map(p => p.roomId)),
    ...extra,
  });

test('趋势特征只读屏幕时刻以前，准星、受伤、小地图变化、后续击杀分开处理', () => {
  const approaching = player(2, 'near'),
    retreating = player(4, 'reverse');
  const before = features(approaching, time);
  assert.ok(before.stable && before.contact && before.rules > 38);
  for (const f of approaching.frames.filter(f => f.ts > time))
    Object.assign(f, { killBanner: true, enemyInSight: true, takingDamage: true, minimap: null });
  assert.deepEqual(features(approaching, time), before);
  const other = features(retreating, time);
  assert.ok(before.rules > other.rules);
  assert.equal(other.closing, 0);
  Object.assign(approaching.frames[10], {
    shooting: true,
    takingDamage: true,
    enemyInSight: true,
    crosshairBox: [635, 355, 10, 10],
  });
  const direct = features(approaching, time);
  assert.ok(direct.target > 0.9 && direct.pressure > 0.9 && direct.busy);
});

test('隔墙、不同红点、单帧、低置信度、断线或不同步不能伪装成稳定接敌', () => {
  const wall = player(2, 'wall'),
    swapped = player(2, 'near'),
    weak = player(2, 'near');
  swapped.frames[10].minimap.enemyPts = [[0.43, 0.72]];
  weak.frames[10].minimap.selfConfidence = 0.3;
  const only = player(2, 'near');
  for (const f of only.frames.slice(0, 10)) f.minimap.enemyPts = [];
  for (const source of [wall, swapped, weak, only]) assert.equal(features(source, time).contact, false);
  for (const opts of [
    { syncSource: 'calibrating' },
    { isCoach: true },
    { repeatOf: 7 },
    { differentMatch: true },
  ])
    assert.equal(features(player(2, 'near', opts), time), null);
  const late = player(2, 'near');
  late.frames = late.frames.filter(f => f.ts < time - 850);
  assert.equal(features(late, time), null);
});

test('平静期优先正在接敌的选手，尊重预热、持镜和攻击动作', () => {
  const run = (enable, extra) => choose([player(1), player(2, 'near')], enable, extra);
  assert.equal(run(false), null);
  assert.equal(run(true)?.roomId, 2);
  for (const extra of [
    { elapsed: 5100 },
    { ready: new Set([1]) },
    { phase: 'post_round' },
    { phase: 'buy_phase' },
  ])
    assert.equal(run(true, extra), null);
  const one = player(1),
    two = player(2, 'near');
  one.frames[10].takingDamage = true;
  assert.equal(choose([one, two], true), null);
  const other = player(3);
  other.frames[16].killBanner = true;
  assert.equal(choose([player(1), player(2, 'near'), other], true).roomId, 3);
});

test('选手断线或换流后旧轨迹不能带来额外切换', () => {
  const fresh = player(2, 'near');
  for (const f of fresh.frames) f.relayId = fresh.relayId;
  fresh.relayId++;
  assert.equal(choose([player(1), fresh], true), null);
  const stale = player(2, 'near');
  stale.frames = stale.frames.slice(0, 6);
  assert.equal(choose([player(1), stale], true), null);
});

test('双方都认可的走廊可用于预判，保持原小地图空白，拒绝穿墙、错图、错阵容与未来数据', async () => {
  const { sharedRoute, advancing } = await import('../server/director/routes.mjs');
  const a = player(1),
    b = player(2);
  for (const room of [a, b]) {
    const left = a === room;
    for (const [i, f] of room.frames.entries()) {
      Object.assign(f, {
        detectedAgent: left ? '零' : '幽影',
        detectedAgentConf: 0.94,
        aliveEnemies: [left ? '幽影' : '零'],
        scoreboard: left ? [4, 8] : [8, 4],
      });
      Object.assign(f.minimap, {
        layout: { key: 'floor-1', contrast: 0.53, inliers: 18, matrix: [1, 0, 0, 0] },
        selfPt: [left ? 0.3 : 0.3 + Math.max(10, 20 - i) / 64, 0.5],
        coneVec: [left ? 1 : -1, 0],
      });
      Object.defineProperty(f, 'floorMask', { value: Buffer.alloc(512, 255) });
    }
  }
  const frame = a.frames[10],
    peer = b.frames[10];
  const snapshot = JSON.stringify(frame);
  const track = features(a, time, [a, b]);
  assert.equal(track.projected, true);
  assert.equal(track.contact, true);
  assert.equal(JSON.stringify(frame), snapshot);
  assert.deepEqual(frame.minimap.enemyPts, []);
  assert.equal(sharedRoute(a, frame, [{ ...b, frames: b.frames.slice(11) }]), null);
  peer.floorMask.fill(0);
  assert.equal(sharedRoute(a, frame, [b]), null);
  peer.floorMask.fill(255);
  peer.minimap.layout.key = 'other';
  assert.equal(sharedRoute(a, frame, [b]), null);
  peer.minimap.layout.key = 'floor-1';
  peer.aliveEnemies = [];
  assert.equal(sharedRoute(a, frame, [b]), null);
  frame.minimap.trails = [
    {
      side: 'self',
      spanMs: 1500,
      points: [
        [0.12, 0.5],
        [0.17, 0.5],
        [0.25, 0.5],
      ],
    },
  ];
  assert.ok(advancing(frame, [0.43, 0.5]) > 0.7);
  assert.equal(advancing(frame, [0.11, 0.5]), 0);
});
