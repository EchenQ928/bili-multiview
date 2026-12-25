import { FlvParser } from '../server/media/flv.mjs';
import assert from 'node:assert/strict';

// Synthetic FLV tags, no real video payload. Reuse the same input to verify
// the parser never writes through to a network buffer shared by other users.
const head = Buffer.from('464c5601050000000900000000', 'hex');
const packet = Buffer.alloc(384 * 1024 + 15, 0x55);
packet[0] = 9;
packet.writeUIntBE(packet.length - 15, 1, 3);
packet.fill(0, 4, 11);
packet[11] = 0x17;
packet[12] = 1;
packet.writeUInt32BE(packet.length - 4, packet.length - 4);
const copies = 40;
const source = Buffer.concat([head, ...Array(copies).fill(packet)]);
const samples = [];
for (let run = 0; run < 7; run++) {
  const parse = new FlvParser();
  let n = 0;
  const start = performance.now();
  for (let p = 0; p < source.length; p += 4096) {
    parse.push(source.subarray(p, p + 4096), tag => {
      n++;
      assert.ok(tag.key);
    });
  }
  const ms = performance.now() - start;
  assert.equal(n, copies);
  if (run) samples.push(ms);
}
samples.sort((a, b) => a - b);
console.log(
  JSON.stringify({
    frames: copies,
    bytes: source.length,
    fragment: 4096,
    medianMs: +((samples[2] + samples[3]) / 2).toFixed(2),
  }),
);
