import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { DirectorHub } from '../server/director.mjs';
import { DirectorSessions } from '../server/director/sessions.mjs';
import { chooseCamera } from '../server/director/camera.mjs';
import { atTime, sampleMatch, MatchTimeline } from '../server/director/timeline.mjs';
import { Synchronizer, solveOffsets } from '../server/director/sync.mjs';
import { hudChanges, hudOffset } from '../server/director/anchors.mjs';
import { tactics } from '../server/director/tactics.mjs';
import { spikeState } from '../server/director/objective.mjs';
import { sharedFeed, witnessedDuels } from '../server/director/feed.mjs';
import { closePicture, distinctCameras } from '../server/director/mirrors.mjs';
import { matchGroup, resolveScore } from '../server/director/cohort.mjs';

const base = 100000;
test('换流后等新时钟确认再自动切入，迟到的旧画面和声音不能冒用新时钟', t => {
  let buffer = { id: 21, originMs: base - 4000 };
  const hub = new DirectorHub(
    0,
    { find: () => ({ buffer }) },
    { worker: { shutdown() {} }, autoTick: false },
  );
  t.after(() => hub.shutdown());
  const p = {
    ...player(1, []),
    relayId: 21,
    originMs: buffer.originMs,
    leadMs: 2650,
    syncSource: 'audio',
  };
  hub.squad.set(1, p);
  const submit = (relayId, mediaMs) =>
    hub.handleWorkerMessage({ type: 'telemetry', roomId: 1, token: 1, relayId, mediaMs }, base);
  submit(21, 4000);
  buffer = { id: 22, originMs: base - 300 };
  submit(21, 4300);
  assert.equal(p.relayId, 21);
  assert.deepEqual(
    p.frames.map(f => f.mediaMs),
    [4000],
  );
  const stale = hub.getStateSnapshot(base).squad[0];
  assert.equal(stale.relayPending, true);
  assert.equal(stale.leadMs, 0);
  assert.equal(hub.cameras(base, base).players.length, 0);
  hub.handleWorkerMessage({ type: 'source_status', roomId: 1, token: 1, status: 'live', relayId: 22 });
  submit(22, 180);
  submit(21, 4600);
  assert.deepEqual(
    p.frames.map(f => f.mediaMs),
    [180],
  );
  assert.equal(p.relayId, 22);
  assert.ok(!hub.getStateSnapshot(base).squad[0].relayPending);
  const sync = new Synchronizer();
  const squad = new Map([
    [1, p],
    [2, player(2)],
  ]);
  const pair = {
    a: 1,
    b: 2,
    tokenA: 1,
    tokenB: 2,
    relayA: 22,
    relayB: 2,
    mediaDeltaMs: 650,
    confidence: 0.93,
  };
  sync.observeAudio(
    [
      { ...pair, relayA: 21 },
      { ...pair, relayB: 1 },
    ],
    squad,
    base,
  );
  assert.equal(sync.edges.size, 0);
  sync.observeAudio([pair], squad, base);
  assert.equal(sync.edges.size, 1);
});
const frame = (dt, more = {}) => ({
  ts: base + dt,
  alive: true,
  gamePhase: 'live',
  hudVisible: true,
  combatScore: 10,
  ...more,
});
const player = (id, frames = [frame(0)], team = 'A') => ({
  roomId: id,
  uname: 'P' + id,
  leadMs: 0,
  frames,
  team,
  token: id,
  originMs: base,
  relayId: id,
  sourceStatus: 'live',
});
const choose = (p, options = {}) =>
  chooseCamera({
    players: p,
    viewerTime: base,
    currentId: 1,
    delaySec: 8,
    phase: 'live',
    ready: new Set(p.map(s => s.roomId)),
    elapsed: 8500,
    ...options,
  });

test('同侧多路同画面按一个机位投票，优先在播健康机位，切开后恢复独立', () => {
  const same = Buffer.alloc(96, 0xff),
    near = Buffer.from(same),
    different = Buffer.alloc(96, 0xff);
  near.fill(0, 48, 51);
  different.fill(0, 48, 87);
  assert.equal(closePicture(same, near), true);
  assert.equal(closePicture(same, different), false);
  assert.equal(closePicture(Buffer.alloc(96), Buffer.alloc(96)), false);
  const moments = [-980, -660, -340, 0];
  const x = player(
    1,
    moments.map(dt => frame(dt, { picture: same })),
  );
  const y = player(
    2,
    moments.map(dt => frame(dt - 3000, { picture: near })),
  );
  y.leadMs = 3000;
  const z = player(
    3,
    moments.map(dt => frame(dt, { picture: same })),
    'B',
  );
  const current = (at = base, ready = [1, 2, 3]) => distinctCameras([x, y, z], at, 2, new Set(ready));
  assert.deepEqual(current().players, [y, z]);
  assert.deepEqual(current().repeats, new Map([[1, 2]]));
  assert.deepEqual(current(base, [1, 3]).players, [x, z]);
  assert.equal(current(base - 341).players.length, 3);
  for (const dt of [320, 640, 960]) {
    x.frames.push(frame(dt, { picture: different }));
    y.frames.push(frame(dt - 3000, { picture: same }));
  }
  assert.equal(current().players.length, 2);
  assert.equal(current(base + 960).players.length, 3);
});

test('提示音只显示可见的部署节奏，画面消失或证据相互冲突时不猜倒计时', () => {
  const fast = { spikePlanted: true, spikeBeatMs: 500 };
  const one = player(1, [frame(0, { spikeBeatMs: 500 }), frame(300, fast), frame(650)]);
  assert.equal(spikeState([one], base), null);
  assert.equal(spikeState([one], base + 300).beatMs, 500);
  assert.equal(spikeState([one], base + 300).witnessed, false);
  const other = player(2, [frame(300, { ...fast, spikeBeatMs: 1000 })]);
  assert.equal(spikeState([one, other], base + 300).beatMs, null);
  assert.equal(spikeState([one], base + 650), null);
});

