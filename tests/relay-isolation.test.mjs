import assert from 'node:assert/strict';
import test from 'node:test';
import { RelayPool } from '../server/media/relay.mjs';
import { FlvParser } from '../server/media/flv.mjs';

function packet(kind, dts, key = false, config = false) {
  const data = Buffer.alloc(32);
  data[0] = kind;
  data.writeUIntBE(data.length - 15, 1, 3);
  data.writeUIntBE(dts, 4, 3);
  data[11] = kind === 8 ? 0xaf : key ? 0x17 : 0x27;
  data[12] = config ? 0 : 1;
  data.writeUInt32BE(data.length - 4, data.length - 4);
  return data;
}
const header = Buffer.concat([
  Buffer.from('464c5601050000000900000000', 'hex'),
  packet(9, 0, true, true),
  packet(8, 0, false, true),
  packet(9, 0, true),
  packet(8, 20),
]);
function isolated(t) {
  const pool = new RelayPool({ resolve: () => new Promise(() => {}) });
  t.after(() => pool.shutdown());
  const relay = pool.get(31, 250);
  return { relay, pool };
}
const sink = (chunks = []) => ({ write: b => chunks.push(b), end() {} });
const broken = () => {
  throw Error('测试窗口关闭');
};

test('同一连接先报错后关闭只退订一次，旧的空闲定时器不能关掉刚接入的主画面', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { pool, relay } = isolated(t);
  const off = relay.subscribe(sink());
  off();
  t.mock.timers.tick(50);
  off();
  t.mock.timers.tick(500);
  const stop = relay.subscribe(sink());
  t.mock.timers.tick(4000);
  assert.equal(pool.find(31, 250), relay);
  assert.equal(relay.listeners.size, 1);
  stop();
  t.mock.timers.tick(3500);
  assert.equal(pool.find(31, 250), undefined);
});

test('故障观赛端在预热、实时转发和退出时均不影响其他观众或教练音轨', t => {
  const { relay } = isolated(t);
  const live = [],
    voice = [];
  let stopped = 0;
  relay.subscribe(sink(live));
  relay.subscribe({ write() {}, end: () => stopped++ });
  relay.subscribe({ write: broken, end: broken });
  relay.subscribe(sink(voice), { audioOnly: true });
  relay.ingest(header);
  assert.equal(relay.listeners.size, 3);
  relay.subscribe({ start: broken, write: broken, end: broken });
  assert.equal(relay.listeners.size, 3);
  let count = 0;
  relay.subscribe({
    write() {
      if (++count > 1) broken();
    },
    end: broken,
  });
  relay.ingest(packet(9, 35));
  relay.ingest(Buffer.concat([packet(8, 42), packet(9, 50), packet(8, 62)]));
  assert.equal(relay.listeners.size, 3);
  assert.equal(relay.buffer.edge, 62);
  for (const [arr, expected] of [
    [live, [0, 20, 35, 42, 50, 62]],
    [voice, [20, 42, 62]],
  ]) {
    const ticks = [];
    new FlvParser().push(Buffer.concat(arr), t => {
      if (!t.config) ticks.push(t.dts);
    });
    // The parser normalizes the first media DTS in either track to zero.
    assert.deepEqual(
      ticks,
      expected.map(v => v - expected[0]),
    );
  }
  relay.subscribe({ write() {}, end: broken });
  relay.subscribe({ write() {}, end: () => stopped++ });
  relay.close();
  relay.close();
  assert.equal(stopped, 2);
  assert.equal(relay.listeners.size, 0);
});

