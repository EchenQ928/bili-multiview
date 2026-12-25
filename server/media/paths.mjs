import path from 'node:path';
import { PROJECT_ROOT } from '../storage.mjs';
import { installedPython } from '../runtime.mjs';
export const python = installedPython();
export const workerPath = name => path.join(PROJECT_ROOT, 'server', 'media', name);
export const localSource = (port, id, qn, warm = 0, audio = false) =>
  `http://127.0.0.1:${port}/api/relay/${id}?qn=${qn}&warm=${warm}&audio=${audio ? 1 : 0}`;
