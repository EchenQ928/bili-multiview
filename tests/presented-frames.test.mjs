import test from 'node:test';
import assert from 'node:assert/strict';
import { PresentedFrames, videoSkew } from '../src/media/PresentedFrames.js';

function source() {
  const video = {
    readyState: 4,
    paused: false,
    currentTime: 9,
    addEventListener(event, cb) {
      this[event + 'Handler'] = cb;
    },
    removeEventListener(event) {
      delete this[event + 'Handler'];
    },
    requestVideoFrameCallback(cb) {
      this.callback = cb;
      return 3;
    },
    cancelVideoFrameCallback(id) {
      this.cancelled = id;
    },
    frame(at, mediaTime, expectedDisplayTime) {
      this.at = at;
      this.callback(at, { mediaTime, expectedDisplayTime });
    },
  };
  return {
    video,
    serial: 3,
    meta: { relayId: 8, firstDts: 2000 },
    position() {
      return { relayId: 8, mediaMs: 11000 };
    },
  };
}

test('播放头领先时以最近已到显示时间的帧校时，过期帧失效', () => {
  const p = source(),
    clock = new PresentedFrames(() => p.video.at);
  const close = clock.watch(p);
  assert.equal(clock.position(p, 1000), null);
  p.video.frame(1000, 8.85, 1006);
  p.video.frame(1030, 8.883, 1040);
  const picture = clock.position(p, 1035);
  assert.deepEqual(picture, { relayId: 8, mediaMs: 10850 });
  const entry = { relayId: 8, originMs: 10000, syncTargetLagSec: 8 };
  assert.equal(videoSkew(picture, entry, 29000), 150);
  assert.equal(videoSkew(picture, { ...entry, syncTargetLagSec: null }, 29000), null);
  assert.equal(videoSkew(picture, { ...entry, originMs: null }, 29000), null);
  assert.equal(clock.position(p, 1040).mediaMs, 10883);
  assert.equal(clock.position(p, 1161), null);
  p.video.frame(1200, 9.05);
  assert.deepEqual(clock.position(p, 1200), { relayId: 8, mediaMs: 11050 });
  close();
  assert.equal(p.video.cancelled, 3);
  assert.equal(clock.position(p, 1201), null);
});

test('换源、拖动和切镜不拿上一帧校时。迟到回调不能改写新镜头', () => {
  const a = source(),
    b = source(),
    c = new PresentedFrames(() => Math.max(a.video.at || 0, b.video.at || 0));
  const off = c.watch(a);
  a.video.frame(100, 8.89);
  a.serial++;
  assert.equal(c.position(a, 101), null);
  a.video.frame(103, 8.91);
  a.meta.relayId++;
  assert.equal(c.position(a, 106), null);
  a.video.frame(108, 8.92);
  a.video.seekingHandler();
  assert.equal(c.position(a, 110), null);
  const bye = c.watch(b);
  b.video.frame(120, 1);
  a.video.frame(122, 8.93);
  off();
  assert.equal(c.position(b, 124).mediaMs, 3000);
  assert.equal(c.position(a, 124), null);
  b.video.paused = true;
  assert.equal(c.position(b, 125), null);
  bye();
  b.video.paused = false;
  delete b.video.requestVideoFrameCallback;
  assert.deepEqual(c.position(b, 125), b.position());
});

test('WebKit 的预计显示时间跨时钟域时用本页收到该解码帧的单调时间', () => {
  const p = source(),
    clock = new PresentedFrames(() => p.video.at);
  const close = clock.watch(p);
  p.video.frame(18511, 10.327, -1628986318);
  assert.equal(clock.position(p, 18512).mediaMs, 12327);
  p.video.frame(18544, 10.36, 1628986351);
  assert.equal(clock.position(p, 18545).mediaMs, 12360);
  assert.equal(clock.position(p, 18700), null);
  close();
});

function returningCamera() {
  const p = source();
  p.video.currentTime = 44.406;
  p.video.buffered = { length: 1, start: () => 28.011, end: () => 52.117 };
  return p;
}

test('切回后台机位时排除上次离场前的帧，下一帧仍能立即校时', () => {
  const p = returningCamera(),
    frames = new PresentedFrames(() => p.video.at);
  const close = frames.watch(p);
  p.video.frame(58347, 18.099, -1641769564);
  assert.equal(frames.position(p, 58348), null);
  p.video.frame(58364, 44.391, -1641743260);
  const expected = { relayId: 8, mediaMs: 46391 };
  assert.deepEqual(frames.position(p, 58365), expected);
  close();
});

test('不要以播放头代替真实画面，普通解码滞后和后续停滞仍可测量', () => {
  const p = returningCamera(),
    frames = new PresentedFrames(() => p.video.at);
  const close = frames.watch(p);
  p.video.frame(58347, 43.63);
  assert.equal(frames.position(p, 58348).mediaMs, 45630);
  p.video.currentTime = 46.21;
  p.video.frame(60150, 44.0);
  assert.equal(frames.position(p, 60151).mediaMs, 46000);
  close();
});

test('定位和更换中继时已发出的旧帧请求不能替新来源作证', () => {
  const p = returningCamera(),
    frames = new PresentedFrames(() => p.video.at);
  const close = frames.watch(p);
  p.video.frame(10, 44.391);
  p.video.seekingHandler();
  p.video.currentTime = 32.102;
  p.video.frame(14, 44.399);
  assert.equal(frames.position(p, 15), null);
  p.video.frame(27, 32.095);
  assert.equal(frames.position(p, 30).mediaMs, 34095);
  p.meta.relayId = 11;
  p.video.frame(33, 32.118);
  assert.equal(frames.position(p, 34), null);
  p.video.frame(43, 32.135);
  assert.deepEqual(frames.position(p, 44), { relayId: 11, mediaMs: 34135 });
  p.serial++;
  p.video.frame(49, 32.149);
  assert.equal(frames.position(p, 50), null);
  p.video.frame(65, 32.167);
  assert.equal(frames.position(p, 66).mediaMs, 34167);
  close();
});

test('尚在缓存内的上一次机位也不能代替刚切入的画面，片首零秒仍有效', () => {
  const p = returningCamera(),
    frames = new PresentedFrames(() => p.video.at);
  const close = frames.watch(p);
  p.video.frame(60, 38.301);
  assert.equal(frames.position(p, 62), null);
  p.video.frame(78, 44.362);
  assert.equal(frames.position(p, 79).mediaMs, 46362);
  close();
  p.video.currentTime = 0.015;
  p.video.buffered = { length: 1, start: () => 0, end: () => 3 };
  const stop = frames.watch(p);
  p.video.frame(82, 0);
  assert.equal(frames.position(p, 83).mediaMs, 2000);
  stop();
});
