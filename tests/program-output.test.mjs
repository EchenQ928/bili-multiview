import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ProgramOutput,
  unlockOutput,
  closeOutput,
  checkOutput,
  destination,
  liveLatency,
} from '../src/audio/ProgramOutput.js';
import { CoachTrack } from '../src/audio/CoachBus.js';
function devices() {
  const live = new Set(),
    trace = [];
  const direct = {},
    track = {
      readyState: 'live',
      stop() {
        this.readyState = 'ended';
      },
    };
  const media = { stream: { getTracks: () => [track], getAudioTracks: () => [track] } };
  const node = () => ({
    connections: new Set(),
    gain: {
      value: 0,
      cancelScheduledValues() {},
      setValueAtTime(v) {
        this.value = v;
      },
    },
    connect(target) {
      this.target = target;
      this.connections.add(target);
      if ([direct, media].includes(target)) {
        live.add(target);
        trace.push(live.size);
      }
    },
    disconnect(target) {
      const ends = target == null ? [...this.connections] : [target];
      for (const end of ends) {
        this.connections.delete(end);
        live.delete(end);
      }
    },
  });
  const ctx = {
    state: 'running',
    currentTime: 0,
    destination: direct,
    createGain: node,
    createMediaStreamDestination: () => media,
    createBufferSource() {
      return { ...node(), start() {}, stop() {} };
    },
  };
  const el = {
    currentTime: 0,
    paused: false,
    play: async () => {},
    pause() {
      this.paused = true;
    },
  };
  return { ctx, el, media, direct, track, trace, live };
}
const settle = () => new Promise(r => setImmediate(r));

test('同一 AudioContext 的两队直播共享最终输出，只有一个出声终点', async () => {
  const { ctx, live } = devices();
  unlockOutput(ctx);
  unlockOutput(ctx);
  const a = new CoachTrack(ctx, 1, 8000),
    b = new CoachTrack(ctx, 2, 8000);
  assert.equal(a.output.target, destination(ctx));
  assert.equal(b.output.target, a.output.target);
  assert.equal(live.size, 1);
  checkOutput(ctx);
  a.close();
  b.close();
  closeOutput(ctx);
  closeOutput(ctx);
  assert.equal(live.size, 0);
});

test('WebKit 直播补偿只在媒体出口生效，排程和听到的位置一致，回退不叠加', async t => {
  const { ctx, el, live } = devices();
  for (const [key, value] of Object.entries({
    navigator: { userAgent: 'AppleWebKit/605.1 Safari/605' },
    document: { createElement: () => el },
  })) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => (saved ? Object.defineProperty(globalThis, key, saved) : delete globalThis[key]));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  ctx.baseLatency = 0.006;
  ctx.outputLatency = 0.014;
  ctx.createBuffer = (_, n) => ({ getChannelData: () => new Float32Array(n) });
  const make = ctx.createBufferSource;
  ctx.createBufferSource = () => ({ ...make(), playbackRate: {} });
  unlockOutput(ctx);
  t.after(() => closeOutput(ctx));
  assert.equal(liveLatency(ctx), 0.02);
  await settle();
  assert.equal(liveLatency(ctx), 0.1);
  const track = new CoachTrack(ctx, 1, 8000);
  for (let i = 0; i < 14; i++)
    track.accept(
      { origin: 1000, pts: i * 100, relay: 8, duration: 0.1, samples: new Int16Array(9600) },
      9000,
    );
  assert.ok(track.pump(9000));
  ctx.currentTime = 0.4;
  assert.equal(track.position(false).mediaMs, 500);
  assert.equal(track.position().mediaMs, 400);
  el.onerror();
  assert.equal(liveLatency(ctx), 0.02);
  assert.equal(live.size, 1);
  track.close();
});

test('WebKit 元素真正播放后才移交，媒体时钟不前进或设备失效自动退回且不双播', async () => {
  for (const trigger of ['clock', 'error', 'pause', 'track']) {
    const { ctx, el, media, direct, track, trace, live } = devices();
    const route = new ProgramOutput(ctx);
    route.setActive({}, true);
    route.openMedia(el);
    assert.deepEqual([...live], [direct]);
    await settle();
    assert.deepEqual([...live], [media]);
    assert.equal(route.route, 'media');
    if (trigger === 'clock') {
      const now = performance.now() + 4000;
      el.currentTime = 1;
      route.check(now);
      assert.equal(route.route, 'media');
      route.check(now + 1700);
    }
    if (trigger === 'pause') el.onpause();
    if (trigger === 'error') el.onerror();
    if (trigger === 'track') track.onended();
    assert.equal(route.fallbacks, 1);
    assert.deepEqual([...live], [direct]);
    assert.equal(Math.max(...trace), 1);
    assert.equal(track.readyState, 'ended');
    assert.equal(el.srcObject, null);
    route.close();
  }
});

test('播放被拒、挂起时退出、关闭后才到达的播放回执都不留第二音轨', async () => {
  for (const trigger of ['reject', 'throw', 'late', 'blocked']) {
    const { ctx, el, direct, live } = devices();
    const route = new ProgramOutput(ctx);
    const gate = Promise.withResolvers();
    if (trigger === 'reject')
      el.play = async () => {
        throw Error('denied');
      };
    if (trigger === 'throw')
      el.play = () => {
        throw Error('unsupported');
      };
    if (trigger === 'late') el.play = () => gate.promise;
    if (trigger === 'blocked') el.paused = true;
    route.openMedia(el);
    if (trigger === 'late') {
      route.close();
      gate.resolve();
    }
    await settle();
    assert.deepEqual([...live], trigger === 'late' ? [] : [direct]);
    assert.equal(el.srcObject, null);
    assert.equal(route.sink, null);
    route.close();
  }
});

