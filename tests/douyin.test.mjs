import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aiJiang,
  aiJia,
  parseDouyinRoom,
  readDouyinRoom,
  openDouyinFlv,
  douyinStream,
} from '../server/media/douyin.mjs';
import { installAlternate } from '../server/season/alternate.mjs';
import { RelayPool } from '../server/media/relay.mjs';
import { installMedia, allowedSource } from '../server/http/media.mjs';
import { S4_TEAMS } from '../server/shitubei-s4.mjs';
import { lineups, live } from '../src/services/match.js';

const id = aiJiang.roomId;
const cdn = 'https://pull-e5.douyincdn.com/thirdgame/';
const urls = {
  FULL_HD1: cdn + 'p_uhd.flv?expiry=123',
  HD1: cdn + 'p_hd.flv',
  SD2: cdn + 'p_sd.flv',
  SD1: cdn + 'p_ld.flv',
};
const info = () => {
  const roomId = '7761329758127549979';
  return {
    web_rid: aiJiang.account,
    anchor: { id_str: aiJiang.owner },
    roomId,
    partition_road_map: { sub_partition: { partition: { id_str: '1010017' } } },
    room: {
      id_str: roomId,
      owner: { id_str: aiJiang.owner },
      title: '开赛 { "现场" } \\ 游戏',
      status: 2,
      mosaic_status: 0,
      paid_live_data: { paid_type: 0 },
      stream_url: { flv_pull_url: { ...urls } },
    },
  };
};
function page(room = info(), key = 'roomInfo') {
  const store =
    'a:' + JSON.stringify({ roomStore: { [key]: room }, recommendations: { roomInfo: info() } });
  const push = chunk => '<script>self.__pace_f.push(' + JSON.stringify([1, chunk]) + ')</script>';
  return (
    '<html><script>self.__pace_f.push(not_json)</script>' +
    push(store.slice(0, 22)) +
    push(store.slice(22, 139)) +
    push(store.slice(139)) +
    '</html>'
  );
}
const active = () => parseDouyinRoom(page());
function roster(on = false) {
  const teams = S4_TEAMS.map(t => ({
    ...t,
    members: t.members.map(m => ({
      ...m,
      team: t.id,
      liveStatus: Number(on || m.roomId !== id),
      areaName: '无畏契约',
    })),
  }));
  return { teams, allMembers: teams.flatMap(t => t.members) };
}
const camera = data => data.allMembers.find(m => m.roomId === id);
const bili = (liveStatus = 0) => ({ roomId: id, liveStatus, flvUrls: [], hlsUrls: [], acceptQn: [] });

test('分段的公开页保留长房间号与转义符，按实际画质而非 SD 编号排序', () => {
  const source = info();
  [source.room.stream_url.flv_pull_url.SD1, source.room.stream_url.flv_pull_url.SD2] = [
    urls.SD2,
    urls.SD1,
  ];
  source.room.stream_url.flv_pull_url.HD1 = urls.HD1.replace('https:', 'http:');
  const room = parseDouyinRoom(page(source));
  assert.equal(room.title, source.room.title);
  assert.equal(room.areaId, 329);
  assert.deepEqual(
    room.variants.map(v => v.qn),
    [10000, 400, 250, 80],
  );
  for (const [qn, name] of [
    [30000, 'FULL_HD1'],
    [400, 'HD1'],
    [250, 'SD2'],
    [150, 'SD1'],
    [80, 'SD1'],
  ]) {
    const value = douyinStream(room, id, qn);
    assert.equal(value.platform, 'douyin');
    assert.deepEqual(value.flvUrls, [urls[name]]);
    assert.deepEqual(value.hlsUrls, []);
    assert.equal(value.openFlv, openDouyinFlv);
  }
  source.room.stream_url.flv_pull_url = { SD1: urls.SD2 };
  source.web_stream_url = { flv_pull_url: { ...urls } };
  assert.deepEqual(parseDouyinRoom(page(source)).variants, room.variants);
});

