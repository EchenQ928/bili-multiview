import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioEngine } from '../src/audio/AudioEngine.js';
import { CoachBus, CoachTrack, Commentary, readFrame } from '../src/audio/CoachBus.js';
import { Leveler } from '../src/audio/Leveler.js';

test('教练音量补偿使用预读峰值，安静时不抬底噪，关闭后恢复原音量', () => {
  const gain = new Leveler();
  const quiet = { rms: 0.0004, peak: 0.003 },
    voice = { rms: 0.006, peak: 0.045 },
    shout = { rms: 0.3, peak: 0.995 };
  for (let i = 0; i < 40; i++) gain.adjust(quiet, [quiet], 0.1, true);
  assert.equal(gain.gain, 1);
  for (let i = 0; i < 45; i++) gain.adjust(voice, [voice], 0.1, true);
  assert.ok(gain.gain > 10 && gain.gain <= 12);
  const first = gain.adjust(voice, [voice, voice, voice, shout], 0.1, true);
  assert.ok(first.to < first.from);
  const limiter = gain.adjust(shout, [], 0.1, true);
  assert.ok(Math.max(limiter.from, limiter.to) * shout.peak <= 0.95);
  assert.equal(gain.adjust(voice, [], 0.1, false).to, 1);
  for (let i = 0; i < 80; i++) gain.adjust(quiet, [], 0.1, true);
  assert.ok(gain.gain <= 1.01);
});

function native() {
  return {
    paused: false,
    muted: false,
    volume: 1,
    readyState: 4,
    dataset: {},
    play() {
      this.paused = false;
      return Promise.resolve();
    },
  };
}

test('音轨切换先关闭上一路，Safari 原生静音和音量归零同时成立', () => {
  const engine = new AudioEngine();
  const a = native(),
    b = native();
  let testTransitions = false;
  let ap = false;
  Object.defineProperty(a, 'muted', {
    get: () => ap,
    set: v => {
      if (!v && testTransitions) assert.ok(b.muted && !b.volume);
      ap = v;
    },
  });
  const old = engine.attach(1, a);
  engine.attach(2, b);
  engine.applyMix({ 1: { gain: 1 } });
  assert.ok(a.muted && a.volume === 0);
  engine.unlock();
  assert.ok(!a.muted && a.volume === 1 && b.muted && !b.volume);
  engine.applyMix({ 2: { gain: 1 } }, 0.75);
  assert.ok(!b.muted && b.volume === 0.75 && a.muted && !a.volume);
  testTransitions = true;
  engine.applyMix({ 1: { gain: 0.5 } }, 0.8);
  assert.ok(!a.muted && a.volume === 0.4 && b.muted && !b.volume);
  a.dataset.holding = 'true';
  engine.enforceSingle(1);
  assert.ok(a.muted && !a.volume);
  const newer = native();
  engine.attach(1, newer);
  old();
  assert.equal(engine.videos.get(1), newer);
  engine.applyMix({ 1: { gain: 1 } }, 1, true);
  assert.ok(newer.muted && !newer.volume && b.muted && !b.volume);
});

test('拒绝自动出声时继续静音播放，同一元素合并 play 请求，允许点按恢复', async () => {
  const engine = new AudioEngine(),
    el = native();
  el.paused = true;
  let blocked = true,
    tries = 0;
  const messages = [];
  engine.onBlocked = (v, id) => messages.push([v, id]);
  el.play = async () => {
    tries++;
    if (blocked && !el.muted) throw Object.assign(new Error(), { name: 'NotAllowedError' });
    el.paused = false;
  };
  engine.attach(1, el);
  engine.unlock();
  engine.applyMix({ 1: { gain: 0.4 } });
  await Promise.all([engine.requestPlay(1, el), engine.requestPlay(1, el)]);
  assert.equal(tries, 2);
  assert.deepEqual(messages, [[true, 1]]);
  assert.ok(el.muted && !el.volume && !el.paused);
  engine.enforceSingle(1);
  assert.ok(el.muted);
  blocked = false;
  engine.retry();
  assert.ok(!el.muted && el.volume === 0.4 && !el.paused);
  assert.deepEqual(messages.at(-1), [false, undefined]);
});