test('部署点可以由小地图独立核对，遮挡不丢位置，跨回合清除，冲突留空', () => {
  const active = { spikePlanted: true, spikeElapsedSec: 0 };
  const marker = site => ({ spikeMarker: { kind: 'planted', site } });
  const p = player(1, [
    frame(0, active),
    frame(300, { ...active, minimap: marker('A') }),
    frame(1800, { ...active, spikeElapsedSec: 1.8 }),
    frame(2400),
    frame(8000, active),
  ]);
  assert.equal(spikeState([p], base + 200).site, null);
  assert.equal(spikeState([p], base + 320).site, 'A区');
  assert.equal(spikeState([p], base + 1820).site, 'A区');
  assert.equal(spikeState([p], base + 8100).site, null);
  const conflict = player(2, [frame(300, { ...active, minimap: marker('C') })]);
  assert.equal(spikeState([p, conflict], base + 340).site, null);
  assert.equal(spikeState([p], base + 340).actor, null);
});

test('下包进度跨视角去重，地点文字只来自执行者，晚加入不给部署时刻', () => {
  const bar = { notice: 'plantAlly', zone: 'C区 部署区', objectiveProgress: 0.77 };
  const planted = { notice: 'planted', spikePlanted: true, spikeElapsedSec: 0 };
  const alert = player(1, [frame(-330, bar), frame(0, planted)]);
  const task = {
    ...bar,
    notice: 'plantSelf',
    objectiveConfirmed: true,
    objective: 'plant',
    zone: 'A区 部署区',
    detectedAgent: '幽影',
    objectiveProgress: 0.89,
  };
  const planting = player(2, [frame(-400, task), frame(-60, planted)]);
  planting.leadMs = 60;
  const team = [alert, planting];
  const early = spikeState([alert], base - 1);
  assert.equal(early.kind, 'plant');
  assert.equal(early.actor, null);
  assert.equal(early.site, null);
  assert.equal(spikeState(team, base - 1).progress, 0.89);
  assert.equal(spikeState(team, base - 1).elapsed, undefined);
  const late = spikeState(team, base + 1200);
  assert.equal(late.kind, 'planted');
  assert.equal(late.site, 'A区');
  assert.equal(late.team, 'A');
  assert.equal(late.actor.roomId, 2);
  assert.equal(late.elapsed, 1);
  assert.equal(late.witnessed, true);
  const joined = player(3, [frame(0, planted)]);
  assert.equal(spikeState([joined], base).witnessed, false);
  assert.equal(spikeState([joined], base).actor, null);
  const spectator = player(4, [frame(0, { ...task, spectating: true })]);
  assert.equal(spikeState([spectator], base), null);
  const defusing = player(
    5,
    [
      frame(800, {
        ...task,
        spikePlanted: true,
        notice: 'defuse',
        objective: 'defuse',
        objectiveProgress: 0.21,
        spikeElapsedSec: 0.8,
      }),
    ],
    'B',
  );
  const defuse = spikeState([...team, defusing], base + 830);
  assert.equal(defuse.kind, 'defuse');
  assert.equal(defuse.actor.roomId, 5);
  assert.equal(defuse.progress, 0.21);
  assert.equal(defuse.team, 'B');
  assert.equal(spikeState(team, base + 2000), null);
});

test('拆包进度稳定上升才提前切镜，当前交火和已知击杀优先保留', () => {
  const work = {
    spikePlanted: true,
    objective: 'defuse',
    objectiveConfirmed: true,
    objectiveProgress: 0.1,
  };
  const busy = player(2, [frame(0, work), frame(300, { ...work, objectiveProgress: 0.14 })]);
  const kept = { elapsed: 2800 };
  assert.equal(choose([player(1), busy], kept).roomId, 2);
  assert.equal(choose([player(1, [frame(0, { shooting: true })]), busy], kept), null);
  busy.frames[1].objectiveProgress = 0.1;
  assert.equal(choose([player(1), busy], kept), null);
  busy.frames[1].objectiveProgress = 0.14;
  assert.equal(choose([player(1, [frame(0), frame(1300, { killBanner: true })]), busy], kept), null);
});

test('下包后按两次双方共同播报校时，只见一条或同帧两条时保留未校准状态', () => {
  const duel = (room, delta, foreign) => {
    const a = { killer: '零', victim: '不死鸟', ally: !foreign },
      b = { ...a, victim: '幽影' };
    const rows = [[], [a], [a], [a], [a, b], [a, b], [a, b], [b], [b]];
    return player(
      room,
      rows.map((feed, i) =>
        frame(delta + i * 600, {
          feed,
          feedFresh: true,
          spikePlanted: true,
          scoreboard: foreign ? [3, 4] : [4, 3],
        }),
      ),
      foreign ? 'B' : 'A',
    );
  };
  const first = duel(1, 0, false),
    other = duel(2, 900, true);
  const early = base + 2540,
    now = base + 5900;
  const left = hudChanges(first, 'A', now);
  const right = hudChanges(other, 'A', now);
  assert.equal(left.size, 2);
  const initial = hudChanges(other, 'A', early);
  assert.equal(initial.size, 1);
  assert.equal(hudOffset(left, initial, early), null);
  assert.equal(hudOffset(left, initial, early, 890).delta, 890);
  assert.equal(hudOffset(left, initial, early, -2100), null);
  assert.equal(hudOffset(left, right, now + 30000), null);
  assert.equal(hudOffset(left, right, now).delta, 900);
  const rooms = new Map([
    [1, first],
    [2, other],
  ]);
  new Synchronizer().apply(rooms, now);
  assert.deepEqual([first.leadMs, other.leadMs], [900, 0]);
  assert.equal(first.syncSource, 'hud');
  assert.equal(other.syncSource, 'hud');
  const joined = new Map([...right].map(([k]) => [k, base + 1300]));
  assert.equal(hudOffset(left, joined, now), null);
  assert.equal(hudOffset(left, hudChanges({ ...other, team: 'A' }, 'A', now), now), null);
  const transition = duel(4, 0, false);
  transition.frames[0].clockSec = 14;
  transition.frames[0].spikePlanted = false;
  assert.equal(hudChanges(transition, 'A', now).get('spike'), base + 300);
  transition.frames.push(frame(5500, { gamePhase: 'buy_phase' }));
  assert.equal(hudChanges(transition, 'A', now).size, 0);
});

