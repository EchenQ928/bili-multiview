import { spawn } from 'node:child_process';

// A one-second foreground playback heartbeat owns a short renewable lease.
// Missing heartbeats, a closed socket or a hidden tab must not turn the
// entire lifetime of the local server into screen-on time.
export class DirectorDisplay {
  constructor({ platform = process.platform, start = spawn, ttlMs = 12000, now = Date.now } = {}) {
    this.supported = platform === 'darwin';
    this.start = start;
    this.now = now;
    this.ttlMs = ttlMs;
    this.views = new Map();
    this.retryAt = 0;
  }
  observe(owner, visible) {
    if (!this.supported || this.closed) return;
    if (!visible) return this.release(owner);
    const timer = this.views.get(owner);
    if (timer) timer.refresh();
    else this.views.set(owner, setTimeout(() => this.release(owner), this.ttlMs).unref());
    const now = this.now();
    if (now < this.retryAt || (this.child && now - this.started < 150000)) return;
    // The finite system assertion is renewed only by a playing foreground
    // desk. -w also releases it if the server dies without normal cleanup.
    const old = this.child;
    this.retryAt = now + 10000;
    try {
      const child = this.start('/usr/bin/caffeinate', ['-diu', '-t', '180', '-w', String(process.pid)], {
        stdio: 'ignore',
      });
      const clear = () => {
        if (this.child === child) this.child = null;
      };
      child.once('error', clear);
      child.once('exit', clear);
      child.unref();
      this.child = child;
      this.started = now;
      if (old) old.kill();
    } catch {
      /* Failure to acquire a display assertion never affects playback. */
    }
  }
  release(owner) {
    clearTimeout(this.views.get(owner));
    this.views.delete(owner);
    if (!this.views.size && this.child) {
      const child = this.child;
      this.child = null;
      this.retryAt = 0;
      child.kill();
    }
  }
  close() {
    this.closed = true;
    for (const owner of this.views.keys()) this.release(owner);
  }
}

export function visibleProgram(desk, msg) {
  return Boolean(
    desk.enabled &&
    msg.hidden === false &&
    Number.isInteger(msg.ready) &&
    msg.ready > 0 &&
    desk.squad.has(msg.main) &&
    !desk.squad.get(msg.main).isCoach,
  );
}