// Empty PCM packets exercise the transport and scheduling math. No physical
// output device, live network or synthetic audio is used by these mocks.
function packet(pts, origin = 100000, relay = 6) {
  const data = new ArrayBuffer(20 + 19200);
  const h = new DataView(data);
  h.setUint32(0, relay, true);
  h.setFloat64(4, pts, true);
  h.setFloat64(12, origin, true);
  return data;
}

function context() {
  const ctx = {
    currentTime: 0,
    state: 'running',
    nodes: [],
    createGain() {
      return {
        connect() {},
        disconnect() {},
        gain: {
          value: 0,
          cancelScheduledValues() {},
          setValueAtTime(v) {
            this.value = v;
          },
        },
      };
    },
    createBuffer(channel, count, sampleRate) {
      assert.equal(channel, 2);
      assert.equal(sampleRate, 48000);
      return { getChannelData: () => new Float32Array(count), duration: count / sampleRate };
    },
    createBufferSource() {
      const n = {
        playbackRate: { value: 1 },
        connect() {},
        disconnect() {},
        stop() {
          this.closed = true;
        },
        start(at, skip) {
          this.at = at;
          this.skip = skip;
        },
      };
      ctx.nodes.push(n);
      return n;
    },
  };
  return ctx;
}

test('PCM 头、延迟调度、慢速校时、积压回收和时间戳换代', () => {
  const ctx = context();
  const track = new CoachTrack(ctx, 11, 8000);
  assert.equal(readFrame(new ArrayBuffer(15)), null);
  assert.equal(readFrame(packet(NaN)), null);
  assert.equal(readFrame(packet(253)).duration, 0.1);
  for (let i = 0; i < 260; i++) {
    ctx.currentTime = 0.1 * i;
    track.enqueue(packet(i * 100));
    track.pump(100000 + i * 100);
    if (i < 79) assert.equal(ctx.nodes.length, 0);
    if (i === 121) track.delay += 50;
  }
  assert.ok(ctx.nodes.length > 180);
  for (let i = 1; i < ctx.nodes.length; i++) {
    const cur = ctx.nodes[i],
      prev = ctx.nodes[i - 1];
    const expected = prev.at + (prev.buffer.duration - prev.skip) / prev.playbackRate.value;
    assert.ok(Math.abs(cur.at - expected) < 1e-7);
    assert.ok(cur.playbackRate.value >= 0.986 && cur.playbackRate.value <= 1.014);
  }
  assert.equal(track.gaps, 0);
  assert.ok(Math.abs(track.errorMs) < 15);
  assert.ok(track.queue.length < 81);
  track.enqueue(packet(0, 110000, 7));
  assert.equal(track.queue.length, 1);
  track.close();
  assert.ok(ctx.nodes.every(n => n.closed));
});

test('热切等新音轨有连续缓冲才释放旧轨，断线提前预热，退出全部关声', t => {
  const oldWS = globalThis.WebSocket,
    oldLoc = globalThis.location;
  const requests = [];
  globalThis.location = { href: 'http://127.0.0.1:3457/' };
  globalThis.WebSocket = class {
    constructor(url) {
      this.url = new URL(url);
      requests.push(this);
    }
    close() {
      this.onclose?.();
    }
  };
  t.after(() => {
    globalThis.WebSocket = oldWS;
    globalThis.location = oldLoc;
  });
  const bus = new CoachBus(),
    ctx = (bus.ctx = context());
  bus.setVolume(0.7);
  const now = Date.now();
  bus.select(11);
  bus.pump(8000, now);
  const one = bus.pending;
  for (let i = 0; i < 20; i++) one.enqueue(packet(i * 100, now - 8000));
  bus.pump(8000, now);
  assert.equal(bus.active, null);
  assert.equal(one.position(), null);
  ctx.currentTime = 0.11;
  bus.pump(8000, now + 110);
  assert.equal(bus.active.id, 11);
  ctx.outputLatency = 0.023;
  assert.deepEqual(one.position(), { roomId: 11, relayId: 6, mediaMs: 87 });
  ctx.outputLatency = 0;
  assert.equal(one.output.gain.value, 0.7);
  bus.select(12);
  bus.pump(8000, now);
  const two = bus.pending;
  bus.pump(8000, now);
  assert.equal(bus.active, one);
  assert.equal(two.output.gain.value, 0);
  for (let i = 0; i < 14; i++) two.enqueue(packet(i * 100, now - 8000));
  bus.pump(8000, now + 110);
  assert.equal(bus.active, one);
  assert.ok(one.position(false));
  assert.equal(two.position(false), null);
  ctx.outputLatency = 0.06;
  ctx.currentTime = 0.22;
  bus.pump(8000, now + 220);
  assert.equal(bus.position().roomId, 11);
  ctx.currentTime = 0.29;
  assert.equal(bus.position().roomId, 12);
  assert.ok(two.position(false));
  assert.equal(bus.active, two);
  assert.ok(one.expired && !one.output.gain.value);
  assert.equal(two.output.gain.value, 0.7);
  two.ws.close();
  bus.pump(8000, now);
  assert.ok(bus.pending && bus.active === two);
  assert.equal(requests.length, 3);
  bus.select(12, 10000);
  bus.pump(8000, now);
  assert.equal(requests.at(-1).url.searchParams.get('qn'), '10000');
  bus.stop();
  assert.ok(two.expired && !two.output.gain.value);
  assert.equal(bus.pending, null);
  assert.equal(bus.active, null);
});