test('两窗口的就绪机位、主视角及退出互不覆盖，断线重连沿用原时间线', async t => {
  const make = () =>
    new DirectorHub(
      1,
      { find: () => null },
      {
        autoTick: false,
        worker: {
          available: () => true,
          watch() {},
          unwatch() {},
          shutdown() {
            this.stopped = true;
          },
        },
      },
    );
  const session = new DirectorSessions(make(), make, 20);
  t.after(() => session.shutdown());
  const socket = () => Object.assign(new EventEmitter(), { readyState: 1, send() {} });
  const keyA = 'studio-000001',
    keyB = 'studio-000002',
    wsA = socket(),
    wsB = socket();
  const a = session.attach(wsA, keyA);
  a.setSquad([player(1), player(2)], { enabled: true });
  a.reportPlayback([1, 2]);
  a.notifyManualOverride(2);
  const b = session.attach(wsB, keyB);
  b.setSquad([player(3)], { enabled: true });
  b.reportPlayback([3]);
  b.setSquad([]);
  assert.deepEqual([...a.readyReport.ids], [1, 2]);
  assert.equal(a.currentDirectedRoomId, 2);
  wsA.emit('close');
  wsB.emit('close');
  const replacement = socket();
  assert.equal(session.attach(replacement, keyA), a);
  await wait(40);
  assert.equal(a.worker.stopped, undefined);
  assert.equal(b.worker.stopped, true);
  assert.equal(session.views.size, 1);
  replacement.emit('close');
  await wait(40);
  assert.equal(session.views.size, 0);
  assert.equal(a.worker.stopped, true);
});

test('双方播报方向归一，合并多路、识别补枪，画面尚未发生时无事件', () => {
  const first = { ally: true, killer: '零', victim: '幽影' },
    trade = { ally: false, killer: '猎枭', victim: '零' };
  const mirror = h => ({ ...h, ally: !h.ally });
  const a = player(1, [
    frame(0, { feed: [] }),
    frame(600, { feed: [first] }),
    frame(900, { feed: [first], feedFresh: false }),
    frame(1200, { feed: [first] }),
    frame(1800, { feed: [first, trade] }),
  ]);
  const b = player(
    2,
    [
      frame(-300, { feed: [] }),
      frame(320, { feed: [mirror(first)] }),
      frame(1510, { feed: [mirror(trade)] }),
    ],
    'B',
  );
  b.leadMs = 300;
  assert.deepEqual(sharedFeed([a, b], base + 610), []);
  const initial = sharedFeed([a, b], base + 620);
  assert.equal(initial.length, 1);
  assert.equal(initial[0].team, 'A');
  assert.equal(initial[0].ts, base + 600);
  const result = tactics([a, b], base + 1810, ['A', 'B']);
  assert.equal(result.kills.length, 0);
  assert.equal(result.broadcasts.length, 2);
  assert.equal(result.broadcasts[0].tradeMs, 1200);
  assert.equal(result.broadcasts[0].team, 'B');
  assert.equal(result.broadcasts[0].views, 2);
  assert.equal(sharedFeed([a, { ...b, isCoach: true }], base + 2000).length, 0);
  assert.equal(sharedFeed([{ ...a, frames: a.frames.slice(1) }, b], base + 1100).length, 0);
});

test('多人播报需要唯一的选手与本人交火才能引导切镜，不虚增个人击杀计数', () => {
  const shot = { ally: true, killer: '猎枭', victim: '幽影' };
  const one = id =>
    player(id, [frame(0, { feed: [] }), frame(750, { feed: [] }), frame(1600, { feed: [shot] })]);
  const shooter = player(3, [
    frame(0),
    frame(1250, { shooting: true, detectedAgent: '猎枭', detectedAgentConf: 0.54 }),
  ]);
  const p = [one(1), one(2), shooter];
  assert.equal(witnessedDuels(p, base, 4200).get(3), 1600);
  assert.equal(choose(p, { elapsed: 2600 }).roomId, 3);
  assert.equal(tactics(p, base + 2200).kills.length, 0);
  assert.equal(tactics(p, base + 2200).broadcasts[0].roomId, 3);
  assert.equal(choose([...p, { ...shooter, roomId: 4 }]), null);
  shooter.frames[1].shooting = false;
  assert.equal(choose(p), null);
  const alone = one(1);
  alone.frames[1].aliveEnemies = ['幽影', '霓虹'];
  alone.frames.push(frame(2350, { feed: [shot], aliveEnemies: ['霓虹'] }));
  assert.equal(sharedFeed([alone], base + 2400).length, 1);
  alone.frames[3].feedFresh = false;
  assert.deepEqual(sharedFeed([alone], base + 2400), []);
});

test('相同比分下按完整英雄阵容隔离不同对局，允许敌我反向、单个识别误差与残缺名单', () => {
  const allies = ['黑梦', '贤者', '尚勃勒', '幽影', '遐思'],
    enemies = ['不死鸟', '猎枭', '零', '霓虹', '夜露'];
  const row = (id, own, other, team = 'A') =>
    player(
      id,
      [-1200, -900, -600, -300, 0].map(dt =>
        frame(dt, {
          scoreboard: [0, 0],
          clockSec: 95 - Math.round(dt / 1000),
          allyAgents: own,
          enemyAgents: other,
        }),
      ),
      team,
    );
  const wrong = row(1, enemies, allies),
    a = row(2, allies, enemies),
    b = row(3, enemies, allies, 'B');
  const c = row(4, ['霓虹', ...allies.slice(1)], enemies),
    short = row(5, enemies.slice(0, 2), null);
  assert.deepEqual([...matchGroup([wrong, a, b, c, short], base).different], [1]);
  assert.deepEqual([...matchGroup([wrong, a, b], base - 950).different], []);
  new Synchronizer().apply(new Map([wrong, a, b].map(s => [s.roomId, s])), base);
  assert.equal(wrong.syncSource, 'calibrating');
  assert.equal(a.syncSource, 'clock');
  assert.equal(b.syncSource, 'clock');
});

