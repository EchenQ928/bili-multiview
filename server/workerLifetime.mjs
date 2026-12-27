// Node's child.killed only means a signal was sent. Reap a wedged decoder
// even when its room already has a replacement on another connection.
export function terminateWorker(child) {
  if (!child || child.exitCode != null || child.signalCode != null) return;
  const force = setTimeout(() => {
    if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
  }, 2000);
  force.unref();
  child.once('close', () => clearTimeout(force));
  if (!child.killed) child.kill('SIGTERM');
}
