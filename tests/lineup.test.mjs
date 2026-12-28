import test from 'node:test';
import assert from 'node:assert/strict';
import { localSchedule, season, dayText, timeText } from '../server/season/catalog.js';
import { createScheduleReader, parseSchedule } from '../server/season/schedule.mjs';
import { normalizeSquad } from '../server/director/roster.mjs';
import {
  parseRoomInput,
  parseSelection,
  roomFields,
  customDivision,
  customTeams,
} from '../server/season/rooms.js';
import { createRoomReader } from '../server/season/custom.mjs';
import { rosterFrom, createRosterReader } from '../server/season/roster.mjs';
import {
  defaultRoster,
  lineups,
  mergeRoster,
  pickFixture,
  scheduleSelection,
  standbyCamera,
} from '../src/services/match.js';
import { TimedFeed, chatRoomIds } from '../src/services/TimedFeed.js';

test('抖音机位不订阅同名 B 站弹幕，换源过程中以实际播放来源为准', () => {
  const players = [{ roomId: 1 }, { roomId: 2, platform: 'douyin' }, { roomId: 3 }];
  assert.deepEqual(chatRoomIds(players, {}), [1, 3]);
  assert.deepEqual(
    chatRoomIds(players, { 1: { platform: 'douyin' }, 2: { platform: 'bilibili' } }),
    [2, 3],
  );
  assert.deepEqual(chatRoomIds(players, { 2: { platform: 'bilibili' } }), [1, 2, 3]);
});

const fixtureRow = f => ({
  id: f.id,
  season_id: season.id,
  start_time: f.start / 1000,
  home: { id: f.homeId },
  away: { id: f.awayId },
  game_stage: '循环赛',
  contest_status: 1,
});
const calendar = rows => ({ code: 0, data: { next: -1, prev: -1, history: [], future: rows } });

test('赛历仅接受完整的同赛事对局，先选正在打的一场，跨时区统一用北京时间', () => {
  const [a, b] = localSchedule.fixtures.map(fixtureRow);
  const games = parseSchedule(calendar([b, a, { ...b, contest_status: 2 }]));
  assert.equal(games[0].id, a.id);
  assert.equal(pickFixture(games).id, b.id);
  assert.equal(scheduleSelection(games, a.id).current.id, a.id);
  assert.equal(dayText(Date.UTC(2026, 11, 24, 16)), '12月25日 周五');
  assert.equal(timeText(Date.UTC(2026, 11, 24, 16)), '00:00');
  assert.throws(() => parseSchedule(calendar([{ ...a, season_id: 321 }])));
  assert.throws(() => parseSchedule(calendar([a, { ...a, start_time: a.start_time + 300 }])));
  assert.throws(() => parseSchedule(calendar([])));
});

test('赛历和名单请求合并，刷新失败仍可用最近一次结果', async () => {
  let now = 100000,
    reads = 0,
    fail = false;
  const [f] = localSchedule.fixtures;
  const schedule = createScheduleReader(
    async () => {
      reads++;
      if (fail) throw Error();
      return calendar([fixtureRow(f)]);
    },
    () => now,
  );
  await Promise.all([schedule(), schedule(), schedule()]);
  assert.equal(reads, 1);
  now += 200000;
  fail = true;
  const last = await schedule();
  assert.ok(last.stale);
  assert.equal(last.fixtures[0].id, f.id);
  const player = defaultRoster.find(m => m.role === '师父');
  let requests = 0;
  fail = false;
  const roster = createRosterReader(
    async () => {
      requests++;
      if (fail) throw Error();
      return { [player.uid]: { live_status: 1, area_id: 88, area_name: '其他分区' } };
    },
    () => now,
  );
  await Promise.all([roster(), roster(true), roster(true)]);
  assert.equal(requests, 1);
  await roster(true);
  assert.equal(requests, 1);
  now += 30000;
  fail = true;
  const result = await roster();
  assert.equal(requests, 2);
  assert.ok(result.stale);
  assert.equal(result.allMembers.find(m => m.uid === player.uid).liveStatus, 1);
});

test('不依赖开播分区，排除轮播，保留对阵顺序和每队语音选择', () => {
  const members = defaultRoster.map(m => ({ ...m, liveStatus: 1 }));
  const match = { teamA: 'BZB', teamB: 'BJL', division: '师父' };
  const desk = lineups(match, members, {});
  assert.equal(desk.players.length, 10);
  assert.deepEqual(
    desk.pair.map(r => r.roomId),
    [5236391, 1508259],
  );
  const voice = lineups(match, members, { [desk.sides[0].voiceKey]: 0 });
  assert.deepEqual(
    voice.pair.map(r => r.roomId),
    [1508259],
  );
  assert.equal(lineups({ ...match, teamB: '' }, members, {}).players.length, 5);
  const index = Object.fromEntries(members.map(p => [p.uid, { live_status: 2, area_name: '无畏契约' }]));
  assert.equal(lineups(match, rosterFrom(index), {}).players.length, 0);
});

test('缺席一次继续播，连续两次下线后释放，直播间号更新不保留旧流', () => {
  const old = [
    { roomId: 1, uid: 4, liveStatus: 1 },
    { roomId: 2, uid: 5, liveStatus: 1 },
  ];
  const incoming = [{ ...old[0], liveStatus: 0 }];
  const first = mergeRoster(old, incoming, true);
  assert.ok(first.every(m => m.liveStatus === 1 && m.missing));
  assert.deepEqual(mergeRoster(first, incoming, true), incoming);
  assert.equal(
    mergeRoster(old, [{ ...old[1], roomId: 3 }], true).some(m => m.roomId === 2),
    false,
  );
  assert.deepEqual(mergeRoster(old, incoming, false), incoming);
});

