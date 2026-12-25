import { execFileSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { python } from '../server/media/paths.mjs';
import { FlvParser } from '../server/media/flv.mjs';
import { RelayPool } from '../server/media/relay.mjs';

function pattern() {
  const data = execFileSync(python, ['-X', 'utf8', 'tests/pattern.py'], {
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  const all = [];
  new FlvParser().push(data, tag => all.push(tag));
  const first = all.find(t => t.key).dts;
  const cycle = all.filter(t => !t.config && t.dts >= first && t.dts < first + 6000);
  return {
    preamble: Buffer.concat([data.subarray(0, 13), ...all.filter(t => t.config).map(t => t.data)]),
    first,
    cycle,
  };
}

async function* stream(fixture, signal, started) {
  const { preamble, cycle, first } = fixture;
  yield preamble;
  for (let loop = 0; !signal.aborted; loop++) {
    const batch = [];
    let start;
    for (const tag of cycle) {
      const dts = loop * 6000 + tag.dts - first;
      start ??= dts;
      const data = Buffer.from(tag.data);
      data.writeUIntBE(dts & 0xffffff, 4, 3);
      data[7] = dts >>> 24;
      batch.push(data);
      if (dts - start < 70 && tag !== cycle.at(-1)) continue;
      const delay = started + dts - performance.now();
      if (delay > 0) await wait(delay, undefined, { signal });
      signal.throwIfAborted();
      yield Buffer.concat(batch);
      start = null;
      batch.length = 0;
    }
  }
}

export function syntheticPool(fixture = pattern()) {
  const counts = new Map();
  const pool = new RelayPool({
    resolve: async (roomId, qn) => ({
      roomId,
      liveStatus: 1,
      currentQn: qn,
      flvUrls: ['https://example.bilivideo.com/' + roomId + '.flv'],
      hlsUrls: [],
    }),
    fetch: async (url, { signal }) => {
      counts.set(url, (counts.get(url) || 0) + 1);
      return { ok: true, body: stream(fixture, signal, performance.now()) };
    },
  });
  return { pool, counts };
}
