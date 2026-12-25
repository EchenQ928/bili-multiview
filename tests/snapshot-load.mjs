import assert from 'node:assert/strict';
import { DirectorHub } from '../server/director.mjs';
import { frame } from './synthetic.mjs';

const roster = Array.from({ length: 10 }, (_, i) => ({
  roomId: i + 1,
  team: i < 5 ? 'A' : 'B',
  role: '选手',
  uname: 'Player ' + (i + 1),
}));
const worker = { available: () => true, watch() {}, unwatch() {}, shutdown() {} };
const hub = new DirectorHub(0, { find: () => null }, { worker, autoTick: false });
hub.setSquad(roster, { enabled: true });
const now = 98500;
const entries = [...hub.squad.values()];
for (const [i, entry] of entries.entries()) {
  entry.sourceStatus = 'live';
  entry.syncSource = 'clock';
  entry.relayId = i + 1;
  entry.frames = Array.from({ length: 100 }, (_, n) => {
    const row = frame(i, now - 30000 + n * 300);
    Object.defineProperty(row, 'floorMask', { enumerable: false });
    return row;
  });
}
hub.match.phase = 'live';
const analysis = hub.cameras(now, hub.viewerTime(now));
const runs = [];
let bytes;
for (let n = 0; n < 1100; n++) {
  const start = performance.now();
  const data = hub.getStateSnapshot(now, analysis);
  bytes = Buffer.byteLength(JSON.stringify(data));
  if (n >= 100) runs.push(performance.now() - start);
  assert.equal(data.squad.length, 10);
}
hub.shutdown();
runs.sort((a, b) => a - b);
console.log(JSON.stringify({ bytes, medianMs: +runs[499].toFixed(4), p95Ms: +runs[949].toFixed(4) }));