async function commentary(t) {
  const { EventEmitter } = await import('node:events');
  const { serveCoach } = await import('../server/media/coach.mjs');
  const { pool, relay } = isolated(t);
  const clients = [];
  const launch = () => {
    const input = Object.assign(new EventEmitter(), {
      chunks: [],
      writable: true,
      writableLength: 0,
      write(bytes) {
        this.chunks.push(bytes);
      },
    });
    const proc = Object.assign(new EventEmitter(), {
      stdin: input,
      stdout: new EventEmitter(),
      kills: 0,
      exitCode: null,
      kill() {
        this.killed = true;
        this.kills++;
      },
    });
    clients.push(proc);
    return proc;
  };
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    send(b) {
      this.sent.push(b);
    },
    close() {
      this.readyState = 3;
      this.emit('close');
    },
  });
  const url = new URL('ws://localhost/ws/audio?roomId=31&qn=250');
  serveCoach(ws, url, pool, { launch });
  return { ws, relay, pool, clients };
}
function pcm(pts = 10) {
  const out = Buffer.alloc(24);
  out.writeUInt32LE(4, 0);
  out.writeDoubleLE(pts, 4);
  return out;
}

test('教练解码器仅接收本站同一代的音频，分片和粘包保留原时间，换代后旧输出不得冒充新麦', async t => {
  const { ws, relay, pool, clients } = await commentary(t);
  assert.equal(clients.length, 0);
  relay.ingest(header);
  const [proc] = clients;
  const traffic = [];
  new FlvParser().push(Buffer.concat(proc.stdin.chunks), tag => traffic.push(tag.kind));
  assert.deepEqual(traffic, [8, 8]);
  const data = Buffer.concat([pcm(50.5), pcm(150.5)]);
  proc.stdout.emit('data', data.subarray(0, 21));
  assert.equal(ws.sent.length, 0);
  proc.stdout.emit('data', data.subarray(21));
  assert.deepEqual(
    ws.sent.map(b => b.readDoubleLE(4)),
    [50.5, 150.5],
  );
  assert.ok(
    ws.sent.every(
      b => b.readUInt32LE(0) === relay.buffer.id && b.readDoubleLE(12) === relay.buffer.originMs,
    ),
  );
  relay.close();
  const next = pool.get(31, 250);
  next.ingest(header);
  assert.notEqual(next.buffer.id, relay.buffer.id);
  proc.stdout.emit('data', pcm(250.5));
  assert.equal(ws.sent.length, 2);
  assert.equal(proc.kills, 1);
  assert.equal(ws.readyState, 3);
  assert.equal(pool.find(31, 250), next);
});

test('音频解码器背压、坏包、输出失败和提前退出仅释放当前教练订阅', async t => {
  for (const fail of [
    proc => {
      proc.stdin.writableLength = 5 * 1024 ** 2;
    },
    proc => {
      proc.stdout.emit('data', pcm(NaN));
    },
    proc => {
      proc.stdout.emit('data', Buffer.alloc(20));
    },
    (proc, ws) => {
      ws.send = broken;
      proc.stdout.emit('data', pcm());
    },
    proc => {
      proc.stdin.emit('error', Error('管道已关闭'));
    },
    proc => {
      proc.emit('error', Error('进程无法启动'));
    },
  ]) {
    const { ws, relay, clients } = await commentary(t);
    const frames = [];
    relay.subscribe(sink(frames));
    relay.ingest(header);
    const [proc] = clients;
    fail(proc, ws);
    relay.ingest(packet(8, 45));
    relay.ingest(packet(9, 67));
    assert.equal(ws.readyState, 3);
    assert.equal(proc.kills, 1);
    assert.equal(relay.listeners.size, 1);
    assert.equal(relay.buffer.edge, 67);
    assert.equal(frames.length, 3);
  }
});

test('持续有 AAC 而解码进程失去响应时只释放这路监听，忽略旧进程尾包，仍能从原中继接回', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const { ws, relay, clients } = await commentary(t);
  const video = [];
  relay.subscribe(sink(video));
  relay.ingest(header);
  const original = relay.buffer,
    child = clients[0],
    signals = [];
  child.kill = s => signals.push(s);
  child.stdout.emit('data', pcm(10));
  for (let i = 1; i <= 13; i++) {
    t.mock.timers.tick(500);
    relay.ingest(Buffer.concat([packet(8, i * 500), packet(9, i * 500)]));
  }
  assert.equal(ws.readyState, 3);
  assert.equal(relay.listeners.size, 1);
  assert.equal(relay.buffer, original);
  assert.equal(video.length, 14);
  child.stdout.emit('data', pcm(120));
  assert.equal(ws.sent.length, 1);
  t.mock.timers.tick(2000);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  const audio = [];
  relay.subscribe(sink(audio), { audioOnly: true, warmSec: 3 });
  assert.ok(audio.length);
  assert.equal(relay.buffer, original);
});