test('观战、黑屏、暂时遮挡和不同对局不得当成交战候选', () => {
  const vod = player(7, [frame(0, { embeddedReplay: true })]);
  assert.deepEqual([...matchGroup([player(1), vod], base).different], [7]);
  assert.equal(matchGroup([player(1), vod], base - 500).different.size, 0);
  const spectating = player(1, [frame(0, { spectating: true }), frame(1200, { killBanner: true })]);
  const live = player(2);
  assert.equal(choose([spectating, live]).roomId, 2);
  assert.equal(choose([spectating, live], { currentId: 2 }), null);
  const blank = player(1, [frame(0, { hudVisible: false, gamePhase: 'unknown' })]);
  assert.equal(choose([blank, live]).roomId, 2);
  blank.frames.unshift(frame(-1500));
  assert.equal(choose([blank, live]), null);
  const match = (id, team, scoreboard) =>
    player(
      id,
      [-1150, -800, -500, -200].map((dt, i) =>
        frame(dt, { clockSec: 82 - Math.floor(i / 2), scoreboard }),
      ),
      team,
    );
  const a = match(1, 'A', [2, 5]),
    b = match(2, 'B', [5, 2]),
    other = match(3, 'A', [5, 2]);
  const streams = [a, other, b];
  assert.deepEqual([...matchGroup(streams, base).different], [3]);
  assert.equal(matchGroup(streams, base - 950).different.size, 0);
  new Synchronizer().apply(new Map(streams.map(s => [s.roomId, s])), base);
  assert.equal(a.syncSource, 'clock');
  assert.equal(b.syncSource, 'clock');
  assert.equal(other.syncSource, 'calibrating');
});

test('预判击杀提前选镜，严禁未缓冲视角、教练和未来播报出现在节目中', () => {
  const waiting = player(1),
    action = player(2, [frame(0), frame(2300, { killBanner: true, notice: 'won' })]);
  const coach = { ...action, isCoach: true, roomId: 3 };
  const rooms = [waiting, action, coach];
  assert.deepEqual(choose(rooms), { roomId: 2, reason: '跟随选手' });
  assert.equal(choose([waiting, coach]), null);
  assert.equal(choose(rooms, { ready: new Set([1, 3]) }), null);
  assert.equal(choose(rooms, { ready: new Set() }), null);
  assert.equal(choose(rooms, { elapsed: 1900 }), null);
  assert.equal(choose(rooms, { phase: 'buy_phase' }), null);
  assert.equal(choose(rooms, { phase: 'post_round' }), null);
  assert.equal(atTime(action, base).killBanner, undefined);
  assert.equal(atTime(action, base + 6500), null);
  assert.equal(choose(rooms, { ready: new Set([2, 3]), elapsed: 0 }).roomId, 2);
  action.leadMs = 2500;
  action.frames.unshift(frame(-2500));
  assert.equal(choose(rooms), null);
});

test('两处先后交火能连续完整看到时，先拍较早的，再给到另一处交火的准备动作', () => {
  const quiet = player(1),
    early = player(2),
    late = player(3);
  for (let at = 200; at <= 4800; at += 200) {
    quiet.frames.push(frame(at));
    early.frames.push(frame(at, { killBanner: at === 800, shooting: at === 600 }));
    late.frames.push(
      frame(at, {
        killBanner: at === 3200,
        shooting: at >= 1800 && at <= 3200,
        enemyInSight: at >= 1800 && at <= 3200,
        combatScore: at >= 1800 ? 96 : 10,
      }),
    );
  }
  const group = [quiet, late, early];
  const shot = choose(group);
  assert.equal(shot.roomId, 2);
  assert.equal(shot.reason, '跟随选手');
  assert.equal(choose(group, { currentId: 2, viewerTime: base + 2000, elapsed: 2000 }), null);
  assert.equal(choose(group, { currentId: 2, viewerTime: base + 2200, elapsed: 2200 }).roomId, 3);
  assert.equal(choose(group, { currentId: 3, viewerTime: base + 4200, elapsed: 2000 }), null);
});

test('同时交火时连杀有优先权，不能追拍已经结束的事件，失去同步的视角留作手动', () => {
  const waiting = player(1);
  const lone = player(2, [
    frame(0),
    frame(1050, { killBanner: true, enemyInSight: true, combatScore: 85 }),
  ]);
  const chain = player(3, [
    frame(0),
    frame(900, { killBanner: true }),
    frame(1250, { killBanner: true }),
  ]);
  assert.equal(choose([waiting, lone, chain]).roomId, 3);
  assert.equal(choose([waiting, lone, chain], { currentId: null }).roomId, 3);
  const old = player(2, [
    frame(-100, { killBanner: true, shooting: true, enemyInSight: true, combatScore: 98 }),
    frame(0),
  ]);
  assert.equal(choose([waiting, old]), null);
  waiting.syncSource = 'audio';
  lone.syncSource = 'audio';
  chain.syncSource = 'partial';
  assert.equal(choose([waiting, lone, chain]).roomId, 2);
  assert.equal(choose([waiting, lone, chain], { ready: new Set([3]) }).roomId, 3);
  assert.equal(choose([waiting, lone, chain], { currentId: 3, elapsed: 700 }), null);
});

test('小地图孤点、隔墙、枪声和语音单独出现都不足以切镜', () => {
  const radar = { selfImminent: true };
  const candidate = player(2, [frame(0, { minimap: radar, combatScore: 98, zone: 'A区 长道' })]);
  candidate.boost = { ts: base };
  const p = [player(1), candidate];
  const calls = [{ zone: 'A区', team: 'A', ts: base }];
  assert.equal(choose(p, { calls }), null);
  candidate.frames.push(frame(330, { minimap: { ...radar, wallBlocked: true }, combatScore: 97 }));
  assert.equal(choose(p, { calls }), null);
  candidate.frames.push(
    frame(640, { minimap: radar, enemyInSight: true, shooting: true, combatScore: 98 }),
  );
  assert.equal(choose(p, { elapsed: 6600 }), null);
  assert.equal(choose(p, { calls }).roomId, 2);
  p[0].frames.unshift(frame(-800, { selfKillByFeed: true, killBanner: true }));
  assert.equal(choose(p), null);
  p[0].frames = [frame(0, { alive: false })];
  assert.equal(choose(p, { elapsed: 2100 }).reason, '切至存活选手');
});

test('保留正在发生的击杀，离开死亡视角，目标交互能进入候选', () => {
  const current = player(1, [frame(0), frame(1200, { killBanner: true })]);
  const next = player(2, [frame(0, { objective: 'defuse' }), frame(400, { objective: 'defuse' })]);
  assert.equal(choose([current, next]), null);
  assert.equal(choose([player(1), next]).reason, '拆包视角');
  const dead = player(2, [frame(0, { alive: false }), frame(1000, { killBanner: true })]);
  assert.equal(choose([player(1), dead]), null);
});

