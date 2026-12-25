import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
let session = '';

// Login belongs to the running process. Never put the platform cookie
// into localStorage, browser API responses or files.
export function getConfig() {
  return { sessdata: session };
}
export function saveConfig({ sessdata }) {
  if (typeof sessdata !== 'string' || sessdata.length > 4096 || /[^!-~]|;/.test(sessdata))
    throw Error('登录状态无效');
  session = sessdata;
}
