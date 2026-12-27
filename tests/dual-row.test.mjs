import test from 'node:test';
import assert from 'node:assert/strict';
import { sharedFeed } from '../server/director/feed.mjs';

function burst({
  paired = false,
  own = false,
  more = false,
  late = false,
  alias = false,
  roster = false,
  offset = 400,
} = {}) {
  const first = { killer: '甲', victim: '乙', row: 0 },
    other = { killer: '甲', victim: '丙', row: 1 };
  return Array.from({ length: 6 }, (_, i) => {
    const team = i < 3 ? 'A' : 'B',
      ally = team === 'A';
    const frame = (ts, feed, extra = {}) => ({
      ts,
      feed: feed.map(f => ({ ...f, ally })),
      hudVisible: true,
      gamePhase: 'live',
      alive: true,
      feedFresh: true,
      aliveEnemies: ['乙', '丙', '丁'],
      ...extra,
    });
    const frames = [frame(9700, [])];
    if (i < 4) frames.push(frame(10000, [first]));
    if (i >= 4 || (more && i === 3)) frames.push(frame(10000 + offset, [other]));
    if (own && i === 0)
      frames.push(frame(10200, [], { killBanner: true, detectedAgent: '甲', killDetails: [other] }));
    if (paired && i === 4)
      frames.push(frame(10600, [first, { ...other, row: alias ? 0 : 1 }], { feedFresh: !late }));
    if (roster && i === 4) frames.push(frame(10600, [], { aliveAllies: ['丁'] }));
    if (roster && i === 4) frames[0].aliveAllies = ['乙', '丙', '丁'];
    return { roomId: i + 1, team, leadMs: 0, frames };
  });
}
const names = (players, ms = 10800) => sharedFeed(players, ms).map(h => h.victim);
test('同一次开火的头像分歧不能变成第二次击杀', () => {
  assert.deepEqual(names(burst()), ['乙']);
  assert.deepEqual(names(burst({ paired: true, alias: true })), ['乙']);
  assert.deepEqual(names(burst({ paired: true, late: true })), ['乙']);
  assert.deepEqual(names(burst({ paired: true }), 10500), ['乙']);
  assert.deepEqual(names(burst().slice(2)), ['乙', '丙']);
});
test('真实速杀可由同屏两行、本人标记、多人交叉或独立阵亡变化证明', () => {
  for (const patch of [
    { paired: true },
    { own: true },
    { more: true },
    { roster: true },
    { offset: 950 },
  ])
    assert.deepEqual(names(burst(patch), 11200), ['乙', '丙'], JSON.stringify(patch));
});

test('准星机位稍晚识别时只接受时窗内的本人同目标击杀，镜像与嵌套回放不能贡献一票', () => {
  const base = burst().slice(0, 2);
  const shot = { row: 0, killer: '甲', victim: '乙' };
  const shooter = {
    roomId: 7,
    team: 'A',
    leadMs: 260,
    frames: [
      { ts: 9440, hudVisible: true, alive: true, gamePhase: 'live' },
      {
        ts: 10040,
        hudVisible: true,
        alive: true,
        gamePhase: 'live',
        detectedAgent: '甲',
        detectedAgentConf: 0.53,
        killBanner: true,
        killDetails: [shot],
        shooting: true,
      },
    ],
  };
  const at = (until, patch = {}, prior = {}, player = {}) =>
    sharedFeed(
      [
        ...base,
        {
          ...shooter,
          ...player,
          frames: [
            { ...shooter.frames[0], ...prior },
            { ...shooter.frames[1], ...patch },
          ],
        },
      ],
      until,
    )[0]?.roomId;
  assert.equal(at(10299), null);
  assert.equal(at(10300), 7);
  for (const patch of [
    { embeddedReplay: true },
    { shop: true },
    { spectating: true },
    { alive: false },
    { detectedAgentConf: 0.44 },
    { killBanner: false },
    { ts: 10441 },
    { killDetails: [{ ...shot, victim: '丙' }] },
  ])
    assert.equal(at(11000, patch), null, JSON.stringify(patch));
  assert.equal(at(11000, {}, { detectedAgent: '丙', detectedAgentConf: 0.55 }), null);
  assert.equal(at(11000, {}, {}, { repeatOf: 1 }), null);
  assert.deepEqual(sharedFeed([base[0], { ...base[1], repeatOf: 1 }, shooter], 11000), []);
  assert.equal(sharedFeed([...base, shooter, { ...shooter, roomId: 8 }], 11000)[0].roomId, null);
});