test('倒计时、比分与主客队方向一致，临时只剩一路也可读表', () => {
  const a = player(1, [
    frame(-200, {
      scoreboard: [4, 3],
      clockSec: 74,
      aliveAllies: ['零', '贤者'],
      aliveEnemies: ['霓虹'],
    }),
  ]);
  const b = player(
    2,
    [
      frame(-1200, {
        scoreboard: [3, 4],
        clockSec: 74,
        aliveEnemies: ['零', '贤者'],
        aliveAllies: ['霓虹'],
      }),
    ],
    'B',
  );
  b.leadMs = 1000;
  const s = sampleMatch([a, b], base);
  assert.deepEqual([s.phase, s.clock, s.scoreTotal, s.votes], ['live', 74, 7, 2]);
  assert.equal(sampleMatch([a, player(3, [])], base).clock, 74);
  const summary = tactics([b], base, ['A', 'B']);
  assert.deepEqual([summary.score, summary.home, summary.away, summary.clutch], [[4, 3], 2, 1, true]);
  assert.equal(tactics([a, b], base).sources, 2);
  b.frames.push(frame(-1050, { gamePhase: 'buy_phase' }));
  assert.equal(sampleMatch([a, b], base).phase, 'unknown');
});

test('回合间不把真实开局、下包或持续的短时钟误当作购买提示', () => {
  for (const [clock, spike, delay] of [
    [99, false, 220],
    [null, true, 220],
    [25, false, 2300],
  ]) {
    const m = new MatchTimeline();
    const send = (dt, phase, scoreTotal, seconds, planted = false) =>
      m.update(
        {
          phase,
          scoreTotal,
          clock: seconds,
          votes: 5,
          spike: planted,
        },
        base + dt,
      );
    send(0, 'live', 10, 60);
    send(1000, 'live', 10, 59);
    send(1800, 'post_round', 11, 6);
    send(2650, 'post_round', 11, 5);
    send(10000, 'live', 11, clock, spike);
    assert.ok(send(10000 + delay, 'live', 11, clock, spike).nextRound);
    assert.equal(m.round, 12);
  }
});

test('减员佐证只认可对应的英雄消失，严格跟随显示帧，不泄露后续结果', () => {
  const a = player(1, [
    frame(-600, { aliveEnemies: ['幽影', '零', '贤者'] }),
    frame(0, {
      killBanner: true,
      selfKillByFeed: true,
      killRow: 0,
      feed: [{ row: 0, ally: true, victim: '零' }],
    }),
    frame(300, { aliveEnemies: [] }),
    frame(600, { aliveEnemies: ['零', '贤者'] }),
    frame(900, { aliveEnemies: ['幽影', '贤者'] }),
  ]);
  a.leadMs = 450;
  assert.equal(tactics([a], base + 449).kills.length, 0);
  assert.equal(tactics([a], base + 450).kills[0].victim, '零');
  assert.equal(tactics([a], base + 1349).kills[0].roster, false);
  assert.equal(tactics([a], base + 1350).kills[0].roster, true);
});

test('同步使用最慢到达时间，拒绝跨队语音、失效连接和过期识别结果', () => {
  const result = solveOffsets(
    [1, 2, 3, 4],
    [
      { a: 1, b: 2, delta: 1100, weight: 1 },
      { a: 2, b: 3, delta: -300, weight: 3 },
    ],
  );
  assert.deepEqual(
    [1, 2, 3, 4].map(id => result.get(id)?.leadMs),
    [1100, 0, 300, undefined],
  );
  const sync = new Synchronizer();
  const a = player(1, []),
    b = player(2, []),
    c = player(3, [], 'B');
  const rooms = new Map([
    [1, a],
    [2, b],
    [3, c],
  ]);
  const edge = { a: 1, b: 2, mediaDeltaMs: 640, tokenA: 1, tokenB: 2, confidence: 0.9 };
  sync.observeAudio(
    [
      { ...edge, tokenB: 9 },
      { ...edge, b: 3, tokenB: 3 },
    ],
    rooms,
    base,
  );
  assert.equal(sync.edges.size, 0);
  sync.observeAudio([edge], rooms, base);
  sync.apply(rooms, base);
  assert.equal(a.leadMs, 640);
  assert.equal(a.syncSource, 'audio');
  assert.equal(c.syncSource, 'calibrating');
  b.relayId = 17;
  sync.apply(rooms, base + 6000);
  assert.equal(a.syncSource, 'calibrating');
  assert.equal(sync.edges.size, 0);
});

test('正赛 R16：短暂重连的慢源不能同时拖走稳定机位和教练，稳定后再纳入', () => {
  const sync = new Synchronizer();
  const rooms = new Map([1, 2, 3, 4, 5].map(id => [id, player(id, [])]));
  rooms.get(4).isCoach = true;
  const offsets = [0, 214, 1259, 1470, 0, 1217];
  function observe(ms, lead) {
    const edges = [],
      values = [...offsets];
    values[5] = lead;
    for (const a of rooms.keys())
      for (const b of rooms.keys())
        if (a < b) {
          edges.push({
            a,
            b,
            tokenA: a,
            tokenB: b,
            confidence: 0.95,
            mediaDeltaMs: values[a] - values[b],
          });
        }
    sync.observeAudio(edges, rooms, base + ms);
    sync.apply(rooms, base + ms);
  }
  const reconnect = id =>
    Object.assign(rooms.get(5), { relayId: id, lastSync: 0, leadMs: 0, syncSource: 'calibrating' });
  const stable = () => [1, 2, 3, 4].map(id => rooms.get(id).leadMs);
  for (let t = 0; t < 12000; t += 660) observe(t, 1217);
  assert.deepEqual(stable(), offsets.slice(1, 5));
  // An intermittent new origin would move all established streams by
  // 220ms every tick until the relay dies again.
  reconnect(148);
  for (let t = 13000; t < 17400; t += 660) {
    observe(t, -1650);
    assert.deepEqual(stable(), offsets.slice(1, 5));
    assert.equal(rooms.get(5).syncSource, 'calibrating');
  }
  reconnect(150);
  observe(18000, -1420);
  reconnect(152);
  for (let t = 19000; t < 28500; t += 660) observe(t, 615);
  assert.deepEqual(stable(), offsets.slice(1, 5));
  assert.equal(rooms.get(5).syncSource, 'audio');
  assert.equal(rooms.get(5).leadMs, 615);
  // A genuine, sustained broadcast delay must still become the baseline.
  reconnect(153);
  for (let t = 29000; t < 47500; t += 660) observe(t, -1650);
  assert.ok(stable().every((x, i) => Math.abs(x - offsets[i + 1] - 1650) <= 1));
  assert.equal(rooms.get(5).syncSource, 'audio');
  assert.equal(rooms.get(5).leadMs, 0);
});

