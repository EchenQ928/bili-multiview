import test from 'node:test';
import assert from 'node:assert/strict';
import { observeCutClock, readyForCut, rememberCutSeek } from '../src/media/cutClock.js';

const entry = { originMs: 82000, relayId: 3, syncSource: 'audio', syncTargetLagSec: 8.65 };
function standby() {
  return {
    state: { ready: true },
    lastCorrection: 0,
    meta: { firstDts: 0, relayId: 3 },
    settings: { entry: { ...entry, syncTargetLagSec: 8 } },
    video: {
      paused: false,
      muted: true,
      readyState: 4,
      currentTime: 10,
      buffered: { length: 1, start: () => 0, end: () => 15 },
    },
    update(patch) {
      Object.assign(this.state, patch);
    },
  };
}

test('第 79 秒校时和切镜同时到达，按最新 650 毫秒偏移复核目标，恢复前不交接声音和画面', () => {
  const c = standby();
  assert.equal(readyForCut(c, undefined, 100000), true);
  assert.equal(readyForCut(c, entry, 100000), false);
  assert.equal(c.video.currentTime, 9.35);
  assert.equal(c.state.ready, false);
  assert.equal(readyForCut(c, entry, 100050), false);
  c.state.ready = true;
  c.video.currentTime += 0.25;
  assert.equal(readyForCut(c, entry, 100250), true);
  assert.equal(readyForCut(c, c.settings.entry, 100251), false);
  assert.equal(c.video.currentTime, 9.6);
});

test('校时只允许调整静音备用机位。异场、旧代、手动、拖动及缓冲不足不能改动当前画面', () => {
  for (const option of [
    'manual',
    'disposed',
    'visible',
    'audible',
    'playing',
    'seeking',
    'paused',
    'thin',
    'differentMatch',
    'lateCamera',
    'old',
  ]) {
    const c = standby(),
      fresh = { ...entry };
    if (['manual', 'disposed'].includes(option)) c[option] = true;
    if (['visible', 'audible'].includes(option)) c.settings[option] = true;
    if (['differentMatch', 'lateCamera'].includes(option)) fresh[option] = true;
    if (['paused', 'seeking'].includes(option)) c.video[option] = true;
    if (option === 'thin') c.video.buffered.end = () => 9.5;
    if (option === 'old') c.meta.relayId++;
    if (option === 'playing') c.video.muted = false;
    assert.equal(readyForCut(c, fresh, 100000), ['visible', 'audible'].includes(option), option);
    assert.equal(c.video.currentTime, 10);
    assert.equal(c.lastCorrection, 0);
  }
  const hls = standby();
  hls.meta = null;
  assert.equal(readyForCut(hls, entry, 100000), true);
  assert.equal(readyForCut(hls, { ...entry, relayPending: true }, 100000), false);
});

test('切到备用机位时遇到连续分步校时，等到新位置确认后再切，不跳动主屏', () => {
  for (const sign of [1, -1]) {
    const c = standby();
    const request = (ms, lead, offset = 0) => {
      const lag = 8 + (sign * lead) / 1000;
      const sample = { ...entry, syncTargetLagSec: lag };
      c.video.currentTime = 10 + ms / 1000 - (sign * offset) / 1000;
      const accepted = readyForCut(c, sample, 100000 + ms);
      c.settings.entry = sample;
      return accepted;
    };
    assert.equal(request(0, 0), true);
    assert.equal(request(300, 220), false);
    assert.equal(request(600, 220, 15), false);
    assert.equal(c.lastCorrection, 0);
    assert.equal(request(900, 440, 30), false);
    const forwardAllowance = sign < 0 ? 0.1 : 0;
    assert.ok(Math.abs(c.video.currentTime - (10.9 - sign * 0.44 + forwardAllowance)) < 0.001);
    assert.equal(c.lastCorrection, 100900);
    c.state.ready = true;
    assert.equal(request(1200, 440, 430), true);
    c.settings.visible = true;
    assert.equal(request(1500, 650, 440), true);
    assert.equal(c.lastCorrection, 100900);
  }
});

test('只有连续向前校正才预留半步，单步、反转、过期、大跳和不够的缓存都不抢跑', () => {
  for (const [first, second, interval, wait, expected] of [
    [220, 220, 900, 200, 100],
    [160, 210, 600, 0, 80],
    [200, 150, 700, 0, 75],
    [0, 220, 850, 50, 0],
    [-210, 220, 590, 0, 0],
    [260, 220, 740, 0, 0],
    [220, 650, 820, 0, 0],
    [220, 220, 1400, 0, 0],
    [220, 220, 940, 630, 0],
  ]) {
    const c = standby();
    const sample = ms => ({ ...entry, syncTargetLagSec: 8 - ms / 1000 });
    observeCutClock(c, sample(0), 82000, 99750);
    observeCutClock(c, sample(first), 82000, 100000);
    const next = sample(first + second);
    observeCutClock(c, next, 82000, 100000 + interval);
    const at = 100000 + interval + wait;
    const target = (at - 82000) / 1000 - next.syncTargetLagSec;
    c.video.currentTime = target - 0.45;
    c.video.buffered.end = () => target + 0.78;
    if (expected > 0) {
      assert.equal(readyForCut(c, next, at), false);
      assert.equal(c.lastCorrection, 0);
    }
    c.video.buffered.end = () => target + 2;
    assert.equal(readyForCut(c, next, at), false);
    assert.ok(Math.abs(c.video.currentTime - target - expected / 1000) < 0.001);
  }
});