test('初次语音校时晚于已排程的声音，持续偏差只额外预热一次且保留原声至接替', t => {
  const oldWS = globalThis.WebSocket,
    oldLoc = globalThis.location;
  globalThis.location = { href: 'http://127.0.0.1:3457/' };
  globalThis.WebSocket = class {
    close() {
      this.onclose?.();
    }
  };
  t.after(() => {
    globalThis.WebSocket = oldWS;
    globalThis.location = oldLoc;
  });
  const bus = new CoachBus(),
    ctx = (bus.ctx = context());
  const now = Date.now();
  const play = (ms, delay) => {
    ctx.currentTime = ms / 1000;
    bus.pump(delay, now + ms);
  };
  const submit = track => {
    for (let i = 0; i < 36; i++) track.enqueue(packet(i * 100, now - 8000));
  };
  bus.select(11);
  play(0, 8000);
  const first = bus.pending;
  submit(first);
  play(0, 8000);
  play(110, 8000);
  play(165, 8200);
  play(220, 8000);
  assert.equal(bus.pending, null);
  for (let i = 5; i < 15; i++) play(55 * i, 8180);
  assert.ok(bus.pending && !first.expired && first.output.gain.value);
  const second = bus.pending;
  submit(second);
  play(825, 8180);
  assert.equal(bus.active, first);
  play(935, 8180);
  assert.equal(bus.active, second);
  assert.ok(first.expired);
  assert.ok(Math.abs(bus.position().mediaMs - 755) < 2);
  for (let i = 18; i < 39; i++) play(55 * i, 8010);
  assert.equal(bus.pending, null);
  assert.equal(bus.gapCount, 0);
  bus.stop();
});

test('教练 PCM 中断即回退，暂停丢弃旧排程，恢复先暖机，选手音轨不能被当作教练麦', t => {
  const oldWS = globalThis.WebSocket,
    oldLoc = globalThis.location;
  globalThis.location = { href: 'http://127.0.0.1:3457/' };
  globalThis.WebSocket = class {
    close() {
      this.onclose?.();
    }
  };
  t.after(() => {
    globalThis.WebSocket = oldWS;
    globalThis.location = oldLoc;
  });
  const bus = new CoachBus(),
    ctx = (bus.ctx = context());
  const changes = [];
  bus.onChange = event => changes.push(event);
  const now = Date.now();
  bus.select(11);
  bus.pump(8000, now);
  const one = bus.pending;
  for (let i = 0; i < 6; i++) one.enqueue(packet(i * 100, now - 8000));
  for (let i = 0; i < 8; i++) one.enqueue(packet(2000 + i * 100, now - 8000));
  bus.pump(8000, now);
  ctx.currentTime = 0.11;
  bus.pump(8000, now + 110);
  assert.equal(bus.audibleId, 11);
  ctx.currentTime = 0.8;
  bus.pump(8000, now + 800);
  assert.ok(one.queue.length && !one.output.gain.value);
  assert.equal(changes.at(-1).id, null);
  ctx.currentTime = 1.95;
  bus.pump(8000, now + 1950);
  assert.equal(bus.audibleId, null);
  ctx.currentTime = 2.06;
  bus.pump(8000, now + 2060);
  assert.equal(bus.audibleId, 11);
  assert.equal(one.output.gain.value, 1);
  assert.equal(changes.at(-1).gaps, 1);
  ctx.state = 'interrupted';
  bus.pump(8000, now + 2200);
  assert.equal(bus.audibleId, null);
  assert.ok(one.expired && ctx.nodes.every(n => n.closed));
  assert.equal(changes.at(-1).state, 'blocked');
  ctx.state = 'running';
  bus.pump(8000, now + 3240);
  assert.ok(bus.pending && !bus.active);
  bus.select(1, 250, 'player');
  bus.pump(8000, now + 3300);
  const pov = bus.pending;
  for (let i = 0; i < 8; i++) pov.enqueue(packet(3300 + i * 100, now - 8000));
  bus.pump(8000, now + 3300);
  ctx.currentTime += 0.11;
  bus.pump(8000, now + 3410);
  assert.equal(bus.audibleId, 1);
  bus.select(11);
  assert.equal(bus.audibleId, null);
  assert.ok(pov.expired);
  bus.stop();
});

