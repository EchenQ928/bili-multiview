import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from './storage.mjs';
import platforms from '../scripts/runtime-lock.json' with { type: 'json' };

export const local = path.join(PROJECT_ROOT, '.runtime');
export const system = process.platform + '-' + process.arch;
export const target = platforms[system];
export function portablePath(base, platform = process.platform) {
  return platform === 'win32' ? path.join(base, 'python.exe') : path.join(base, 'bin', 'python3');
}
export function directory() {
  const revision = createHash('sha256')
    .update(JSON.stringify(target || {}))
    .digest('hex')
    .slice(0, 12);
  return path.join(local, 'py-' + revision);
}

export function installedPython() {
  if (process.env.BILI_PYTHON) return path.resolve(process.env.BILI_PYTHON);
  const portable = portablePath(directory());
  if (existsSync(portable)) return portable;
  return pythonPath(PROJECT_ROOT);
}

export function pythonPath(root, platform = process.platform) {
  return platform === 'win32'
    ? path.join(root, '.venv', 'Scripts', 'python.exe')
    : path.join(root, '.venv', 'bin', 'python');
}
