import { spawn } from 'node:child_process';
import { localSource, python, workerPath } from './paths.mjs';
import { validRoom, quality } from './relay.mjs';

export function serveCoach(ws, url, pool, port) {
  const id = validRoom(url.searchParams.get('roomId'));
  const qn = quality(url.searchParams.get('qn') || 80);
  const warm = Math.min(24, Math.max(0, Number(url.searchParams.get('warm')) || 10));
  const proc = spawn(
    python,
    ['-E', '-s', '-X', 'utf8', '-u', workerPath('pcm.py'), localSource(port, id, qn, warm, true)],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  let pending = Buffer.alloc(0);
  const stop = () => {
    if (proc.exitCode === null && !proc.killed) proc.kill();
    if (ws.readyState === 1) ws.close(1011, 'Coach channel ended');
  };
  ws.on('close', stop);
  ws.on('error', stop);
  proc.on('close', stop);
  proc.on('error', stop);
  proc.stdout.on('data', data => {
    pending = pending.length ? Buffer.concat([pending, data]) : data;
    while (pending.length >= 20) {
      const size = pending.readUInt32LE(0);
      if (!size || size > 512000 || ws.bufferedAmount > 8 * 1024 * 1024) return stop();
      if (pending.length < size + 20) return;
      const frame = pending.subarray(0, size + 20);
      pending = pending.subarray(size + 20);
      const buffer = pool.find(id, qn)?.buffer;
      if (ws.readyState === 1 && buffer?.originMs) {
        // Send the relay ID and the absolute time of the first stereo sample.
        frame.writeUInt32LE(buffer.id, 0);
        frame.writeDoubleLE(buffer.originMs, 12);
        ws.send(frame);
      }
    }
  });
}