test('双方教练独立校时、交替出声，固定第二路不重连，静音切镜不漏声', t => {
  const oldWS = globalThis.WebSocket,
    oldLoc = globalThis.location;
  const sockets = [];
  globalThis.location = { href: 'http://127.0.0.1:3457/' };
  globalThis.WebSocket = class {
    constructor(url) {
      this.id = +new URL(url).searchParams.get('roomId');
      sockets.push(this);
    }
    close() {
      this.closed = true;
      this.onclose?.();
    }
  };
  t.after(() => {
    globalThis.WebSocket = oldWS;
    globalThis.location = oldLoc;
  });
  const sound = new Commentary();
  const ctx = context(),
    [a, b] = sound.channels;
  a.ctx = b.ctx = ctx;
  const A = 5236391,
    B = 1508259,
    now = Date.now();
  const pair = [A, B],
    offsets = { [A]: 8000, [B]: 8650 };
  sound.select(A, 80, 'coach', pair);
  sound.setVolume(0.7);
  sound.pump(8000, now, offsets);
  assert.deepEqual(
    sockets.map(s => s.id),
    pair,
  );
  for (const ch of [a, b])
    for (let i = 0; i < 24; i++) {
      ch.pending.enqueue(packet(i * 100, now - offsets[ch.wanted]));
    }
  sound.pump(8000, now, offsets);
  ctx.currentTime = 0.12;
  sound.pump(8000, now + 120, offsets);
  const first = a.active,
    second = b.active;
  assert.equal(sound.position().roomId, A);
  assert.equal(second.delay, 8650);
  const levels = () => [first, second].map(track => track.output.gain.value);
  assert.deepEqual(levels(), [0.7, 0]);
  ctx.outputLatency = 0.05;
  sound.select(B, 80, 'coach', pair);
  assert.equal(sound.audibleId, B);
  assert.deepEqual(levels(), [0, 0.7]);
  assert.equal(sound.position(), null);
  ctx.currentTime = 0.19;
  assert.equal(sound.position().roomId, B);
  sound.setVolume(0);
  sound.select(A, 80, 'coach', [B, A]);
  assert.deepEqual(levels(), [0, 0]);
  sound.setVolume(0.7);
  assert.deepEqual(levels(), [0.7, 0]);
  sound.select(B, 80, 'coach');
  sound.pump(8650, now + 190);
  assert.equal(sound.audibleId, B);
  assert.equal(b.active, second);
  assert.deepEqual(levels(), [0, 0.7]);
  assert.equal(sockets.length, 2);
  assert.ok(first.expired && !second.expired);
  sound.stop();
  assert.ok(sockets.every(s => s.closed));
  assert.deepEqual(levels(), [0, 0]);
});

test('画面稳定滞后才渐进补偿教练音轨，跳过刚切镜、无效时钟和瞬时卡顿', async () => {
  const { PresentationDelay } = await import('../src/audio/PresentationDelay.js');
  const clock = new PresentationDelay();
  let at = 20000;
  const sample = (skew, av, active = true) => clock.update({ at: (at += 1000), skew, av, active });
  for (let i = 0; i < 25; i++) assert.equal(sample(70, 69, false), 0);
  for (let i = 0; i < 20; i++) assert.equal(sample(60, -100), 0);
  at += 10000;
  for (let i = 0; i < 9; i++) assert.equal(sample(70, 70), 0);
  for (let i = 0; i < 25; i++) {
    const before = clock.ms;
    const after = sample(70 + (i % 3), 70 - before);
    assert.ok(after >= before && after - before <= 5);
  }
  assert.ok(Math.abs(clock.ms - 70) <= 7);
  const steady = clock.ms;
  for (const x of [null, NaN, 520, -230, undefined]) assert.equal(sample(x, x), steady);
  at += 10000;
  for (let i = 0; i < 50; i++) sample(5, 5 - clock.ms);
  assert.ok(Math.abs(clock.ms) <= 7);
});