test('后台先收到一次校时，给下一次校时留出时间，正常漂移和已经对齐的镜头不等', () => {
  const c = standby(),
    next = { ...entry, syncTargetLagSec: 8.22 };
  assert.equal(observeCutClock(c, c.settings.entry, 82000, 99500), false);
  assert.equal(observeCutClock(c, next, 82000, 99750), true);
  assert.equal(readyForCut(c, next, 100000), false);
  assert.equal(c.video.currentTime, 10);
  c.video.currentTime = 9.8;
  assert.equal(readyForCut(c, next, 100000), true);
  c.video.currentTime = 10.9;
  assert.equal(readyForCut(c, next, 100900), true);
  assert.equal(readyForCut(c, { ...next, leadMs: 440 }, 100900), true);
  assert.equal(readyForCut(c, { ...next, syncTargetLagSec: 8.2 }, 100900), true);
  assert.equal(c.lastCorrection, 0);
});

test('校时反复变化仍有等待上限，换流、校时失效、时钟回拨和长时间未采样后不延续旧状态', () => {
  const c = standby();
  const sample = (ms, lag, id = 3) =>
    observeCutClock(c, { relayId: id, syncTargetLagSec: lag }, 82000, ms);
  assert.equal(sample(0, 8), false);
  assert.equal(sample(300, 8.22), true);
  assert.equal(sample(900, 8), true);
  assert.equal(sample(1500, 8.22), true);
  assert.equal(sample(1600, 8.22), false);
  assert.equal(sample(2700, 8), true);
  assert.equal(sample(2800, 8.4, 4), false);
  assert.equal(sample(2900, 8.6, 4), true);
  assert.equal(sample(3000, null, 4), false);
  assert.equal(sample(3100, 8.3, 4), false);
  assert.equal(sample(3000, 8.5, 4), false);
  assert.equal(sample(5000, 8.2, 4), false);
  c.video.currentTime = NaN;
  assert.equal(readyForCut(c, entry, 100000), false);
  assert.equal(c.lastCorrection, 0);
});

test('延时从 650 毫秒逐步撤回，先合并首步，再计入这路上次定位时实际等帧的时间', () => {
  const c = standby();
  const at = 100000;
  const sample = lead => ({ ...entry, syncTargetLagSec: 8 + lead / 1000 });
  observeCutClock(c, sample(650), 82000, at - 1000);
  c.video.currentTime = 8.35;
  rememberCutSeek(c, c.video.currentTime, at - 1000);
  c.video.currentTime += 0.15;
  observeCutClock(c, sample(650), 82000, at - 750);
  c.video.currentTime = 9.27;
  assert.equal(readyForCut(c, sample(430), at), false);
  assert.equal(c.lastCorrection, 0);
  c.video.currentTime += 0.6;
  assert.equal(readyForCut(c, sample(210), at + 600), false);
  // Target 10.39, 100 ms measured decode time and a bounded half-step.
  assert.ok(Math.abs(c.video.currentTime - 10.59) < 0.001);
  c.state.ready = true;
  c.video.currentTime += 0.2;
  assert.equal(readyForCut(c, sample(210), at + 900), false);
  c.video.currentTime += 0.5;
  assert.equal(readyForCut(c, sample(0), at + 1400), true);
  assert.equal(c.lastCorrection, at + 600);
});

test('备用机位的定位耗时只在同一代近期使用，有上限，保留足够的画面缓冲', () => {
  for (const mode of [
    'positive',
    'stale',
    'replaced',
    'end',
    'backward',
    'unmuted',
    'visible',
    'manual',
    'audible',
    'late',
  ]) {
    const c = standby();
    const at = 100000;
    const previous = c.settings.entry;
    observeCutClock(c, previous, 82000, at - 500);
    rememberCutSeek(c, 9.5, at - 500);
    c.video.currentTime = 9.55;
    if (['visible', 'audible'].includes(mode)) c.settings[mode] = true;
    if (mode === 'manual') c.manual = true;
    if (mode === 'unmuted') c.video.muted = false;
    observeCutClock(c, previous, 82000, mode === 'late' ? at + 300 : at - 250);
    c.settings.visible = c.settings.audible = c.manual = false;
    c.video.muted = true;
    if (mode === 'stale') {
      for (let i = 1; i <= 31; i++) observeCutClock(c, previous, 82000, at + i * 1000);
    }
    const extra = mode === 'stale' ? 31 : mode === 'late' ? 1 : 0;
    c.video.currentTime = 10 + extra;
    c.video.buffered.end = () => (mode === 'end' ? 11.48 : 50);
    if (mode === 'replaced') c.meta.relayId++;
    const fresh = {
      ...previous,
      relayId: c.meta.relayId,
      syncTargetLagSec: mode === 'backward' ? 8.65 : 7.35,
    };
    assert.equal(readyForCut(c, fresh, at + extra * 1000), false);
    const expected =
      mode === 'positive' ? 10.77 : mode === 'end' ? 10 : mode === 'backward' ? 9.35 : 10.65;
    assert.ok(Math.abs(c.video.currentTime - expected - extra) < 0.001, mode);
  }
});