test('不误用推荐房间、同名主播、不同场次、付费或不可公开播放的画面', () => {
  for (const update of [
    o => (o.web_rid = 'someone'),
    o => (o.anchor.id_str = '5'),
    o => (o.room.owner.id_str = '6'),
    o => (o.room.id_str = '7761329758127549980'),
    o => (o.roomId = o.room.id_str = ''),
    o => (o.room.status = 3),
    o => (o.room.mosaic_status = 1),
    o => (o.room.paid_live_data.paid_type = 1),
    o => delete o.room.paid_live_data,
    o => delete o.room.stream_url,
    o => delete o.room,
  ]) {
    const value = info();
    update(value);
    assert.deepEqual(parseDouyinRoom(page(value)), { state: 'unavailable' });
  }
  const offline = info();
  offline.room.status = 4;
  delete offline.room.owner;
  delete offline.room.stream_url;
  assert.deepEqual(parseDouyinRoom(page(offline)), { state: 'offline' });
  for (const invalid of [
    '',
    page(null),
    page().slice(0, 185),
    page().replace('roomStore', 'related'),
    page(info(), 'other'),
  ]) {
    assert.equal(parseDouyinRoom(invalid).state, 'unavailable');
  }
  assert.equal(douyinStream({ state: 'offline' }, id, 10000), null);
});

