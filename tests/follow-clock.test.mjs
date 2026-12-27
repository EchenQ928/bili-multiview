import test from 'node:test';
import assert from 'node:assert/strict';
import { changeRate, playbackPlan } from '../src/media/clock.js';
import { AudioEngine } from '../src/audio/AudioEngine.js';

test('教练切回原声先恢复原速，其他选手不受影响', () => {
  const engine = new AudioEngine();
  const opened = [];
  const player = rate => ({
    playbackRate: rate,
    paused: false,
    get muted() {
      return this.closed;
    },
    set muted(value) {
      this.closed = value;
      if (!value) opened.push(this.playbackRate);
    },
  });
  const a = player(0.915),
    b = player(1.085),
    c = player(0.98);
  for (const [index, v] of [a, b, c].entries()) engine.attach(index + 1, v);
  engine.unlock();
  engine.applyMix({ 1: { gain: 1 } });
  assert.equal(b.playbackRate, 1.085);
  engine.applyMix({ 2: { gain: 1 } });
  engine.applyMix({ 3: { gain: 1 } });
  assert.deepEqual(opened, [1, 1, 0.98]);
});

const start = {
  visible: true,
  primed: true,
  precise: true,
  followVoice: true,
  start: 0,
  end: 20,
  mediaOrigin: 100000,
  now: 118000,
  targetLag: 8,
  current: 10.65,
};

test('主屏跟随独立教练音轨时，单路校时向前向后调整均不跳帧、不越过目标', () => {
  for (const offset of [-0.65, 0.65]) {
    const state = { ...start, current: 10 + offset };
    let rate = 1,
      changed = 0,
      stable = Infinity;
    for (let tick = 0; tick < 100; tick++) {
      const plan = playbackPlan(state);
      assert.ok(plan.seek == null && !plan.wait);
      assert.ok(plan.error * offset <= 1e-6);
      if (changeRate(rate, plan.rate, tick * 250 - changed)) {
        rate = plan.rate;
        changed = tick * 250;
      }
      assert.ok(Math.abs(rate - 1) < 0.091);
      if (Math.abs(plan.error) < 0.15) stable = Math.min(stable, tick * 250);
      state.now += 250;
      state.current += rate / 4;
      state.end += 0.25;
    }
    assert.ok(stable > 5000 && stable <= 8250, '恢复至 150 毫秒耗时 ' + stable);
    assert.equal(rate, 1);
  }
});

test('未锁定、缓冲不足、后台、自己出声的机位不做额外追赶', () => {
  for (const patch of [
    { followVoice: false },
    { precise: false },
    { visible: false },
    { primed: false },
    { start: 9.9 },
    { end: 11 },
    { current: 10.08 },
    { mediaOrigin: null },
  ]) {
    const regular = playbackPlan({ ...start, ...patch, followVoice: false });
    const actual = playbackPlan({ ...start, ...patch });
    assert.deepEqual(actual, regular);
  }
});
