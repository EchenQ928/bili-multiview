import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

export async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export function run(command, args, { quiet = false, env = process.env, cwd, timeout = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      windowsHide: true,
      timeout,
      stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    let result = '';
    if (quiet) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', data => {
        result = (result + data).slice(-4096);
      });
      child.stderr.resume();
    }
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve(result.trim());
      else reject(new Error('进程退出 ' + (signal ?? code)));
    });
  });
}
