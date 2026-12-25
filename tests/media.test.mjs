import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as next } from 'node:timers/promises';
import { FlvParser, GopBuffer } from '../server/media/flv.mjs';
import { quality, RelayPool, validRoom } from '../server/media/relay.mjs';
import { bufferedWindow, clockOrigin, playbackPlan } from '../src/media/clock.js';
import { StreamController } from '../src/media/StreamController.js';
import { audioVideoSkew } from '../src/audio/mix.js';
// Header-only packet fixtures exercise framing. There is no decodable media.
const header = Buffer.from('464c5601050000000900000000', 'hex');
function tag(dts, type, key = false, config = false) {
  const data = Buffer.alloc(18);
  data[0] = type;
  data.writeUIntBE(3, 1, 3);
  data.writeUIntBE(dts & 0xffffff, 4, 3);
  data[7] = dts >>> 24;
  data[11] = type === 8 ? 0xaf : key ? 0x17 : 0x27;
  data[12] = +!config;
  data.writeUInt32BE(14, 14);
  return data;
}
const media = Buffer.concat([
  header,
  tag(0, 9, true, true),
  tag(0, 8, false, true),
  tag(95188, 9, true),
  tag(95208, 8),
  tag(96000, 9),
  tag(97188, 9, true),
  tag(97200, 8),
  tag(99208, 9, true),
]);

test('已收到首个关键帧却没有播放缓冲时提前重接一次，慢上游和已有画面保留原等待时间', () => {
  const now = Date.now();
  const empty = { readyState: 0, buffered: { length: 0 } };
  const retry = props => {
    let count = 0;
    StreamController.prototype.tick.call({
      state: { transport: 'FLV', retries: 0 },
      video: empty,
      settings: { entry: { syncTargetLagSec: 8 } },
      opened: now - 5800,
      firstMetaAt: now - 4000,
      recover: () => count++,
      ...props,
    });
    return count;
  };
  assert.equal(retry({}), 1);
  assert.equal(retry({ firstMetaAt: null }), 0);
  assert.equal(retry({ firstMetaAt: now - 1600 }), 0);
  assert.equal(retry({ primed: true }), 0);
  assert.equal(retry({ state: { transport: 'HLS', retries: 0 } }), 0);
  assert.equal(retry({ state: { transport: 'FLV', retries: 1 } }), 0);
  assert.equal(
    retry({ video: { readyState: 0, buffered: { length: 1, start: () => 0, end: () => 5 } } }),
    0,
  );
  assert.equal(retry({ firstMetaAt: null, opened: now - 15000 }), 1);
});

const parse = data => {
  const tags = [],
    parser = new FlvParser();
  for (let i = 0; i < data.length; i += 3) parser.push(data.subarray(i, i + 3), t => tags.push(t));
  return tags;
};

test('CDN 突发读取和滑动窗口到期不跳动已经播放的媒体时钟', () => {
  const buf = new GopBuffer({ id: 9 });
  const packet = (now, dts) => buf.add({ kind: 8, data: Buffer.alloc(16), dts }, now);
  const start = 100000;
  packet(start, 0);
  packet(start + 100, 900);
  assert.equal(buf.originMs, start - 800);
  for (let t = 1000; t < 25000; t += 50) packet(start + t, t + 800);
  // 0.4 s worth of tags arrive together. No per-tag drift.
  for (let dt = 0; dt <= 390; dt++) packet(start + 25000, 25800 + dt);
  assert.ok(Math.abs(buf.originMs - (start - 800)) <= 1);
  for (let t = 26000; t <= 49000; t += 50) packet(start + t, t + 800);
  assert.ok(Math.abs(buf.originMs - (start - 800)) <= 70);
  assert.ok(buf.originMs < start - 800);
});

