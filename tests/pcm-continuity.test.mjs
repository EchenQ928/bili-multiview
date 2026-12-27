import test from 'node:test';
import assert from 'node:assert/strict';
import { CoachTrack } from '../src/audio/CoachBus.js';
import { PcmFeed, RATE } from '../src/audio/PcmFeed.js';

function pcm(pts, ms = 100, relay = 1, origin = 10000) {
  const bytes = new ArrayBuffer(20 + (ms * RATE * 4) / 1000);
  const head = new DataView(bytes);
  head.setUint32(0, relay, true);
  head.setFloat64(4, pts, true);
  head.setFloat64(12, origin, true);
  return bytes;
}

function session(t) {
  const saved = { location: globalThis.location, WebSocket: globalThis.WebSocket };
  t.after(() => Object.assign(globalThis, saved));
  globalThis.location = { href: 'https://localhost/' };
  globalThis.WebSocket = class {
    close() {}
  };
  const feed = new PcmFeed(2, 8000, 80);
  const track = new CoachTrack(
    {
      createGain: () => ({
        gain: { cancelScheduledValues() {}, setValueAtTime() {} },
        connect() {},
        disconnect() {},
      }),
    },
    2,
    8000,
  );
  feed.join(track, 10000);
  track.feed = feed;
  t.after(() => track.close());
  return { feed, track };
}

test('教练 PCM 重送和倒退 438 毫秒都不算新进度，重叠块保留首次出现的立体声样本', t => {
  const { feed, track } = session(t);
  for (let i = 0; i < 8; i++) feed.accept(pcm(100 * i));
  feed.received = track.lastReceived = 77;
  for (const time of [700, 362, 462, 562, 662]) feed.accept(pcm(time));
  assert.equal(feed.received, 77);
  assert.equal(track.lastReceived, 77);
  assert.equal(track.queue.length, 8);
  const partial = pcm(762);
  const data = new Int16Array(partial, 20);
  data.set([54, -74], 38 * 96);
  feed.accept(partial);
  const last = track.queue.at(-1);
  assert.equal(last, feed.history.at(-1));
  assert.equal(last.pts, 800);
  assert.equal(last.duration, 0.062);
  assert.deepEqual(last.samples.subarray(0, 2), new Int16Array([54, -74]));
  assert.equal(feed.bytes, 862 * 192);
  assert.equal(track.queue.length, 9);
  feed.accept(pcm(861.5));
  assert.equal(track.queue.at(-1).duration, 0.1);
  feed.accept(pcm(0, 100, 2));
  assert.equal(track.queue.length, 1);
  assert.equal(feed.bytes, 19200);
});

test('不能用跨越空白的 PCM 来预热。覆盖范围包含最后一个块的末尾', t => {
  const { feed, track } = session(t);
  for (const pts of [0, 100, 200, 500, 600, 700, 800]) feed.accept(pcm(pts));
  assert.equal(feed.covers(10100, feed.received), false);
  assert.equal(feed.covers(10525, feed.received), true);
  assert.equal(feed.covers(10525, feed.received + 1600), false);
  assert.equal(track.queue.length, 7);
  const frames = [];
  feed.accept(pcm(900, 700));
  feed.accept(pcm(1600, 700));
  const other = { accept: f => frames.push(f) };
  feed.join(other, 11500);
  assert.equal(frames[0].pts, 900);
  feed.leave(other);
});

test('大块 PCM 在阻塞的音轨上也按字节回收，换源后清空旧内存计数', t => {
  const { feed, track } = session(t);
  for (let i = 0; i < 48; i++) feed.accept(pcm(2500 * i, 2500));
  const bytes = track.queue.reduce((sum, row) => sum + row.samples.byteLength, 0);
  assert.ok(bytes <= 6000000 && bytes >= 23 * 192000, String(bytes));
  assert.equal(track.queuedBytes, bytes);
  feed.accept(pcm(0, 100, 2));
  assert.equal(track.queuedBytes, 19200);
  track.close();
  assert.equal(track.queuedBytes, 0);
});
