import assert from 'node:assert/strict';
import { RelayPool } from '../server/media/relay.mjs';

// Count unique backing stores retained by replayable GOPs. RSS would also
// include the allocator, the test generator and temporary socket packets.
function tag(size, ts, kind, key = false, config = false) {
  const bytes = Buffer.alloc(size);
  bytes[0] = kind;
  bytes.writeUIntBE(size - 15, 1, 3);
  bytes.writeUIntBE(ts, 4, 3);
  bytes[11] = kind === 8 ? 0xaf : key ? 0x17 : 0x27;
  bytes[12] = config ? 0 : 1;
  bytes.writeUInt32BE(size - 4, size - 4);
  return bytes;
}

function measure(frameSize) {
  const header = Buffer.concat([
    Buffer.from('464c5601050000000900000000', 'hex'),
    tag(31, 0, 9, true, true),
    tag(19, 0, 8, false, true),
  ]);
  const pool = new RelayPool();
  const rooms = Array.from({ length: 10 }, (_, i) => {
    const relay = pool.get(i + 1, 10000);
    // Supply identical network reads directly, with no external connection.
    relay.started = true;
    for (const audioOnly of [false, true]) relay.subscribe({ write() {}, end() {} }, { audioOnly });
    relay.ingest(header);
    return relay;
  });
  const frames = [0, 33, 66];
  for (let t = 0; t < 28000; t += 100) {
    const video = frames.map((offset, i) => {
      const key = !offset && t % 2000 === 0;
      const length = key
        ? 6 * frameSize
        : frameSize + Math.trunc(Math.sin(t * 71 + i * 47) * frameSize * 0.32);
      return tag(length, t + offset, 9, key);
    });
    const audio = Array.from({ length: 5 }, (_, i) => tag(358, t + i * 20, 8));
    const chunk = Buffer.concat([
      video[0],
      audio[0],
      audio[1],
      video[1],
      audio[2],
      audio[3],
      video[2],
      audio[4],
    ]);
    for (let i = 0; i < chunk.length; i += 16384) {
      const part = chunk.subarray(i, i + 16384);
      for (const relay of rooms) relay.ingest(part);
    }
  }
  const stores = new Set();
  let tags = 0,
    payload = 0;
  for (const room of rooms) {
    for (const group of room.buffer.groups) {
      for (const { data } of group.tags) {
        stores.add(data.buffer);
        tags++;
        payload += data.length;
      }
    }
  }
  const retained = [...stores].reduce((sum, store) => sum + store.byteLength, 0);
  const mib = bytes => +(bytes / 1048576).toFixed(2);
  console.log(
    JSON.stringify({
      rooms: rooms.length,
      frameSize,
      tags,
      payloadMiB: mib(payload),
      retainedMiB: mib(retained),
    }),
  );
  pool.shutdown();
  assert.equal(tags, 20800);
}

for (const size of [940, 6900, 16500]) measure(size);