test('只有一个选手与教练音轨时，重连后立即用新连接的依据校时', () => {
  const sync = new Synchronizer(),
    a = player(1, []),
    b = { ...player(2, []), isCoach: true };
  const rooms = new Map([
    [1, a],
    [2, b],
  ]);
  for (const [t, lag, relay] of [
    [0, 510, 2],
    [700, 760, 2],
    [7000, 1650, 55],
  ]) {
    if (relay !== b.relayId) Object.assign(b, { lastSync: 0, leadMs: 0, relayId: relay });
    sync.observeAudio(
      [{ a: 1, b: 2, tokenA: 1, tokenB: 2, confidence: 0.95, mediaDeltaMs: lag }],
      rooms,
      base + t,
    );
    sync.apply(rooms, base + t);
    assert.equal(b.syncSource, 'audio');
  }
  assert.ok(a.leadMs > 760);
});

test('一条语音偏移与两条独立校时路径冲突，不能拉动任何一个画面', () => {
  const sync = new Synchronizer();
  const rooms = new Map([1, 2, 3, 4].map(id => [id, player(id, [])]));
  const offsets = [0, 400, 240, 110, 0];
  const edges = [];
  for (const a of rooms.keys())
    for (const b of rooms.keys())
      if (a < b) {
        edges.push({
          a,
          b,
          tokenA: a,
          tokenB: b,
          confidence: 0.87,
          mediaDeltaMs: offsets[a] - offsets[b] + (a === 2 && b === 4 ? 450 : 0),
        });
      }
  sync.observeAudio(edges, rooms, base);
  sync.apply(rooms, base);
  assert.deepEqual(
    [...rooms.values()].map(s => s.leadMs),
    offsets.slice(1),
  );
});

test('连麦主讲人更换，重叠的 24 秒窗口不能把同一回声当作多次独立校时', () => {
  const sync = new Synchronizer(),
    a = player(1, []),
    b = { ...player(2, []), isCoach: true };
  const rooms = new Map([
    [1, a],
    [2, b],
  ]);
  let time = base;
  const send = mediaDeltaMs => {
    const edge = { a: 1, b: 2, tokenA: 1, tokenB: 2, confidence: 0.89, mediaDeltaMs };
    sync.observeAudio([edge], rooms, time);
    sync.apply(rooms, time);
    time += 2000;
    return sync.edges.get('1/2');
  };
  for (let i = 0; i < 6; i++) send(770);
  // The local coach mic leads the shared team voice by 275 ms.
  for (let i = 0; i < 11; i++) {
    const peak = send(1045);
    assert.ok(peak.pending);
    assert.equal(peak.mediaDelta, 770);
    assert.equal(a.leadMs, 770);
  }
  assert.equal(send(769).pending, null);
  assert.equal(a.leadMs, 770);
  // A sustained timing change outlives the original audio window.
  for (let i = 0; i < 13; i++) send(1045);
  assert.equal(sync.edges.get('1/2').mediaDelta, 1045);
  b.relayId++;
  assert.equal(send(0).mediaDelta, 0);
});

test('刚开播时多路交叉验证过的语音时钟，短暂切换主讲人仍能保持一致', () => {
  const sync = new Synchronizer();
  const rooms = new Map([1, 2, 3, 4].map(id => [id, { ...player(id, []), isCoach: id === 4 }]));
  const offsets = [0, 300, 220, 0, 180];
  let now = base;
  const send = changed => {
    const edges = [];
    for (const a of rooms.keys())
      for (const b of rooms.keys())
        if (a < b) {
          if (changed && a === 3 && b === 4) continue;
          const echo = changed && b === 4 ? (a === 1 ? 275 : 375) : 0;
          edges.push({
            a,
            b,
            tokenA: a,
            tokenB: b,
            confidence: 0.88,
            mediaDeltaMs: offsets[a] - offsets[b] + echo,
          });
        }
    sync.observeAudio(edges, rooms, now);
    sync.apply(rooms, now);
    now += 2000;
  };
  for (let i = 0; i < 3; i++) send(false);
  for (let i = 0; i < 10; i++) {
    send(true);
    assert.deepEqual(
      [...rooms.values()].map(s => s.leadMs),
      offsets.slice(1),
    );
  }
  send(false);
  assert.equal(sync.edges.get('1/4').pending, null);
});

test('同一语音延迟反复出现再消失，跨过一次分析窗口也不让教练麦来回跳动', () => {
  const sync = new Synchronizer(),
    a = player(1, []),
    b = { ...player(2, []), isCoach: true };
  const rooms = new Map([
    [1, a],
    [2, b],
  ]);
  let now = base;
  const speak = (offset, count) => {
    for (let i = 0; i < count; i++, now += 2000) {
      sync.observeAudio(
        [{ a: 1, b: 2, tokenA: 1, tokenB: 2, confidence: 0.94, mediaDeltaMs: offset + (i % 2) }],
        rooms,
        now,
      );
      sync.apply(rooms, now);
    }
    return sync.edges.get('1/2');
  };
  // Two speakers with consistent 275 ms separation trade the floor.
  // The third turn lasts longer than the rolling 24 s acoustic window.
  speak(4335, 12);
  for (const count of [8, 6, 16]) {
    const edge = speak(4060, count);
    assert.ok(Math.abs(edge.mediaDelta - 4335) <= 1);
    assert.ok(Math.abs(a.leadMs - 4335) <= 1);
    assert.ok(edge.pending);
    speak(4335, 12);
  }
  // A persistent shift still wins, and a relay change clears all memory.
  assert.ok(Math.abs(speak(4060, 27).mediaDelta - 4060) <= 1);
  b.relayId++;
  assert.equal(speak(4335, 1).mediaDelta, 4335);
});

