import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import path from 'node:path';
import { local } from '../server/runtime.mjs';

function read(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function running(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// A double click while the first copy starts must not reinstall the
// environment or open an unrelated local service at the preferred port.
export function claim(root = local) {
  mkdirSync(root, { recursive: true });
  const file = path.join(root, 'viewer.lock');
  const portFile = path.join(root, 'viewer.port');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 });
      const owner = () => read(file).pid === process.pid;
      return {
        acquired: true,
        ready(port) {
          if (owner())
            writeFileSync(portFile, JSON.stringify({ pid: process.pid, port }), { mode: 0o600 });
        },
        release() {
          if (!owner()) return;
          rmSync(portFile, { force: true });
          rmSync(file, { force: true });
        },
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const { pid } = read(file);
      let age;
      try {
        age = Date.now() - statSync(file).mtimeMs;
      } catch {
        continue;
      }
      // An interrupted file write or reused PID after reboot must not
      // prevent all later launches. Let another starter finish its write.
      if ((!pid && age < 15000) || (running(pid) && age < uptime() * 1000 + 15000)) {
        const last = read(portFile);
        return { acquired: false, port: pid && last.pid === pid ? last.port : null };
      }
      if (read(file).pid === pid) rmSync(file, { force: true });
    }
  }
  return { acquired: false };
}

export async function existingViewer(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const url = 'http://127.0.0.1:' + port;
  try {
    const response = await fetch(url + '/api/health', {
      signal: AbortSignal.timeout(1200),
      redirect: 'error',
    });
    const status = await response.json();
    if (response.ok && status.ok && status.app === 'bili-multiview-live' && status.port === port)
      return url;
  } catch {
    /* First start may still be downloading packages. */
  }
  return null;
}