test('拆包、配置帧、晚加入、纯音频通道和环形缓存保留关键帧边界', () => {
  const tags = parse(media);
  assert.deepEqual(
    tags.map(t => t.dts),
    [0, 0, 0, 20, 812, 2000, 2012, 4020],
  );
  assert.equal(tags.filter(t => t.key).length, 3);
  const buf = new GopBuffer({ id: 23, durationMs: 2000 });
  for (const tag of tags) buf.add(tag, 100000 + tag.dts + (tag.dts === 812 ? 5000 : 0));
  assert.equal(buf.groups.length, 2);
  assert.equal(buf.originMs, 100000);
  const late = buf.read(2100);
  assert.equal(late.start, 2000);
  assert.equal(late.end, 4020);
  assert.ok(late.parts[1].includes('firstDts'));
  assert.deepEqual(
    parse(Buffer.concat(late.parts)).map(t => t.kind),
    [9, 8, 9, 8, 9],
  );
  const audio = buf.read(2100, 2500, true);
  assert.equal(audio.parts[0][4], 4);
  assert.ok(parse(Buffer.concat(audio.parts)).every(t => t.kind === 8));
  assert.equal(audio.end, 2012);
  const bounded = new GopBuffer({ maxBytes: 36 });
  for (const t of tags) bounded.add(t, 100000 + t.dts);
  assert.ok(bounded.bytes <= 36);
  assert.throws(() => parse(Buffer.alloc(13)), /FLV/);
  assert.throws(() => parse(Buffer.concat([media, tag(100, 9, true)])), /时间戳/);
});

test('首帧和 AAC 配置乱序时，首批订阅与中途加入都能拿到音轨配置', () => {
  const early = parse(
    Buffer.concat([
      header,
      tag(0, 9, true, true),
      tag(3200, 9, true),
      tag(3200, 8, false, true),
      tag(3220, 8),
      tag(3620, 9),
      tag(5200, 9, true),
      tag(5220, 8),
    ]),
  );
  const ring = new GopBuffer({ id: 12 });
  const add = packet => ring.add(packet, 10000 + packet.dts);
  early.slice(0, 2).forEach(add);
  assert.equal(ring.read(0), null);
  early.slice(2).forEach(add);
  for (const start of [0, 2000]) {
    const full = ring.read(start);
    assert.equal(full.parts[0][4], 5);
    const packets = parse(Buffer.concat(full.parts));
    assert.deepEqual(
      packets.filter(t => t.config).map(t => t.kind),
      [9, 8],
    );
    assert.ok(packets[2].key);
    const sound = parse(Buffer.concat(ring.read(start, Infinity, true).parts));
    assert.equal(sound[0].config, true);
    assert.ok(sound.some(t => !t.config));
  }
  // A video-only broadcaster must not wait indefinitely for an audio track.
  const without = new GopBuffer();
  const videoOnly = Buffer.from(header);
  videoOnly[4] = 1;
  for (const t of parse(Buffer.concat([videoOnly, tag(0, 9, true, true), tag(0, 9, true)])))
    without.add(t, 10000);
  assert.equal(without.read(0).parts[0][4], 1);
  assert.equal(without.read(0, Infinity, true), null);
  const inaccurate = new GopBuffer();
  for (const t of parse(Buffer.concat([header, tag(0, 9, true, true), tag(0, 9, true), tag(1400, 9)])))
    inaccurate.add(t, 10000 + t.dts);
  assert.equal(inaccurate.read(0).parts[0][4], 1);
});

test('同一房间与画质只使用一个上游，断开和重新登录时释放所有订阅', async t => {
  let calls = 0,
    upstream = 0,
    closed = 0;
  const pool = new RelayPool({
    resolve: async () => {
      calls++;
      return { flvUrls: ['fixture'] };
    },
    fetch: async (_, { signal }) => {
      upstream++;
      return {
        ok: true,
        body: (async function* () {
          yield media;
          await new Promise(r => signal.addEventListener('abort', r, { once: true }));
        })(),
      };
    },
  });
  t.after(() => pool.shutdown());
  await Promise.all([pool.info(1, 250), pool.info('1', 250)]);
  const shared = pool.get(1, 250);
  assert.equal(pool.get('1', '250'), shared);
  const base = [],
    other = [];
  const sink = dest => ({ write: b => dest.push(b), end: () => closed++ });
  const off = shared.subscribe(sink(base));
  await next();
  shared.subscribe(sink(other), { audioOnly: true, warmSec: 9 });
  assert.equal(calls, 1);
  assert.equal(upstream, 1);
  assert.equal(pool.status()[0].subscribers, 2);
  assert.ok(parse(Buffer.concat(base)).some(t => t.key));
  assert.ok(parse(Buffer.concat(other)).every(t => t.kind === 8));
  off();
  assert.equal(pool.status()[0].subscribers, 1);
  pool.invalidateAuth();
  assert.equal(closed, 1);
  assert.equal(pool.status().length, 0);
  assert.equal(pool.cache.size, 0);
  assert.throws(() => validRoom(0));
  assert.throws(() => validRoom('offline'));
  assert.equal(quality(10000), 10000);
});