test('教练尚未出现视频关键帧时即用音频对齐，冻结倒计时不参与校准', () => {
  const hub = new DirectorHub(
    1,
    { find: id => ({ buffer: { id, originMs: base + id * 100 } }) },
    { worker: { shutdown() {} }, autoTick: false },
  );
  const a = player(
    1,
    [-1600, -1200, -800, -400, 0].map(dt => frame(dt, { clockSec: 100 })),
  );
  const b = { ...player(2, []), isCoach: true };
  const c = player(3, a.frames.slice(), 'B');
  for (const p of [a, b, c]) {
    p.originMs = null;
    p.relayId = null;
    hub.squad.set(p.roomId, p);
    hub.handleWorkerMessage({ type: 'source_status', token: p.token, roomId: p.roomId, status: 'live' });
  }
  const audio = { a: 1, b: 2, tokenA: 1, tokenB: 2, confidence: 0.81, mediaDeltaMs: 475 };
  hub.handleWorkerMessage({ type: 'audio_edges', edges: [audio] });
  const now = Date.now();
  hub.sync.apply(hub.squad, now);
  assert.equal(a.leadMs, 575);
  assert.equal(b.frames.length, 0);
  assert.equal(b.syncSource, 'audio');
  assert.equal(c.syncSource, 'calibrating');
  for (const [i, mediaDeltaMs] of [482, 473, 755, 478].entries()) {
    hub.sync.observeAudio([{ ...audio, mediaDeltaMs }], hub.squad, now + 2000 * (i + 1));
    hub.sync.apply(hub.squad, now + 2000 * (i + 1));
    assert.ok(Math.abs(a.leadMs - 575) < 7);
  }
  // The same measurement is valid at a new origin, even between worker
  // messages, but not after a relay generation change.
  b.originMs += 100;
  hub.sync.apply(hub.squad, now + 9000);
  assert.ok(hub.sync.edges.get('1/2').delta >= 670);
  hub.shutdown();
});

test('同一画面下存活选手优先于阵亡观战者，不使用尚未显示的生死或切到未缓冲机位', () => {
  const picture = Buffer.alloc(96, 0xff);
  const moments = [-970, -650, -330, 0];
  const observer = player(
    1,
    moments.map(dt => frame(dt, { picture, spectating: true, alive: false })),
  );
  const shooter = player(
    2,
    moments.map(dt => frame(dt - 600, { picture })),
  );
  shooter.leadMs = 600;
  shooter.frames.push(frame(-420, { picture, alive: false, spectating: true }));
  const group = [observer, shooter];
  const active = distinctCameras(group, base, 1, new Set([1, 2]));
  assert.deepEqual(active.players, [shooter]);
  assert.equal(active.repeats.get(1), 2);
  assert.deepEqual(distinctCameras(group, base, 1, new Set([1])).players, [observer]);
  assert.deepEqual(distinctCameras(group, base + 220, 1, new Set([1, 2])).players, [observer]);
});

test('下包计时消失时仅短暂沿用双方已实测的相对时钟，漂移、断流和跨回合均失效', () => {
  const rooms = [player(1), player(2), player(3, [frame(0)], 'B')];
  for (const p of rooms) p.syncSource = 'audio';
  const at = (dt, phase = 'live') => choose(rooms, { viewerTime: base + dt, phase });
  for (let dt = 0; dt <= 2200; dt += 400) {
    for (const p of rooms) p.frames.push(frame(dt, { spikePlanted: dt >= 1600 }));
    if (dt < 2000) at(dt);
  }
  const shooter = rooms[2];
  shooter.syncSource = 'partial';
  shooter.frames.push(frame(2850, { killBanner: true, spikePlanted: true }));
  assert.equal(at(2000).roomId, 3);
  shooter.originMs += 260;
  assert.equal(at(2000), null);
  shooter.originMs -= 260;
  shooter.relayId++;
  assert.equal(at(2000), null);
  shooter.relayId--;
  assert.equal(at(2000).roomId, 3);
  at(2000, 'buy_phase');
  assert.equal(at(2000), null);
});

test('买枪时短暂打开菜单不换人，持续遮挡时只切即将可见的机位', () => {
  const buy = (dt, shop) => frame(dt, { gamePhase: 'buy_phase', shop });
  const a = player(1, [buy(0, true), buy(900, false)]);
  const b = player(2, [buy(0, false), buy(700, true)]);
  const c = player(3, [buy(0, false), buy(900, false)]);
  const shot = () => choose([a, b, c], { phase: 'buy_phase' });
  assert.equal(shot(), null);
  a.frames[1].shop = true;
  assert.equal(shot().roomId, 3);
});

test('回合结束出现短暂一分差时保留原画面，持续分歧或未见同一比分则隔离', () => {
  const times = [-2800, -2500, -2200, -1750, -1500, -1200, -900, -600, -300, 0];
  const before = player(
    1,
    times.map(dt => frame(dt, { scoreboard: [4, 1] })),
  );
  const after = player(
    2,
    times.map(dt =>
      frame(dt, dt < -950 ? { scoreboard: [1, 4] } : { scoreboard: [2, 4], gamePhase: 'post_round' }),
    ),
    'B',
  );
  const check = () => matchGroup([before, after], base);
  assert.equal(check().players.length, 2);
  for (const t of after.frames) t.scoreboard = [2, 4];
  assert.ok(check().different.has(2));
  for (const t of after.frames) if (t.ts < base - 950) t.scoreboard = [1, 4];
  for (const t of after.frames) t.gamePhase = 'live';
  assert.ok(check().different.has(2));
});

test('同队补枪只在第一处交火已经停止且另一位确有击杀时缩短尾镜', () => {
  const first = player(1, [
    frame(-820, { killBanner: true }),
    frame(0, { takingDamage: true }),
    frame(200),
  ]);
  const next = player(2, [
    frame(0, { shooting: true }),
    frame(570, { killBanner: true, enemyInSight: true, combatScore: 88 }),
  ]);
  assert.equal(choose([first, next]).roomId, 2);
  assert.equal(choose([first, next], { elapsed: 1850 }), null);
  assert.equal(choose([first, { ...next, team: 'B' }]), null);
  first.frames.at(-1).shooting = true;
  assert.equal(choose([first, next]), null);
  first.frames.at(-1).shooting = false;
  first.frames[0].ts = base - 410;
  assert.equal(choose([first, next]), null);
  first.frames[0].ts = base - 820;
  next.frames[1].killBanner = false;
  assert.equal(choose([first, next]), null);
});

