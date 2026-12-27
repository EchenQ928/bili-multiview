import test from 'node:test';
import assert from 'node:assert/strict';
import { sharedFeed, witnessedDuels } from '../server/director/feed.mjs';
const start = 90000;
function game(end = 8400) {
  return ['幽影', '霓虹', '暮蝶', '猎枭'].map((agent, i) => {
    const leadMs = 310 * i;
    const frames = [];
    for (let dt = -2400; dt <= end + 4200; dt += 300) {
      const dead = i === 2 && dt >= 0 && dt < 1800;
      const shooting = !i && ((dt >= -300 && dt <= 1800) || (dt >= end - 300 && dt <= end + 300));
      const feed = [];
      if ((dt >= 0 && dt <= end - 3600) || (dt >= end && dt < end + 2500))
        feed.push({ killer: '幽影', victim: '暮蝶', ally: i < 2, row: 0 });
      if (dt >= 1500 && dt <= 3900) feed.push({ killer: '幽影', victim: '尚勃勒', ally: i < 2, row: 1 });
      frames.push({
        ts: start + dt - leadMs,
        hudVisible: true,
        alive: !dead,
        gamePhase: 'live',
        shooting,
        enemyInSight: shooting,
        detectedAgent: agent,
        detectedAgentConf: 0.78,
        ammo: dead ? null : 24,
        health: dead ? null : 100,
        feedFresh: true,
        feed,
      });
    }
    return {
      roomId: i + 1,
      team: i < 2 ? 'A' : 'B',
      frames,
      leadMs,
      syncSource: 'audio',
      relayId: i + 1,
      originMs: 50000,
    };
  });
}

test('同一人再次击杀复活的暮蝶，第二次通知可以接替镜头，第一枪不重复', () => {
  const players = game();
  const hits = sharedFeed(players, start + 9900, null);
  assert.deepEqual(
    hits.map(h => [h.ts - start, h.victim]),
    [
      [0, '暮蝶'],
      [1500, '尚勃勒'],
      [8400, '暮蝶'],
    ],
  );
  assert.equal(hits.at(-1).revivedAt, start + 1800);
  assert.equal(hits.at(-1).revivedRoom, 3);
  assert.equal(witnessedDuels(players, start + 6600, 4200).get(1), 1800);
  assert.equal(sharedFeed(players, start + 7800, null).length, 2);
});

test('重复提示缺少复活、对时或新交火证据时只记同一条', () => {
  for (const change of [
    p => p[2].frames.forEach(f => (f.alive = true)),
    p =>
      p[2].frames.forEach(f => {
        if (f.ts + 620 > start) f.health = null;
      }),
    p =>
      p[2].frames.forEach(f => {
        if (f.ts + 620 > start) f.spectating = true;
      }),
    p => p[2].frames.splice(15, 6),
    p => (p[2].frames[15].gamePhase = 'buy_phase'),
    p => (p[2].frames[15].embeddedReplay = true),
    p => (p[2].differentMatch = true),
    p => (p[2].syncSource = 'calibrating'),
    p => p[0].frames.forEach(f => (f.shooting = false)),
    p => (p[1].repeatOf = 1),
    p => p.push({ ...p[2], roomId: 7 }),
  ]) {
    const p = game();
    // In the duplicate-camera case only two independent votes survive.
    p[3].frames.forEach(f => {
      if (f.ts + 930 > start + 6000) f.feedFresh = false;
    });
    change(p);
    assert.equal(
      sharedFeed(p, start + 9900, null).filter(h => h.victim === '暮蝶').length,
      1,
      String(change),
    );
  }
});