test('系统长时间睡眠与数字静音都不等于解码卡死，首包允许额外冷启动', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const { ws, relay, clients } = await commentary(t);
  relay.ingest(header);
  const [child] = clients;
  for (let i = 1; i <= 12; i++) {
    t.mock.timers.tick(500);
    relay.ingest(packet(8, i * 500));
  }
  t.mock.timers.tick(1800000);
  for (let i = 13; i <= 37; i++) {
    t.mock.timers.tick(500);
    relay.ingest(packet(8, i * 500));
    if (i % 3 === 0) child.stdout.emit('data', pcm(i * 500));
  }
  assert.equal(ws.readyState, 1);
  assert.equal(ws.sent.length, 8);
  assert.equal(child.kills, 0);
});

const turn = () => new Promise(resolve => setImmediate(resolve));

async function stalledSource(t, initial, audioOnly = false) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100000 });
  const urls = [];
  const pool = new RelayPool({
    resolve: async () => ({ flvUrls: ['a', 'b'] }),
    fetch: async (url, { signal }) => {
      urls.push(url);
      return {
        ok: true,
        body: (async function* () {
          yield url === 'a' ? initial : header;
          if (!signal.aborted)
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        })(),
      };
    },
  });
  t.after(() => pool.shutdown());
  const relay = pool.get(12, 80),
    chunks = [];
  relay.subscribe(sink(chunks), { audioOnly });
  await turn();
  assert.deepEqual(urls, ['a']);
  return { urls, relay, pool, chunks };
}

test('有字节但无关键帧时及时换线路，不把前一线路的包交给新播放器', async t => {
  const { urls, relay, chunks } = await stalledSource(t, header.subarray(0, 13));
  const id = relay.buffer.id;
  for (let i = 1; i <= 8; i++) {
    relay.ingest(packet(9, i * 1000));
    t.mock.timers.tick(1000);
    await turn();
  }
  assert.deepEqual(urls, ['a', 'b']);
  assert.notEqual(relay.buffer.id, id);
  assert.equal(chunks.length, 1);
  assert.equal(relay.buffer.edge, 20);
});

test('主画面停在同一时间戳，即使音频在前进也要释放旧代并让下次接入轮转', async t => {
  const { urls, relay, pool } = await stalledSource(t, header);
  for (let i = 1; i <= 8; i++) {
    if (i <= 4) relay.ingest(packet(9, 0, true));
    relay.ingest(packet(8, i * 1000));
    t.mock.timers.tick(1000);
    await turn();
  }
  assert.deepEqual(urls, ['a']);
  assert.equal(relay.abort.signal.aborted, true);
  assert.equal(pool.find(12, 80), undefined);
  pool.get(12, 80).subscribe(sink());
  await turn();
  assert.deepEqual(urls, ['a', 'b']);
});

test('教练独立收音时只要音频仍在走就不因画面中断断开', async t => {
  const { urls, relay, pool } = await stalledSource(t, header, true);
  for (let i = 1; i <= 12; i++) {
    relay.ingest(packet(8, i * 1000));
    t.mock.timers.tick(1000);
    await turn();
  }
  assert.deepEqual(urls, ['a']);
  assert.equal(pool.find(12, 80), relay);
  assert.equal(pool.status()[0].idleMs, 1000);
});