test('一位教练离线后保留另一位教练的缓冲，切回该队无需重连，两种左右顺序均成立', t => {
  const oldWS = globalThis.WebSocket,
    oldLocation = globalThis.location;
  const sockets = [];
  globalThis.location = { href: 'http://127.0.0.1:3457/' };
  globalThis.WebSocket = class {
    constructor(url) {
      this.id = +new URL(url).searchParams.get('roomId');
      sockets.push(this);
    }
    close() {
      this.closed = true;
      this.onclose?.();
    }
  };
  t.after(() => {
    globalThis.WebSocket = oldWS;
    globalThis.location = oldLocation;
  });
  for (const keep of [5236391, 11770282]) {
    const before = sockets.length;
    const pair = [5236391, 11770282],
      gone = pair.find(id => id !== keep),
      ctx = context();
    const now = Date.now(),
      sound = new Commentary(),
      ids = [];
    sound.onChange = state => ids.push(state.id);
    for (const bus of sound.channels) bus.ctx = ctx;
    sound.select(gone, 80, 'coach', pair);
    sound.setVolume(0.7);
    sound.pump(8000, now);
    for (const bus of sound.channels)
      for (let i = 0; i < 24; i++) bus.pending.enqueue(packet(i * 100, now - 8000));
    sound.pump(8000, now);
    ctx.currentTime = 0.12;
    sound.pump(8000, now + 120);
    assert.equal(sound.audibleId, gone);
    const track = sound.channels.find(c => c.wanted === keep).active;
    sound.select(null, 80, 'coach', [keep]);
    assert.equal(ids.at(-1), null);
    assert.equal(sound.audibleId, null);
    assert.equal(track.expired, false);
    assert.equal(track.output.gain.value, 0);
    assert.deepEqual(
      sockets
        .slice(before)
        .filter(s => !s.closed)
        .map(s => s.id),
      [keep],
    );
    for (let i = 0; i < 3; i++) {
      sound.select(keep, 80, 'coach', [keep]);
      assert.equal(sound.audibleId, keep);
      assert.equal(track.output.gain.value, 0.7);
      sound.select(null, 80, 'coach', [keep]);
      assert.equal(sound.audibleId, null);
      assert.equal(track.output.gain.value, 0);
    }
    assert.equal(sockets.length, before + 2);
    sound.select(keep, 80, 'coach', pair);
    sound.pump(8000, now + 120);
    assert.equal(sockets.length, before + 3);
    assert.equal(sockets.at(-1).id, gone);
    assert.equal(sound.selected.active, track);
    sound.stop();
    assert.ok(sockets.every(s => s.closed));
  }
});

test('校时时复用同一路已解码音频，换队或超过缓存范围才打开新连接', t => {
  const saved = { WebSocket: globalThis.WebSocket, location: globalThis.location };
  t.after(() => Object.assign(globalThis, saved));
  const sockets = [];
  globalThis.location = { href: 'http://127.0.0.1:3457/' };
  globalThis.WebSocket = class {
    constructor() {
      sockets.push(this);
    }
    close() {
      this.closed = true;
      this.onclose?.();
    }
  };
  const ctx = context(),
    now = Date.now();
  const first = new CoachTrack(ctx, 11, 8000);
  first.start(null, now);
  for (let i = 0; i < 90; i++) sockets[0].onmessage({ data: packet(i * 100, now - 9000) });
  const correction = new CoachTrack(ctx, 11, 8495);
  correction.start(first, now);
  assert.equal(sockets.length, 1);
  assert.ok(correction.queue.length > 60);
  assert.equal(first.queue.at(-1), correction.queue.at(-1));
  first.close();
  assert.ok(!sockets[0].closed);
  sockets[0].onmessage({ data: packet(9000, now - 9000) });
  assert.equal(correction.queue.at(-1).pts, 9000);
  const other = new CoachTrack(ctx, 12, 8495);
  other.start(correction, now);
  assert.equal(sockets.length, 2);
  const cold = new CoachTrack(ctx, 11, 11000);
  cold.start(correction, now);
  assert.equal(sockets.length, 3);
  const feed = correction.feed;
  for (let i = 91; i < 600; i++) sockets[0].onmessage({ data: packet(i * 100, now - 9000) });
  assert.ok(feed.bytes <= 4800000 && feed.history.length <= 241);
  sockets[0].onmessage({ data: packet(0, now, 99) });
  assert.equal(feed.history.length, 1);
  assert.equal(correction.queue.length, 1);
  for (const track of [correction, other, cold]) track.close();
  assert.ok(sockets.every(s => s.closed));
  assert.equal(feed.bytes, 0);
});