function webKitRecovery(t, denied = false) {
  const { ctx, direct, trace, live, media, track } = devices();
  const elements = [];
  const createElement = () => {
    const el = {
      index: elements.length,
      muted: false,
      currentTime: 0,
      paused: false,
      async play() {
        if (denied && !this.index) throw Error('denied');
      },
      pause() {
        this.paused = true;
      },
    };
    elements.push(el);
    return el;
  };
  const saved = {};
  for (const [key, value] of Object.entries({
    navigator: { userAgent: 'AppleWebKit/605.1 Safari/605' },
    document: { createElement, hidden: false },
  })) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const fresh = ctx.createMediaStreamDestination;
  ctx.createMediaStreamDestination = () => {
    track.readyState = 'live';
    return fresh();
  };
  t.after(() => {
    closeOutput(ctx);
    for (const [key, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  });
  return { ctx, direct, trace, live, media, elements };
}

test('WebKit 首次拒播后普通更新不反复申请，点按恢复时重新连接原混音出口', async t => {
  const { ctx, direct, trace, live, media, elements } = webKitRecovery(t, true);
  unlockOutput(ctx, true);
  const input = destination(ctx);
  await settle();
  assert.deepEqual([...live], [direct]);
  unlockOutput(ctx);
  checkOutput(ctx);
  assert.equal(elements.length, 1);
  unlockOutput(ctx, true);
  unlockOutput(ctx, true);
  await settle();
  assert.equal(elements.length, 2);
  assert.equal(destination(ctx), input);
  assert.deepEqual([...live], [media]);
  assert.equal(Math.max(...trace), 1);
});

test('WebKit 正常播出后设备中断仅自动重试一次，静音后台不抢占，过期回调不能关闭新出口', async t => {
  const { ctx, direct, trace, live, media, elements } = webKitRecovery(t);
  const output = new ProgramOutput(ctx);
  t.after(() => output.close());
  output.openMedia(document.createElement('audio'));
  await settle();
  const stalePause = elements[0].onpause;
  stalePause();
  assert.deepEqual([...live], [direct]);
  const now = performance.now();
  document.hidden = true;
  output.check(now + 1000);
  assert.equal(elements.length, 1);
  document.hidden = false;
  ctx.state = 'interrupted';
  output.check(now + 2000);
  assert.equal(elements.length, 1);
  ctx.state = 'running';
  output.check(now + 3000);
  await settle();
  stalePause();
  assert.equal(elements.length, 2);
  assert.deepEqual([...live], [media]);
  elements[1].onerror();
  output.check(now + 4000);
  output.check(now + 60000);
  assert.deepEqual([...live], [direct]);
  assert.equal(elements.length, 2);
  assert.equal(Math.max(...trace), 1);
});

test('WebKit 只在教练麦实际播出时开放媒体元素，原声、预热和静音期间关闭', async t => {
  const { ctx, elements, media, live } = webKitRecovery(t);
  unlockOutput(ctx, true);
  await settle();
  const [el] = elements;
  const a = new CoachTrack(ctx, 1, 8000);
  const b = new CoachTrack(ctx, 2, 8000);
  assert.equal(el.muted, true);
  a.gain(0.75);
  assert.equal(el.muted, false);
  a.gain(0);
  b.gain(0.6);
  a.close();
  await settle();
  assert.equal(el.muted, false, '回收上一队的麦不打断另一队');
  b.gain(0);
  await settle();
  assert.equal(el.muted, true, '听选手原声时不混入空媒体流');
  el.muted = false;
  checkOutput(ctx);
  assert.equal(el.muted, true, '设备变化不能重新打开闲置的出口');
  b.gain(0.6);
  assert.equal(el.muted, false);
  b.close();
  b.gain(1);
  await settle();
  assert.equal(el.muted, true, '已关闭的教练不能重新取得出口');
  assert.equal(el.paused, false);
  assert.equal(elements.length, 1);
  assert.deepEqual([...live], [media]);
});

test('WebKit 延迟许可、长时间闲置与设备恢复均按最新的播出状态开声', async t => {
  const { ctx, elements } = webKitRecovery(t);
  const output = new ProgramOutput(ctx);
  t.after(() => output.close());
  const source = {};
  const gate = Promise.withResolvers();
  const el = document.createElement('audio');
  el.play = () => gate.promise;
  output.openMedia(el);
  assert.equal(el.muted, true);
  output.setActive(source, true);
  assert.equal(el.muted, true, '直接输出仍在使用');
  output.setActive(source, false);
  gate.resolve();
  await settle();
  assert.equal(el.muted, true);
  const now = performance.now();
  output.check(now + 4000);
  assert.equal(output.route, 'media', '静音时的时钟停顿不触发重连');
  output.setActive(source, true);
  assert.equal(el.muted, false);
  el.onpause();
  assert.equal(el.muted, true);
  output.check(now + 5000);
  await settle();
  assert.equal(elements.length, 2);
  assert.equal(elements[1].muted, false);
  output.setActive(source, false);
  output.close();
  await settle();
  assert.equal(elements[1].muted, true);
});