test('静音画面不为等待中的话筒逐帧扫描缓存，遇到迟到的音轨能够接上', t => {
  const { relay } = isolated(t);
  const voice = [];
  relay.subscribe(sink(voice), { audioOnly: true });
  const read = t.mock.method(relay.buffer, 'read');
  relay.ingest(Buffer.concat([header.subarray(0, 13), packet(9, 0, true, true), packet(9, 0, true)]));
  for (let i = 1; i <= 200; i++) relay.ingest(packet(9, i * 40, i % 40 === 0));
  assert.equal(voice.length, 0);
  assert.ok(read.mock.callCount() <= 1);
  relay.ingest(Buffer.concat([packet(8, 8000, false, true), packet(8, 8010)]));
  assert.equal(voice.length, 1);
  relay.ingest(packet(8, 8030));
  assert.equal(voice.length, 2);
});

test('教练画面用于识图时按声音判断存活，视频卡住也保留有效语音', async t => {
  const { relay, urls } = await stalledSource(t, header, true);
  const camera = [];
  relay.subscribe(sink(camera), { audioClock: true });
  for (let i = 1; i <= 12; i++) {
    relay.ingest(packet(8, i * 1000));
    t.mock.timers.tick(1000);
    await turn();
  }
  assert.ok(!relay.abort.signal.aborted);
  assert.deepEqual(urls, ['a']);
  const decoded = [];
  new FlvParser().push(Buffer.concat(camera), t => decoded.push(t.kind));
  assert.ok(decoded.includes(9), '教练画面仍供局势识别');
  assert.ok(decoded.includes(8));
});

test('教练声轨长期不动时，单独收音的线路应轮转，主画面仍健康时不应中断视频', async t => {
  const { relay } = await stalledSource(t, header, true);
  const off = relay.subscribe(sink());
  for (let i = 1; i <= 12; i++) {
    relay.ingest(packet(9, i * 1000, true));
    t.mock.timers.tick(1000);
    await turn();
  }
  assert.ok(!relay.abort.signal.aborted);
  off();
  t.mock.timers.tick(600);
  await turn();
  assert.ok(relay.abort.signal.aborted);
});

test('教练的 AAC 先到，十秒后才有关键帧，声音可独立接入且不触发换线', async t => {
  const initial = header.subarray(0, 13 + 32 * 2);
  const { relay, urls, chunks } = await stalledSource(t, initial, true);
  const id = relay.buffer.id;
  const video = [];
  relay.subscribe(sink(video), { audioClock: true });
  for (let i = 0; i < 10; i++) {
    for (let n = 0; n < 50; n++) relay.ingest(packet(8, i * 1000 + n * 20));
    t.mock.timers.tick(1000);
    await turn();
    assert.equal(chunks.length, (i + 1) * 50);
    assert.equal(video.length, 0);
    assert.equal(relay.buffer.read(0), null);
  }
  relay.ingest(Buffer.concat([packet(9, 10000, true), packet(8, 10020)]));
  assert.deepEqual(urls, ['a']);
  assert.equal(relay.buffer.id, id);
  assert.equal(video.length, 1);
  assert.equal(relay.buffer.read(0).start, 10000);
  const audio = relay.buffer.read(9700, 10100, true);
  assert.ok(audio.start <= 9700);
  assert.equal(audio.end, 10020);
  const timestamps = [];
  new FlvParser().push(Buffer.concat(chunks), tag => {
    if (!tag.config) timestamps.push([tag.kind, tag.dts]);
  });
  assert.equal(timestamps.length, 501);
  assert.deepEqual(timestamps[0], [8, 0]);
  assert.deepEqual(timestamps.at(-1), [8, 10020]);
});

test('已送出首帧前音频后，CDN 轮换不能把第二个时间轴送入旧管道', async t => {
  const { urls, relay, pool, chunks } = await stalledSource(
    t,
    Buffer.concat([header.subarray(0, 13 + 64), packet(8, 0)]),
    true,
  );
  assert.equal(chunks.length, 1);
  for (let i = 0; i < 8; i++) {
    t.mock.timers.tick(1000);
    await turn();
  }
  assert.equal(pool.find(12, 80), undefined);
  assert.deepEqual(urls, ['a']);
  assert.equal(chunks.length, 1);
  assert.ok(relay.abort.signal.aborted);
  pool.get(12, 80).subscribe(sink(), { audioOnly: true });
  await turn();
  assert.deepEqual(urls, ['a', 'b']);
});