test('播放时钟保留主视角连续性，备用视角可跳转', () => {
  const options = {
    start: 2,
    end: 16,
    current: 5,
    targetLag: 8,
    now: 115000,
    mediaOrigin: 100000,
    visible: true,
    primed: true,
  };
  const precise = { ...options, precise: true, current: 6.904 };
  assert.equal(playbackPlan({ ...precise, primed: false }).seek, 7);
  assert.equal(playbackPlan(precise).seek, null);
  assert.ok(playbackPlan({ ...precise, current: 6.94 }).rate > 1);
  assert.equal(playbackPlan({ ...precise, current: 6.975 }).rate, 1);
  const focus = playbackPlan(options);
  assert.equal(focus.seek, null);
  assert.ok(focus.rate > 1 && focus.rate <= 1.035);
  assert.equal(playbackPlan({ ...options, visible: false }).seek, 7);
  assert.equal(playbackPlan({ ...options, primed: false, now: 109000 }).wait, true);
  assert.equal(clockOrigin({ firstDts: 4000, relayId: 4 }, { originMs: base, relayId: 5 }), null);
  assert.equal(clockOrigin({ firstDts: 4000, relayId: 5 }, { originMs: base, relayId: 5 }), base + 4000);
  const ranges = { length: 3, start: i => [0, 3, 4.04][i], end: i => [1, 4, 7][i] };
  assert.deepEqual(bufferedWindow({ buffered: ranges }), { start: 3, end: 7 });
});
const base = 100000;

test('音画偏差用相同比赛时间和实际调度位置，跳过未校准、其他局和旧流', () => {
  const entries = {
    1: { relayId: 6, originMs: 50000, leadMs: 725, syncSource: 'audio' },
    2: { relayId: 8, originMs: 50600, leadMs: 0, syncSource: 'clock' },
  };
  const input = { relayId: 6, mediaMs: 4100 };
  const coach = { roomId: 2, relayId: 8, mediaMs: 4263 };
  assert.equal(audioVideoSkew(input, coach, 1, entries), 38);
  assert.equal(audioVideoSkew(input, { ...coach, mediaMs: 4200 }, 1, entries), -25);
  assert.equal(audioVideoSkew(null, coach, 1, entries), null);
  assert.equal(audioVideoSkew({ ...input, relayId: 12 }, coach, 1, entries), null);
  entries[1].differentMatch = true;
  assert.equal(audioVideoSkew(input, coach, 1, entries), null);
  entries[1].differentMatch = false;
  entries[2].syncSource = 'calibrating';
  assert.equal(audioVideoSkew(input, coach, 1, entries), null);
});

test('原生 HLS 使用可拖动范围，窗口过短能播放且不报为可切镜，长期偏差可重新校准', () => {
  const range = (a, b) => ({ length: 1, start: () => a, end: () => b });
  const video = { buffered: range(13, 15), seekable: range(1, 16) };
  assert.deepEqual(bufferedWindow(video, true), { start: 1, end: 16 });
  assert.deepEqual(bufferedWindow(video), { start: 13, end: 15 });
  const options = {
    start: 13,
    end: 15,
    current: 13.2,
    targetLag: 8,
    now: 115000,
    mediaOrigin: 100000,
    visible: true,
    primed: false,
  };
  assert.equal(playbackPlan(options).wait, true);
  const short = playbackPlan({ ...options, shortWindow: true });
  assert.ok(!short.wait && short.limited);
  assert.equal(playbackPlan({ ...options, start: 1, primed: true, rejoin: true }).seek, 7);
});
