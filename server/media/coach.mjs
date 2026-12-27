import { spawn } from 'node:child_process';
import { python, workerPath } from './paths.mjs';
import { validRoom, quality } from './relay.mjs';
import { terminateWorker } from '../workerLifetime.mjs';

const decoder = () =>
  spawn(python, ['-E', '-s', '-X', 'utf8', '-u', workerPath('pcm.py'), 'pipe:0'], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });

// The decoder and its output timestamps belong to one exact FLV timeline.
// A room can already have a replacement relay by the time stdout drains.
export function serveCoach(ws, url, pool, { launch = decoder } = {}) {
  const id = validRoom(url.searchParams.get('roomId'));
  const qn = quality(url.searchParams.get('qn') || 80);
  const warmSec = Math.min(24, Math.max(0, Number(url.searchParams.get('warm')) || 10));
  const relay = pool.get(id, qn);
  let proc,
    source,
    unsubscribe,
    stopped = false;
  let lastInput,
    waitingSince,
    decoded = false;
  let firstDts,
    latestDts,
    freshReads = 0;
  let pending = Buffer.alloc(0);

  const stop = () => {
    if (stopped) return;
    stopped = true;
    unsubscribe?.();
    terminateWorker(proc);
    if (ws.readyState === 1) ws.close(1011, 'Coach channel ended');
  };

  function forward(data) {
    if (stopped || relay.buffer !== source || relay.abort.signal.aborted || ws.readyState !== 1)
      return stop();
    pending = pending.length ? Buffer.concat([pending, data]) : data;
    while (pending.length >= 20) {
      const size = pending.readUInt32LE(0);
      if (!size || size % 4 || size > 512000 || ws.bufferedAmount > 8 * 1024 * 1024) return stop();
      if (pending.length < size + 20) return;
      const frame = pending.subarray(0, size + 20);
      pending = pending.subarray(size + 20);
      if (!Number.isFinite(source.originMs) || !Number.isFinite(frame.readDoubleLE(4))) return stop();
      decoded = true;
      waitingSince = null;
      frame.writeUInt32LE(source.id, 0);
      frame.writeDoubleLE(source.originMs, 12);
      try {
        ws.send(frame);
      } catch {
        return stop();
      }
    }
  }

  ws.on('close', stop);
  ws.on('error', stop);
  unsubscribe = relay.subscribe(
    {
      start() {
        source = relay.buffer;
        proc = launch();
        proc.stdin.on('error', stop);
        proc.stdout.on('error', stop);
        proc.stdout.on('data', forward);
        proc.on('close', stop);
        proc.on('error', stop);
      },
      write(bytes) {
        // Never pause the upstream video because an individual decoder is
        // slow. Allow the initial audio prebuffer, then bound outstanding IO.
        if (stopped || !proc.stdin.writable || proc.stdin.writableLength > 4 * 1024 * 1024) return false;
        // Only count consecutive input with no decoded blocks. A sleeping
        // machine or a break upstream must not consume this timeout. Even a
        // digitally silent microphone produces valid PCM and resets it.
        const now = Date.now();
        if (waitingSince == null || now < lastInput || now - lastInput > 1800) {
          waitingSince = now;
          firstDts = latestDts = source.audioDts;
          freshReads = 0;
        } else if (source.audioDts > latestDts) {
          latestDts = source.audioDts;
          freshReads++;
        }
        lastInput = now;
        // The relay can prove a local decoder stall sooner than the remote
        // player. Require sustained, advancing AAC input in both clocks so
        // neither a segmented source nor a burst after sleep triggers a restart.
        const waiting = now - waitingSince;
        if (decoded && waiting >= 1450 && freshReads >= 6 && latestDts - firstDts >= 1100) return false;
        if (waiting >= (decoded ? 5200 : 8500)) return false;
        proc.stdin.write(bytes);
      },
      end: stop,
    },
    { warmSec, audioOnly: true },
  );
  if (stopped) unsubscribe();
  return stop;
}
