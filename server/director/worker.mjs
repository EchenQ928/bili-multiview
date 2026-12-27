import path from 'node:path';
import fs from 'node:fs';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { PROJECT_ROOT } from '../storage.mjs';
import { python } from '../media/paths.mjs';
import { terminateWorker } from '../workerLifetime.mjs';

const script = path.join(PROJECT_ROOT, 'server/live_worker.py');

export class VisionWorker {
  constructor(receive) {
    this.receive = receive;
    this.desired = new Map();
  }

  available() {
    return fs.existsSync(python) && fs.existsSync(script);
  }

  watch(job) {
    this.desired.set(job.roomId, job);
    if (!this.proc) this.start();
    else this.write(job);
  }

  cadence(id, token, ms) {
    const job = this.desired.get(id);
    if (
      !job ||
      job.token !== token ||
      job.isCoach ||
      ![300, 480].includes(ms) ||
      (job.intervalMs || 300) === ms
    )
      return;
    job.intervalMs = ms;
    this.write({ cmd: 'cadence', roomId: id, token, intervalMs: ms });
  }

  unwatch(id) {
    this.desired.delete(id);
    this.write({ cmd: 'unwatch', roomId: id });
    if (!this.desired.size) this.shutdown();
  }

  write(job) {
    if (this.proc?.stdin.writable) this.proc.stdin.write(JSON.stringify(job) + '\n');
  }

  start() {
    if (this.proc || !this.desired.size || !this.available()) return;
    clearTimeout(this.retry);
    const child = (this.proc = spawn(python, ['-E', '-s', '-X', 'utf8', '-u', script], {
      cwd: PROJECT_ROOT,
      windowsHide: true,
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONUTF8: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    }));
    readline.createInterface({ input: child.stdout }).on('line', raw => {
      if (this.proc !== child) return;
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        return;
      }
      this.receive(data);
    });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.on('error', error => console.warn('识别进程启动失败', error.code));
    child.on('close', () => {
      if (this.proc !== child) return;
      this.proc = null;
      for (const job of this.desired.values())
        this.receive({
          type: 'source_status',
          roomId: job.roomId,
          token: job.token,
          status: 'reconnecting',
        });
      this.retry = setTimeout(() => this.start(), 2200);
      this.retry.unref();
    });
    for (const job of this.desired.values()) this.write(job);
  }

  shutdown() {
    clearTimeout(this.retry);
    this.desired.clear();
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      proc.stdin.end();
      terminateWorker(proc);
    }
  }
}