test('比分 3 与 8 票数打平时只采用至少两路实际观测且符合上回合进度的读数', () => {
  const pov = (id, scoreboard, team = 'A') =>
    player(
      id,
      [-1200, -850, -450, -120].map(t => frame(t, { scoreboard })),
      team,
    );
  const rooms = [pov(1, [12, 3]), pov(2, [3, 12], 'B'), pov(3, [12, 8]), pov(4, [8, 12], 'B')];
  assert.deepEqual(resolveScore(rooms, base, 19), [12, 8]);
  assert.deepEqual(resolveScore(rooms, base, 15, 'B'), [3, 12]);
  assert.equal(resolveScore(rooms, base, 17), null);
  assert.equal(resolveScore(rooms, base, null), null);
  assert.equal(resolveScore(rooms.slice(0, 3), base, 19), null);
  assert.equal(resolveScore([...rooms, pov(5, [11, 8])], base, 19), null);
});

test('赛后多人画面已离开，单路旧局或两路观战回放不会冒充下一轮，两路新图可以重置', () => {
  const m = new MatchTimeline();
  const emit = (time, phase, scoreTotal, votes = 7) =>
    m.update({ phase, scoreTotal, clock: phase === 'live' ? 99 : 25, votes, spike: false }, base + time);
  emit(0, 'live', 23);
  emit(1000, 'live', 23);
  emit(3000, 'post_round', 24);
  emit(3900, 'post_round', 24);
  emit(7500, 'unknown', null, 0);
  emit(11000, 'unknown', null, 0);
  assert.equal(m.phase, 'unknown');
  for (const [t, phase, score, votes] of [
    [41000, 'buy_phase', null, 1],
    [42900, 'buy_phase', 21, 1],
    [46900, 'live', 21, 1],
    [48000, 'live', 21, 1],
    [51000, 'live', 21, 2],
    [64000, 'buy_phase', 22, 2],
    [70000, 'live', null, 2],
    [79000, 'buy_phase', 0, 1],
    [82000, 'buy_phase', 0, 1],
  ]) {
    const e = emit(t, phase, score, votes);
    assert.ok(e.stale && !e.nextRound);
    assert.equal(m.phase, 'unknown');
    assert.equal(m.round, 24);
  }
  emit(91000, 'buy_phase', 0, 2);
  emit(94000, 'buy_phase', 0, 2);
  assert.equal(m.score, 0);
  emit(109000, 'live', 0, 2);
  emit(109900, 'live', 0, 2);
  assert.equal(m.round, 1);
  assert.equal(m.phase, 'live');
});

test('原本只看一位选手，短暂离开后仍可正常跟随新回合', () => {
  const m = new MatchTimeline();
  const emit = (time, phase, scoreTotal) =>
    m.update({ phase, scoreTotal, clock: 85, votes: 1 }, base + time);
  emit(0, 'live', 8);
  emit(900, 'live', 8);
  emit(1000, 'unknown', null);
  emit(4500, 'unknown', null);
  emit(21000, 'buy_phase', 9);
  emit(22000, 'buy_phase', 9);
  emit(27000, 'live', 9);
  assert.equal(emit(27500, 'live', 9).nextRound, true);
  assert.equal(m.round, 10);
});

test('终场只剩一路延迟的旧下包，不新增第 29 回合，两个独立机位仍能开新图', () => {
  const m = new MatchTimeline();
  const tick = (time, phase, scoreTotal, votes, spike = false) =>
    m.update({ phase, scoreTotal, clock: null, votes, spike }, base + time);
  tick(0, 'live', 27, 10, true);
  tick(980, 'live', 27, 10, true);
  tick(3200, 'live', 28, 9);
  tick(4150, 'live', 28, 9);
  tick(5080, 'post_round', 28, 5);
  tick(6200, 'post_round', 28, 4);
  for (const t of [8800, 9100, 12900, 15250, 21900, 24900]) {
    const event = tick(t, 'live', 27, 1, true);
    assert.ok(event.stale && !event.nextRound);
    assert.equal(m.round, 28);
    assert.equal(m.spike, false);
  }
  assert.equal(m.phase, 'unknown');
  tick(30800, 'buy_phase', 0, 2);
  tick(34000, 'buy_phase', 0, 2);
  assert.equal(m.round, 1);
  assert.equal(m.score, 0);
  tick(56000, 'live', 0, 2);
  tick(56400, 'live', 0, 2);
  assert.equal(m.phase, 'live');
});

test('在播者有交火和多路击杀证据时，最后 269ms 不套用新镜头的预备时间', () => {
  const trade = { ally: true, killer: '零', victim: '雷兹' };
  function group(ts, extra = {}) {
    const read = id =>
      player(id, [
        frame(-1180, { feed: [] }),
        frame(ts - 260, { feed: [] }),
        frame(ts, { feed: [trade] }),
        frame(ts + 400, { feed: [trade], feedFresh: false }),
      ]);
    const actor = player(
      1,
      [-1050, -750, -400, -150, 0, 220, 470, 705].map(d =>
        frame(d, {
          detectedAgent: '零',
          detectedAgentConf: 0.76,
          shooting: true,
          enemyInSight: true,
          ...extra,
        }),
      ),
    );
    const next = player(2, [
      frame(0),
      frame(2250, { killBanner: true, shooting: true, enemyInSight: true }),
    ]);
    return [actor, next, read(3), read(4), read(5)];
  }
  for (const ts of [269, 42, 0, -210, -380]) {
    const p = group(ts);
    assert.equal(choose(p, { elapsed: 2868 }), null, String(ts));
    if (ts < 0) assert.equal(witnessedDuels(p, base, 4200, 2).has(1), false);
  }
  for (const p of [
    group(-1160),
    group(269, { shooting: false, enemyInSight: false }),
    group(269, { detectedAgent: '幽影' }),
    group(269).slice(0, 3),
  ]) {
    assert.equal(choose(p, { elapsed: 2868 })?.roomId, 2);
  }
  const p = group(269);
  assert.equal(choose(p, { ready: new Set([2, 3, 4, 5]) }).roomId, 2);
});
