import test from 'node:test';
import assert from 'node:assert/strict';
import { FlvParser } from '../server/media/flv.mjs';

const header = Buffer.from('464c5601050000000900000000', 'hex');

function packet(n, size) {
  const tag = Buffer.alloc(size, n & 255);
  tag[0] = 9;
  tag.writeUIntBE(size - 15, 1, 3);
  tag.writeUIntBE(n * 16, 4, 3);
  tag.fill(0, 7, 11);
  tag[11] = n % 60 === 0 ? 0x17 : 0x27;
  tag[12] = 1;
  tag.writeUInt32BE(size - 4, size - 4);
  return tag;
}

function start() {
  const parser = new FlvParser();
  parser.push(header, () => assert.fail('header emitted a packet'));
  return parser;
}

test('缓存中的小包不会留住临时转发数据和其他直播间的底层内存', () => {
  const room = start(),
    other = start();
  const kept = [],
    foreign = new Set();
  for (let i = 0; i < 640; i++) {
    const input = packet(i, 416);
    room.push(input, tag => {
      kept.push(tag.data);
      // The relay builds a transient packet for the socket after each read.
      const outgoing = Buffer.concat([tag.data, tag.data]);
      outgoing.fill(0);
    });
    other.push(input, tag => foreign.add(tag.data.buffer));
    input.fill(0);
  }
  assert.equal(kept.length, 640);
  const stores = new Set(kept.map(t => t.buffer));
  const retained = [...stores].reduce((n, b) => n + b.byteLength, 0);
  const payload = kept.reduce((n, b) => n + b.length, 0);
  assert.ok(retained <= payload + 128 * 1024, 'transient socket buffers were retained');
  for (const store of stores) assert.equal(foreign.has(store), false);
  for (let i = 0; i < kept.length; i++) assert.deepEqual(kept[i], packet(i, 416));
});

test('缓冲块交界和大包分片不会改写先前已交给播放器的内容', () => {
  const parser = start();
  const sizes = [...Array(16).fill(8191), 17, 8192, 65536, 257, 384 * 1024, 1023];
  const data = Buffer.concat(sizes.map((size, i) => packet(i, size)));
  const kept = [];
  for (let offset = 0; offset < data.length; offset += 521) {
    const part = data.subarray(offset, offset + 521);
    parser.push(part, tag => kept.push(tag.data));
    part.fill(0);
  }
  assert.equal(kept.length, sizes.length);
  for (let i = 0; i < sizes.length; i++) assert.deepEqual(kept[i], packet(i, sizes[i]));
});