test('长期没有视频帧的纯声音源保持有界，不冒充可播放镜头', t => {
  const { relay } = isolated(t);
  relay.ingest(header.subarray(0, 13 + 64));
  for (let i = 0; i < 22000; i++) relay.ingest(packet(8, i));
  const b = relay.buffer;
  assert.ok(b.audioLead.length > 0 && b.audioLead.length <= 13);
  assert.ok(b.bytes <= 512 * 1024);
  assert.equal(
    b.bytes,
    b.audioLead.reduce((n, g) => n + g.size, 0),
  );
  assert.equal(b.read(0), null);
  assert.equal(b.seconds, 0);
  assert.ok(b.read(18000, 20000, true).end === 20000);
  relay.ingest(packet(9, 22000, true));
  assert.equal(b.read(0).start, 22000);
  relay.ingest(packet(9, 41000, true));
  assert.equal(b.audioLead.length, 0);
  assert.equal(
    b.bytes,
    b.groups.reduce((n, g) => n + g.size, 0),
  );
});

test('多原生地址与多条备用线连续无首帧，每次重连都能换到未试过的地址', async t => {
  const tried = [];
  const pool = new RelayPool({
    resolve: async () => ({
      liveStatus: 1,
      flvUrls: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
      nativeCount: 5,
      openFlv: async url => {
        tried.push(url);
        return { ok: false };
      },
    }),
  });
  t.after(() => pool.shutdown());
  for (let i = 0; i < 4; i++) {
    await new Promise(end => pool.get(57, 250).subscribe({ write: assert.fail, end }));
  }
  assert.deepEqual(tried, ['a', 'b', 'f', 'c', 'd', 'g', 'e', 'a', 'h', 'b', 'c', 'f']);
});

function sequence(kind, stamp, version) {
  const p = packet(kind, stamp, kind === 9, true);
  p[13] = version;
  return p;
}

function formatEvents(batch) {
  assert.ok(batch);
  const events = [];
  new FlvParser().push(Buffer.concat(batch.parts), tag => {
    events.push([tag.kind, tag.config ? 'cfg' + tag.data[13] : tag.dts]);
  });
  return events;
}

test('晚加入跨越采样率或画质变化时保留新配置，重复头与历史片段互不影响', t => {
  const { relay } = isolated(t);
  relay.ingest(header);
  const before = relay.buffer.read(0);
  const original = Buffer.concat(before.parts);
  relay.ingest(
    Buffer.concat([
      packet(8, 40),
      sequence(8, 40, 1),
      packet(8, 60),
      sequence(8, 60, 1),
      packet(8, 80),
      packet(9, 100),
      sequence(9, 100, 2),
      packet(9, 120, true),
      packet(8, 140),
    ]),
  );
  assert.deepEqual(formatEvents(relay.buffer.read(0)), [
    [9, 'cfg0'],
    [8, 'cfg0'],
    [9, 0],
    [8, 20],
    [8, 40],
    [8, 'cfg1'],
    [8, 60],
    [8, 80],
    [9, 100],
    [9, 'cfg2'],
    [9, 120],
    [8, 140],
  ]);
  assert.deepEqual(formatEvents(relay.buffer.read(0, 75, true)), [
    [8, 'cfg0'],
    [8, 0],
    [8, 20],
    [8, 'cfg1'],
    [8, 40],
  ]);
  assert.deepEqual(formatEvents(relay.buffer.read(120)), [
    [9, 'cfg2'],
    [8, 'cfg1'],
    [9, 0],
    [8, 20],
  ]);
  assert.deepEqual(Buffer.concat(before.parts), original);
  assert.deepEqual(formatEvents(relay.buffer.read(0, 35)), formatEvents(before));
  assert.equal(
    relay.buffer.groups[0].tags.some(tag => tag.config),
    false,
  );
});