test('其他直播间仅接受房间号和 B 站直播链接，不保留分享参数', () => {
  for (const value of [
    '12',
    'https://live.bilibili.com/12?from=app',
    'https://live.bilibili.com/blanc/12/',
    'https://live.bilibili.com/h5/12',
  ]) {
    assert.equal(parseRoomInput(value), '12');
  }
  for (const wrong of [
    '-1',
    '0',
    '1e5',
    'file:///12',
    'https://example.org/12',
    'https://live.bilibili.com.e.test/12',
    'https://x@live.bilibili.com/12',
  ]) {
    assert.equal(parseRoomInput(wrong), null);
  }
  const rooms = parseSelection({
    players0: 'https://live.bilibili.com/12?from=app，13 14',
    players1: '15',
    coach1: '16',
  });
  assert.deepEqual(roomFields(rooms), {
    players0: '12 13 14',
    players1: '15',
    coach0: '',
    coach1: '16',
  });
  for (const invalid of [
    { players0: '12 12' },
    { players0: '1 2 3 4 5 6' },
    { players0: '23', coach0: '23' },
    { players0: '1', coach1: '12' },
    {},
  ]) {
    assert.throws(() => parseSelection(invalid));
  }
});

test('短号和长号映射到同一个人时提示重复，重复打开只查一次开播状态', async () => {
  let count = 0,
    reads = 0,
    now = 2;
  const readRooms = createRoomReader({
    resolve: async n => {
      count++;
      return { roomId: n < 100 ? n + 100 : n, uid: (n % 100) + 200 };
    },
    read: async uids => {
      reads++;
      return Object.fromEntries(uids.map(uid => [uid, { uname: '主播' + uid, live_status: 1 }]));
    },
    now: () => now,
  });
  const inputs = { players0: '10 11', coach0: '12' };
  const [roster] = await Promise.all([readRooms(inputs), readRooms(inputs)]);
  assert.equal(count, 3);
  assert.equal(reads, 1);
  assert.equal(roster.allMembers[1].roomId, 111);
  assert.equal(roster.allMembers[2].role, '教练');
  await assert.rejects(readRooms({ players0: '10 110' }));
  await readRooms(roomFields(roster.allMembers));
  assert.equal(reads, 1);
  now += 22000;
  await readRooms(inputs);
  assert.equal(count, 3);
  assert.equal(reads, 2);
});

test('自选对阵保留用户分队，改队不污染正式名单，服务端再次校验人数与语音', () => {
  const config = { division: customDivision, teams: customTeams };
  const rooms = parseSelection({
    players0: '31539810',
    players1: '24022841',
    coach0: '5236391',
    coach1: '1508259',
  });
  const active = normalizeSquad(rooms, config);
  assert.deepEqual(
    active.players.map(p => p.team),
    customTeams,
  );
  assert.equal(active.desired.get(5236391).qn, 80);
  assert.equal(normalizeSquad([rooms[0]]).players[0].team, 'BZB');
  for (const invalid of [
    [rooms[0], rooms[0]],
    [rooms[1]],
    rooms.map(m => ({ ...m, team: customTeams[0] })),
    [{ roomId: true }],
    Array.from({ length: 6 }, (_, i) => ({ ...rooms[0], roomId: i + 10 })),
  ]) {
    assert.throws(() => normalizeSquad(invalid, config));
  }
});

test('弹幕按当前视角和同步时间展示，短时重连去重，突发时只给最近两条', () => {
  const feed = new TimedFeed();
  const now = 50000;
  const first = { type: 'danmaku', roomId: 8, user: '观众', text: '射击', messageId: 126, ts: now };
  feed.receive(first, now);
  feed.receive(first, now);
  feed.receive({ ...first, roomId: 7 }, now);
  assert.equal(feed.visible(8, { leadMs: 1500 }, 8, now + 9400).length, 0);
  assert.equal(feed.visible(7, null, 8, now + 9400).length, 1);
  assert.equal(feed.visible(8, { leadMs: 1500 }, 8, now + 9700).length, 1);
  for (let n = 0; n < 500; n++) feed.receive({ ...first, messageId: 500 + n, text: String(n) }, now);
  assert.equal(feed.rooms.get(8).length, 256);
  assert.deepEqual(
    feed.visible(8, null, 8, now + 8100).map(d => d.text),
    ['498', '499'],
  );
  assert.equal(feed.visible(8, null, 8, now + 14000).length, 0);
});

test('备用机位优先同队的独立画面，不切去另一局或抢走健康主视角', () => {
  const rooms = [
    { roomId: 1, team: 'A' },
    { roomId: 2, team: 'B' },
    { roomId: 3, team: 'A' },
  ];
  const stats = { 2: { ready: true }, 3: { ready: true } };
  assert.equal(standbyCamera(1, rooms, {}, stats), 3);
  assert.equal(standbyCamera(1, rooms, { 3: { repeatOf: 2 } }, stats), 2);
  assert.equal(
    standbyCamera(1, rooms, { 2: { differentMatch: true }, 3: { differentMatch: true } }, stats),
    null,
  );
  assert.equal(standbyCamera(1, rooms, {}, { ...stats, 1: { ready: true } }), null);
});
