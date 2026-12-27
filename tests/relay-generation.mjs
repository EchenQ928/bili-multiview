// Verify the entire FLV header -> PyAV -> worker path using a test signal.
// No network, live rooms or viewer session required.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { VisionWorker } from '../server/director/worker.mjs';
import { FlvParser, GopBuffer } from '../server/media/flv.mjs';
import { python } from '../server/media/paths.mjs';

const media = execFileSync(python, ['-X', 'utf8', 'tests/pattern.py'], {
  maxBuffer: 8 * 1024 * 1024,
  windowsHide: true,
});
const folder = await mkdtemp(path.join(tmpdir(), '观赛 relay '));
try {
  for (const id of [53, 4294967295]) {
    const buffer = new GopBuffer({ id });
    new FlvParser().push(media, tag => buffer.add(tag, Date.now() + tag.dts));
    const url = path.join(folder, id + '.flv');
    await writeFile(url, Buffer.concat(buffer.read(0).parts));
    const seen = [];
    let timer;
    const { promise, resolve, reject } = Promise.withResolvers();
    const worker = new VisionWorker(msg => {
      if (msg.token !== 'local') return;
      if (msg.type === 'telemetry' || (msg.type === 'source_status' && msg.status === 'live')) {
        seen.push([msg.type, msg.relayId]);
        if (seen.length === 3) resolve();
      }
    });
    try {
      assert.ok(worker.available());
      timer = setTimeout(() => reject(Error('未收到识图进程回执')), 25000);
      worker.watch({ cmd: 'watch', roomId: 1, team: 'A', token: 'local', url });
      await promise;
      assert.deepEqual(seen.slice(0, 3), [
        ['source_status', id],
        ['telemetry', id],
        ['telemetry', id],
      ]);
    } finally {
      clearTimeout(timer);
      worker.shutdown();
    }
  }
  console.log('已核对直播流编号与识图时钟');
} finally {
  await rm(folder, { recursive: true, force: true, maxRetries: 5 });
}