test('教练音轨先于画面且中途切换编码时，预热不能永远沿用最早的配置', t => {
  const { relay } = isolated(t);
  relay.ingest(
    Buffer.concat([
      header.subarray(0, 13),
      sequence(8, 0, 4),
      packet(8, 0),
      packet(8, 30),
      sequence(8, 30, 5),
      packet(8, 50),
      sequence(8, 50, 5),
      packet(8, 70),
    ]),
  );
  assert.deepEqual(formatEvents(relay.buffer.read(0, Infinity, true)), [
    [8, 'cfg4'],
    [8, 0],
    [8, 30],
    [8, 'cfg5'],
    [8, 50],
    [8, 70],
  ]);
  assert.deepEqual(formatEvents(relay.buffer.read(60, Infinity, true)), [
    [8, 'cfg5'],
    [8, 0],
    [8, 20],
  ]);
  assert.equal(relay.buffer.groups.length, 0);
});

test('重复配置不扩大缓存，异常头与连续变更有上限，切换参数不是新的媒体帧', t => {
  const { relay } = isolated(t);
  relay.ingest(header);
  const { bytes, videoAt, audioAt } = relay.buffer;
  for (let i = 0; i < 500; i++) relay.ingest(sequence(8, 20 + i, 0));
  assert.equal(relay.buffer.bytes, bytes);
  assert.equal(relay.buffer.groups[0].changes, undefined);
  for (let i = 1; i <= 128; i++) relay.ingest(sequence(8, 1000 + i, i));
  assert.equal(relay.buffer.bytes, bytes + 128 * 32);
  assert.throws(() => relay.ingest(sequence(8, 1234, 150)), /编解码/);
  assert.throws(
    () => relay.buffer.add({ data: Buffer.alloc(256 * 1024 + 1), kind: 9, config: true }, 578),
    /编解码/,
  );
  assert.equal(relay.buffer.videoAt, videoAt);
  assert.equal(relay.buffer.audioAt, audioAt);
  assert.equal(relay.buffer.read(0).end, 20);
});

test('已出声的麦持续收到新 AAC，解码却卡住时提前恢复，不等浏览器耗尽预读', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const { ws, relay, clients } = await commentary(t);
  relay.ingest(header);
  const child = clients[0];
  child.stdout.emit('data', pcm(20));
  const listener = [];
  relay.subscribe(sink(listener));
  for (let i = 1; i <= 19; i++) {
    t.mock.timers.tick(100);
    relay.ingest(packet(8, i * 100));
    if (i <= 14) assert.equal(ws.readyState, 1);
  }
  assert.equal(ws.readyState, 3);
  assert.equal(child.kills, 1);
  assert.equal(relay.listeners.size, 1);
  assert.equal(listener.length, 20);
  assert.equal(relay.buffer.audioDts, 1900);
});

test('重复时间戳、短暂缺包或成批到达的语音不触发提前重启', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  for (const kind of ['重复', '迟到', '暂停', '回补']) {
    const { ws, relay, clients } = await commentary(t);
    relay.ingest(header);
    const child = clients[0];
    child.stdout.emit('data', pcm(10));
    if (kind === '迟到') {
      for (let i = 1; i <= 3; i++) {
        t.mock.timers.tick(1100);
        relay.ingest(packet(8, i * 1100));
      }
    } else {
      for (let i = 1; i <= 24; i++) {
        t.mock.timers.tick(100);
        if (kind === '暂停' && i === 12) t.mock.timers.tick(2100);
        relay.ingest(packet(8, kind === '重复' ? 20 : kind === '回补' ? 2500 + i * 20 : 100 * i));
      }
    }
    child.stdout.emit('data', pcm(2500));
    assert.equal(ws.readyState, 1, kind);
    assert.equal(child.kills, 0, kind);
    assert.equal(ws.sent.length, 2, kind);
  }
});
