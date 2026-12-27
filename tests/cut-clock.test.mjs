import test from 'node:test';
import assert from 'node:assert/strict';
import { readyForCut } from '../src/media/cutClock.js';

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