test('候选麦已排程后才收到正负 650 毫秒校时，首句沿用同一连接按新位置连续播放', t => {
  const oldWS = globalThis.WebSocket,
    oldLoc = globalThis.location;
  globalThis.location = { href: 'http://127.0.0.1:3457/' };
  let opened = 0;
  globalThis.WebSocket = class {
    constructor() {
      opened++;
    }
    close() {
      this.onclose?.();
    }
  };
  t.after(() => {
    globalThis.WebSocket = oldWS;
    globalThis.location = oldLoc;
  });
  for (const offset of [650, -650]) {
    const bus = new CoachBus(),
      ctx = (bus.ctx = context()),
      now = Date.now();
    const play = (ms, delay) => {
      ctx.currentTime = ms / 1000;
      bus.pump(delay, now + ms);
    };
    const before = opened;
    bus.select(11);
    play(0, 8000);
    const original = bus.pending,
      feed = original.feed;
    for (let i = 0; i < 58; i++) feed.accept(packet(i * 100, now - 10000));
    play(55, 8000);
    assert.ok(original.next > 0 && !original.position(false));
    for (let ms = 110; ms <= 2150; ms += 55) {
      play(ms, 8000 + offset);
      if (ms < 275) continue;
      const location = bus.position();
      assert.ok(
        location && Math.abs(location.mediaMs - (2000 + ms - offset)) < 4,
        JSON.stringify({ ms, offset, at: location?.mediaMs }),
      );
      assert.equal(bus.active.feed, feed);
      assert.equal(bus.active.gaps, 0);
    }
    assert.ok(original.expired);
    assert.equal(bus.gapCount, 0);
    assert.equal(opened, before + 1);
    bus.stop();
  }
});

test('预热时重复的旧片不能冒充中断恢复，原音轨自行恢复时释放多余解码器', t => {
  const oldWS = globalThis.WebSocket,
    oldLoc = globalThis.location;
  globalThis.location = { href: 'http://127.0.0.1:3457/' };
  let sockets = 0;
  globalThis.WebSocket = class {
    constructor() {
      sockets++;
    }
    close() {
      this.onclose?.();
    }
  };
  t.after(() => {
    globalThis.WebSocket = oldWS;
    globalThis.location = oldLoc;
  });
  for (const revived of [false, true]) {
    const bus = new CoachBus(),
      ctx = (bus.ctx = context()),
      now = Date.now(),
      count = sockets;
    const play = ms => {
      ctx.currentTime = ms / 1000;
      bus.pump(8000, now + ms);
    };
    const fill = (track, first, last) => {
      for (let i = first; i < last; i++) track.feed.accept(packet(i * 100, now - 8000));
    };
    bus.select(11);
    play(0);
    const first = bus.pending;
    fill(first, 0, 95);
    // wall time in this test runs ahead of Date.now()
    first.lastReceived = now;
    for (let i = 1; i <= 33; i++) play(i * 100);
    const probe = bus.pending;
    assert.ok(probe && bus.active === first);
    fill(probe, 10, 95);
    probe.lastReceived = now + 3300;
    for (let i = 34; i <= 70; i++) play(i * 100);
    assert.equal(sockets, count + 2);
    assert.equal(bus.active, first);
    assert.equal(bus.pending, probe);
    assert.equal(probe.sources.size, 0);
    const good = revived ? first : probe;
    fill(good, 95, 108);
    good.lastReceived = now + 7100;
    play(7100);
    play(7220);
    assert.equal(bus.active, good);
    assert.equal(bus.pending, null);
    assert.equal((revived ? probe : first).expired, true);
    assert.equal(bus.gapCount, 0);
    bus.stop();
  }
});