test('只读取匿名公开 HTML，拒绝非页面、过大响应和自定义地址', async () => {
  const ok = await readDouyinRoom(aiJiang, async (url, options) => {
    assert.equal(url, 'https://live.douyin.com/aijiang825');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(Object.keys(options.headers).sort(), ['Accept', 'Accept-Language']);
    return new Response(page(), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  });
  assert.equal(ok.state, 'live');
  for (const account of ['https://localhost/', '../a', '..', 'a?q=1', 'one/two', '']) {
    let count = 0;
    await assert.rejects(
      readDouyinRoom({ account }, () => count++),
      /抖音号无效/,
    );
    assert.equal(count, 0);
  }
  await assert.rejects(
    readDouyinRoom(aiJiang, async () => new Response(page())),
    /公开页面/,
  );
  await assert.rejects(
    readDouyinRoom(
      aiJiang,
      async () =>
        new Response(' '.repeat(3 * 1024 * 1024 + 2), { headers: { 'content-type': 'text/html' } }),
    ),
    /页面过大/,
  );
});

test('CDN 和重定向逐跳检查，拒绝非媒体响应，既有 B 站代理范围不变', async () => {
  assert.equal(allowedSource(urls.HD1), false);
  const blocked = [
    'http://127.0.0.1/m.flv',
    cdn + 'a.m3u8',
    cdn + 'a.flv#x',
    'https://pull-e5.douyincdn.com.example.org/a.flv',
    'https://pull-e5.douyincdn.com:444/a.flv',
    'https://foo@pull-e5.douyincdn.com/a.flv',
    'ftp://pull-e5.douyincdn.com/a.flv',
    'https://edge.bytefcdnrd.com/a.flv',
  ];
  for (const url of blocked) {
    let count = 0;
    const value = info();
    value.room.stream_url.flv_pull_url = { HD1: url };
    assert.equal(parseDouyinRoom(page(value)).state, 'unavailable');
    await assert.rejects(
      openDouyinFlv(url, null, () => count++),
      /画面暂不可用/,
    );
    assert.equal(count, 0);
  }
  const destination = 'https://edge.bytefcdnrd.com/content.flv';
  const followed = [];
  const signal = new AbortController().signal;
  const stream = await openDouyinFlv(urls.HD1, signal, async (url, options) => {
    followed.push(url);
    assert.equal(options.signal, signal);
    assert.equal(options.redirect, 'manual');
    assert.deepEqual(options.headers, {
      Origin: 'https://live.douyin.com',
      Referer: 'https://live.douyin.com/',
    });
    return followed.length === 1
      ? Response.redirect(destination)
      : new Response('FLV', { headers: { 'Content-Type': 'video/x-flv' } });
  });
  assert.deepEqual(followed, [urls.HD1, destination]);
  assert.equal(await stream.text(), 'FLV');
  for (const [response, limit] of [
    [() => new Response('<html>'), 1],
    [() => Response.redirect('http://127.0.0.1/x.flv'), 1],
    [() => Response.redirect(urls.HD1), 4],
  ]) {
    let count = 0;
    await assert.rejects(
      openDouyinFlv(urls.HD1, signal, async () => {
        count++;
        return response();
      }),
      /画面暂不可用/,
    );
    assert.equal(count, limit);
  }
});

test('只替换哀酱的机位，赛程、队伍、十人顺序和双边回放教练不变', async () => {
  const source = roster();
  const pool = new RelayPool({ resolve: async () => bili() });
  let hits = 0;
  const bridge = installAlternate(pool, {
    lookup: async () => {
      hits++;
      return active();
    },
  });
  const off = camera(source);
  assert.equal(await bridge.decorate({ ...off, uid: 22 }).then(m => m.liveStatus), 0);
  const other = { ...off, team: 'BJL' };
  const otherTeam = { teams: [], allMembers: [other] };
  assert.equal(await bridge.roster(otherTeam), otherTeam);
  const sameRoom = { ...off, role: '徒弟' };
  assert.equal(camera(await bridge.roster({ teams: [], allMembers: [sameRoom] })), sameRoom);
  assert.equal(hits, 0);
  const [data, preview] = await Promise.all([bridge.roster(source), bridge.decorate(off, true)]);
  const cameraNow = camera(data);
  assert.deepEqual(preview, cameraNow);
  assert.equal(hits, 1);
  assert.equal(cameraNow.platform, 'douyin');
  assert.equal(cameraNow.liveStatus, 1);
  assert.equal(cameraNow.uid, aiJiang.uid);
  assert.equal(cameraNow.uname, off.uname);
  assert.equal(camera(source).liveStatus, 0);
  assert.ok(data.allMembers.every(m => m.roomId === id || source.allMembers.includes(m)));
  assert.deepEqual(
    data.allMembers.map(m => m.roomId),
    source.allMembers.map(m => m.roomId),
  );
  assert.doesNotMatch(JSON.stringify(data), /douyincdn|expiry=|4253376104366720|flvUrls/);
  const prefs = { teamA: 'BZB', teamB: 'LWT', division: '师父' };
  const plans = lineups(prefs, data.allMembers, {});
  assert.equal(plans.players.length, 10);
  assert.equal(plans.players.filter(m => m.roomId === id).length, 1);
  assert.deepEqual(
    plans.pair.map(c => c.roomId),
    [5236391, 24160384],
  );
  assert.deepEqual(
    lineups(prefs, data.allMembers, { '师父-BZB': 14787896 }).pair.map(c => c.roomId),
    [14787896, 24160384],
  );
  assert.ok(!lineups({ ...prefs, division: '徒弟' }, data.allMembers, {}).players.includes(cameraNow));
  const game = info();
  delete game.partition_road_map;
  const otherGame = parseDouyinRoom(page(game));
  assert.equal(live({ ...off, ...otherGame, liveStatus: 1 }), true);
  assert.equal(live({ ...off, ...otherGame, liveStatus: 1, matchVerified: true }), true);
});

test('节目源只下发本机地址，切换时只刷新一个人的流缓存，不动其他订阅', async () => {
  let queries = 0,
    live = false;
  const pool = new RelayPool({ resolve: async roomId => ({ ...bili(Number(live)), roomId }) });
  const bridge = installAlternate(pool, {
    lookup: async () => {
      queries++;
      return active();
    },
  });
  const routes = new Map();
  installMedia({ get: (path, fn) => routes.set(path, fn) }, pool);
  const request = async qn => {
    let body;
    await routes.get('/api/stream/:roomId')(
      { params: { roomId: String(id) }, query: { qn } },
      { json: val => (body = val) },
    );
    assert.equal(body.ok, true);
    return body.data;
  };
  const real = roster(true);
  live = true;
  assert.equal(await bridge.roster(real), real);
  assert.equal((await request(400)).platform, 'bilibili');
  assert.equal(queries, 0);
  const other = pool.info(31539810, 400);
  pool.nextCdn.set(id + '/400', 1);
  pool.nextCdn.set('31539810/400', 2);
  live = false;
  await bridge.roster(roster());
  const result = await request(400);
  assert.equal(result.platform, 'douyin');
  assert.equal(result.currentQn, 400);
  assert.deepEqual(result.hlsProxyUrls, []);
  assert.deepEqual(result.flvProxyUrls, ['/ws/flv?roomId=' + id + '&qn=400']);
  assert.doesNotMatch(JSON.stringify(result), /https?:|expiry|openFlv|cdn/);
  assert.equal(pool.info(31539810, 400), other);
  assert.deepEqual([...pool.nextCdn], [['31539810/400', 2]]);
  live = true;
  await bridge.roster(real);
  assert.equal((await request(400)).platform, 'bilibili');
  assert.equal(queries, 1);
});

test('双边开播时保持健康的当前中继，抖音偶发超时不造成同一机位的两个时钟', async () => {
  let at = 10000,
    state = active(),
    primary = 0,
    requests = 0;
  const pool = new RelayPool({
    resolve: async () => {
      primary++;
      return bili(1);
    },
  });
  let status = [];
  pool.status = () => status;
  const bridge = installAlternate(pool, {
    now: () => at,
    lookup: async () => {
      requests++;
      return state;
    },
  });
  assert.equal((await bridge.decorate(camera(roster()))).platform, 'douyin');
  const healthy = { roomId: id, subscribers: 2, idleMs: 150, bytes: 78000 };
  status = [{ ...healthy, platform: 'douyin' }];
  state = { state: 'unavailable' };
  at += 31000;
  const shown = camera(await bridge.roster(roster(true)));
  assert.equal(shown.platform, 'douyin');
  assert.equal(shown.liveStatus, 1);
  assert.equal(shown.title, info().room.title);
  assert.equal(requests, 2);
  await assert.rejects(pool.info(id, 400), /更新抖音画面/);
  assert.equal(primary, 0);
  state = active();
  at += 13000;
  assert.equal((await pool.info(id, 400)).platform, 'douyin');
  assert.equal(primary, 0);
  status = [{ ...healthy, platform: 'douyin', idleMs: 9000 }];
  assert.equal(camera(await bridge.roster(roster(true))).platform, undefined);
  assert.equal((await pool.info(id, 400)).platform, undefined);
  status = [{ ...healthy, platform: 'bilibili' }];
  assert.equal(camera(await bridge.roster(roster())).liveStatus, 1);
  assert.equal(camera(await bridge.roster(roster())).platform, undefined);
  assert.equal(requests, 3);
});

test('慢请求只查一次，及时返回其他选手，后台完成后下次刷新即可加入', async () => {
  const pool = new RelayPool();
  const deferred = Promise.withResolvers();
  let calls = 0;
  const bridge = installAlternate(pool, {
    identity: { ...aiJiang, backup: null },
    maxWait: 8,
    lookup: () => {
      calls++;
      return deferred.promise;
    },
  });
  const source = roster();
  const [first, second] = await Promise.all([bridge.roster(source), bridge.roster(source, true)]);
  assert.equal(camera(first).alternate.state, 'unavailable');
  assert.equal(camera(second).liveStatus, 0);
  assert.equal(first.teams[1], source.teams[1]);
  assert.equal(calls, 1);
  deferred.resolve(active());
  assert.equal(camera(await bridge.roster(source)).platform, 'douyin');
  assert.equal(calls, 1);
});

test('状态刷新合并并限频，明确区分未开播与无法确认，可按一次刷新接入刚开播的机位', async () => {
  let calls = 0,
    at = 10000;
  const pool = new RelayPool({ resolve: async () => bili() });
  const source = roster();
  const bridge = installAlternate(pool, {
    now: () => at,
    lookup: async source => {
      if (source === aiJia) return { state: 'offline' };
      calls++;
      if (calls === 1) throw Error('网络断开');
      if (calls === 2) return { state: 'offline' };
      return active();
    },
  });
  const read = async force => camera(await bridge.roster(source, force));
  assert.equal((await read()).alternate.state, 'unavailable');
  at += 4999;
  assert.equal((await read(true)).alternate.state, 'unavailable');
  at += 7002;
  assert.equal((await read()).alternate.state, 'offline');
  assert.equal((await pool.info(id, 250)).liveStatus, 0);
  assert.equal(calls, 2);
  at += 7000;
  assert.equal((await read()).alternate.state, 'offline');
  assert.equal((await read(true)).platform, 'douyin');
  assert.equal((await pool.info(id, 250)).liveStatus, 1);
  assert.equal(calls, 3);
});

test('单路请求在 B 站暂时无法查询时仍可取已核对的抖音画面，其他房间不改道', async () => {
  let calls = 0;
  const pool = new RelayPool({
    resolve: async () => {
      throw Error('原站查询失败');
    },
  });
  installAlternate(pool, {
    lookup: async () => {
      calls++;
      return active();
    },
  });
  await assert.rejects(pool.info(id + 1, 250), /原站查询失败/);
  assert.equal(calls, 0);
  const [a, b, c] = await Promise.all([pool.info(id, 250), pool.info(id, 250), pool.info(id, 400)]);
  assert.ok(a === b);
  assert.equal(c.currentQn, 400);
  assert.equal(a.platform, 'douyin');
  assert.equal(calls, 1);
  const other = new RelayPool({
    resolve: async () => {
      throw Error('原站查询失败');
    },
  });
  installAlternate(other, { lookup: async () => ({ state: 'offline' }) });
  await assert.rejects(other.info(id, 250), /原站查询失败/);
});

test('抖音起播地址轮换只在同一场同一档重取一次，不串场或在中途拼接', async () => {
  async function exercise(variant) {
    const pool = new RelayPool({ resolve: async () => bili(0) });
    let time = 1000,
      reads = 0;
    const addresses = [],
      failure = Error('直播源暂不可用'),
      abort = new AbortController();
    const refreshed = cdn + 'p_uhd.flv?expiry=234';
    const lookup = async () => {
      if (!reads++) return active();
      const room = info();
      if (variant !== 'unchanged') room.room.stream_url.flv_pull_url.FULL_HD1 = refreshed;
      if (variant === 'session') room.room.id_str = room.roomId = '7761329758127549980';
      if (variant === 'offline') room.room.status = 4;
      if (variant === 'lower') delete room.room.stream_url.flv_pull_url.FULL_HD1;
      if (variant === 'lateAbort') abort.abort();
      return parseDouyinRoom(page(room));
    };
    const open = async (url, signal) => {
      addresses.push(url);
      assert.equal(signal, abort.signal);
      if (variant === 'abort') abort.abort();
      if (variant === 'healthy' || (url === refreshed && variant === 'rotate'))
        return new Response('FLV');
      throw failure;
    };
    installAlternate(pool, { lookup, open, now: () => time });
    const stream = await pool.info(id, 10000);
    assert.ok(!JSON.stringify(stream).includes('7761329758127549979'));
    time += variant === 'recent' ? 3000 : 8000;
    const result = stream.openFlv(stream.flvUrls[0], abort.signal);
    if (variant === 'rotate' || variant === 'healthy') assert.equal(await (await result).text(), 'FLV');
    else await assert.rejects(result, e => e === failure);
    assert.deepEqual(
      addresses,
      ['rotate', 'twice'].includes(variant) ? [urls.FULL_HD1, refreshed] : [urls.FULL_HD1],
    );
    assert.equal(reads, ['abort', 'recent', 'healthy'].includes(variant) ? 1 : 2);
  }
  for (const variant of [
    'rotate',
    'session',
    'lower',
    'offline',
    'abort',
    'recent',
    'twice',
    'lateAbort',
    'unchanged',
    'healthy',
  ])
    await exercise(variant);
});

test('抖音公开拉流只跟随同一文件的 HTTPS 电信边缘重定向，不放宽初始地址', async () => {
  const edge = 'https://edge-x4.ctcdn.com.cn/a/b/p_hd.flv?live=media';
  const req = [];
  const delivered = await openDouyinFlv(urls.HD1, null, async (url, opts) => {
    req.push(url);
    assert.equal(opts.redirect, 'manual');
    assert.deepEqual(Object.keys(opts.headers).sort(), ['Origin', 'Referer']);
    return req.length === 1
      ? Response.redirect(edge)
      : new Response('FLV', { headers: { 'Content-Type': 'video/x-flv' } });
  });
  assert.deepEqual(req, [urls.HD1, edge]);
  assert.equal(await delivered.text(), 'FLV');
  await assert.rejects(
    openDouyinFlv(edge, null, () => req.push('unexpected')),
    /暂不可用/,
  );
  assert.equal(req.length, 2);
  for (const denied of [
    edge.replace('https:', 'http:'),
    edge.replace('hd.flv', 'ld.flv'),
    edge.replace('/a/b/', '/a%2Fb/'),
    edge.replace('.cn/', '.cn.evil.example/'),
    edge.replace('.cn/', '.cn:4000/'),
    edge.replace('edge-x4.', 'extra.edge-x4.'),
    edge.replace('//edge', '//name@edge'),
    edge + '#h',
  ]) {
    let calls = 0;
    await assert.rejects(
      openDouyinFlv(urls.HD1, null, async () => {
        calls++;
        return Response.redirect(denied);
      }),
      /暂不可用/,
    );
    assert.equal(calls, 1);
  }
});

function secondaryInfo() {
  const raw = info();
  raw.web_rid = aiJia.account;
  raw.anchor.id_str = raw.room.owner.id_str = aiJia.owner;
  raw.room.id_str = raw.roomId = '7724265891944237866';
  raw.room.title = '哀家 游戏直播';
  raw.room.stream_url.flv_pull_url = { HD1: cdn + 'second_hd.flv' };
  return raw;
}

test('哀家用直播页房间标识与主播 ID 双重校验，不接受同名、串号或推荐画面', async () => {
  const payload = secondaryInfo();
  const verified = await readDouyinRoom(aiJia, async url => {
    assert.equal(url, 'https://live.douyin.com/979301547823');
    return new Response(page(payload), { headers: { 'Content-Type': 'text/html' } });
  });
  assert.equal(verified.state, 'live');
  assert.equal(verified.session, payload.roomId);
  assert.equal(verified.variants[0].url, cdn + 'second_hd.flv');
  assert.equal(parseDouyinRoom(page(payload), aiJiang).state, 'unavailable');
  assert.equal(parseDouyinRoom(page(), aiJia).state, 'unavailable');
  for (const change of [
    raw => (raw.anchor.id_str = aiJiang.owner),
    raw => (raw.room.owner.id_str = '1'),
    raw => (raw.web_rid = '69250742643'),
    raw => (raw.room.paid_live_data.paid_type = 1),
  ]) {
    const raw = secondaryInfo();
    change(raw);
    assert.equal(parseDouyinRoom(page(raw), aiJia).state, 'unavailable');
  }
});

test('主号下播或失联时哀家补入原位，主号和 B 站恢复不抢播，原路结束后重新选源', async () => {
  for (const state of ['offline', 'unavailable']) {
    let now = 12000,
      main = { state },
      other = parseDouyinRoom(page(secondaryInfo()), aiJia);
    let status = [];
    const pool = new RelayPool({ resolve: async () => bili() });
    pool.status = () => status;
    const calls = [];
    const bridge = installAlternate(pool, {
      now: () => now,
      lookup: async source => {
        calls.push(source.account);
        return source === aiJia ? other : main;
      },
    });
    const initial = roster();
    const [joined, preview] = await Promise.all([
      bridge.roster(initial),
      bridge.decorate(camera(initial), true),
    ]);
    assert.deepEqual(preview, camera(joined));
    assert.equal(preview.uid, aiJiang.uid);
    assert.equal(preview.uname, camera(initial).uname);
    assert.deepEqual(preview.alternate, { account: aiJia.account, label: '哀家', state: 'live' });
    assert.equal(preview.platform, 'douyin');
    assert.equal(preview.liveStatus, 1);
    assert.equal(joined.allMembers.filter(m => m.roomId === id).length, 1);
    assert.equal(
      joined.allMembers.filter(m => m.team === 'BZB' && m.role === '师父' && m.liveStatus === 1).length,
      5,
    );
    assert.doesNotMatch(
      JSON.stringify(joined),
      /3050522672381627|7724265891944237866|douyincdn|4253376104366720/,
    );
    assert.deepEqual((await pool.info(id, 400)).flvUrls, [cdn + 'second_hd.flv']);
    assert.deepEqual(calls, [aiJiang.account, aiJia.account]);
    status = [{ roomId: id, subscribers: 2, bytes: 50000, idleMs: 35, platform: 'douyin' }];
    now += 32000;
    main = active();
    assert.equal(camera(await bridge.roster(roster(true))).alternate.account, aiJia.account);
    assert.deepEqual((await pool.info(id, 250)).flvUrls, [cdn + 'second_hd.flv']);
    assert.deepEqual(calls, [aiJiang.account, aiJia.account, aiJia.account]);
    other = { state: 'offline' };
    now += 32000;
    assert.equal(camera(await bridge.roster(initial)).alternate.account, aiJia.account);
    await assert.rejects(pool.info(id, 80), /更新抖音画面/);
    status = [];
    assert.equal(camera(await bridge.roster(initial)).alternate.account, aiJiang.account);
    assert.deepEqual((await pool.info(id, 400)).flvUrls, [urls.HD1]);
    assert.equal(
      (await bridge.roster(roster(true))).allMembers.find(m => m.roomId === id).platform,
      undefined,
    );
  }
});

test('抖音主号挂起时小号可独立接入，并发查房只读每个账号一次，迟到的主号不能改掉健康画面', async () => {
  const primary = Promise.withResolvers();
  const calls = [];
  const pool = new RelayPool({ resolve: async () => bili() });
  const bridge = installAlternate(pool, {
    maxWait: 100,
    lookup: source => {
      calls.push(source.account);
      return source === aiJia ? parseDouyinRoom(page(secondaryInfo()), aiJia) : primary.promise;
    },
  });
  const request = () => bridge.decorate(camera(roster()));
  const [a, b] = await Promise.all([request(), request()]);
  assert.equal(a.alternate.account, aiJia.account);
  assert.deepEqual(a, b);
  assert.deepEqual(calls, [aiJiang.account, aiJia.account]);
  pool.status = () => [{ roomId: id, subscribers: 2, bytes: 90000, idleMs: 10, platform: 'douyin' }];
  primary.resolve(active());
  assert.equal((await request()).alternate.account, aiJia.account);
  assert.deepEqual((await pool.info(id, 400)).flvUrls, [cdn + 'second_hd.flv']);
  assert.deepEqual(calls, [aiJiang.account, aiJia.account]);
});

test('同号刷新保留原场次和画质，禁止直播地址过期时直接拼接另一个账号或新场次', async () => {
  for (const changed of ['account', 'session', 'url']) {
    const pool = new RelayPool({ resolve: async () => bili() });
    const calls = [],
      opened = [];
    let time = 0;
    const newer = cdn + 'updated_hd.flv';
    const raw = secondaryInfo();
    installAlternate(pool, {
      now: () => time,
      lookup: async source => {
        calls.push(source.account);
        if (source === aiJiang) return time ? active() : { state: 'offline' };
        if (time && changed === 'account') return { state: 'offline' };
        if (time && changed === 'session') raw.roomId = raw.room.id_str = '7724265891944237867';
        if (time) raw.room.stream_url.flv_pull_url.HD1 = newer;
        return parseDouyinRoom(page(raw), aiJia);
      },
      open: async url => {
        opened.push(url);
        if (url === newer) return new Response('FLV');
        throw Error('地址过期');
      },
    });
    const stream = await pool.info(id, 400);
    time = 6500;
    const next = stream.openFlv(stream.flvUrls[0], new AbortController().signal);
    if (changed === 'url') assert.equal(await (await next).text(), 'FLV');
    else await assert.rejects(next, /地址过期/);
    assert.deepEqual(calls, [aiJiang.account, aiJia.account, aiJia.account]);
    assert.deepEqual(opened, [cdn + 'second_hd.flv', ...(changed === 'url' ? [newer] : [])]);
  }
});

test('B 站或抖音主号已播时免查小号，只有两个抖音号均明确下播才显示未开播', async () => {
  for (const [bLive, main, backup, expected] of [
    [true, 'live', 'live', undefined],
    [false, 'live', 'live', 'live'],
    [false, 'offline', 'offline', 'offline'],
    [false, 'unavailable', 'offline', 'unavailable'],
    [false, 'offline', 'unavailable', 'unavailable'],
  ]) {
    const calls = [];
    const pool = new RelayPool({ resolve: async () => bili(Number(bLive)) });
    const bridge = installAlternate(pool, {
      lookup: async source => {
        calls.push(source.account);
        const state = source === aiJiang ? main : backup;
        return state === 'live' ? active() : { state };
      },
    });
    const result = await bridge.decorate(camera(roster(bLive)));
    assert.equal(result.alternate?.state, expected);
    if (expected === 'live') assert.equal(result.alternate.account, aiJiang.account);
    assert.deepEqual(
      calls,
      bLive ? [] : main === 'live' ? [aiJiang.account] : [aiJiang.account, aiJia.account],
    );
  }
});
