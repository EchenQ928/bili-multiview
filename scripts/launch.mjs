import { spawn } from 'node:child_process';
import path from 'node:path';
import { PROJECT_ROOT } from '../server/storage.mjs';
import { claim, existingViewer } from './instance.mjs';
import { ensureWeb } from './web.mjs';
import { ensurePython } from './runtime.mjs';
import { cacheAssets } from './assets.mjs';

const setupOnly = process.argv.includes('--setup-only');
process.chdir(PROJECT_ROOT);
process.env.PATH = path.dirname(process.execPath) + path.delimiter + (process.env.PATH || '');

function show(url) {
  console.log('观赛台已启动  ' + url);
  if (process.env.BILI_NO_OPEN === '1' || setupOnly) return;
  const command =
    process.platform === 'win32'
      ? [
          path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'),
          'url.dll,FileProtocolHandler',
        ]
      : process.platform === 'darwin'
        ? ['/usr/bin/open']
        : ['xdg-open'];
  const child = spawn(command[0], [...command.slice(1), url], {
    windowsHide: true,
    stdio: 'ignore',
    detached: true,
  });
  child.once('error', () => console.log('请在浏览器中打开上面的地址。'));
  child.unref();
}

async function prepare() {
  const sizes = new Map();
  let last = Date.now();
  const progress = (spec, bytes) => {
    sizes.set(spec, bytes);
    if (Date.now() - last < 12000) return;
    last = Date.now();
    const total = [...sizes.values()].reduce((n, size) => n + size, 0);
    console.log('已下载 ' + Math.floor(total / 1048576) + ' MB，请保持窗口打开…');
  };
  const abort = new AbortController();
  const icons = cacheAssets({ stop: abort.signal }).catch(() => null);
  const [python, web] = await Promise.allSettled([ensurePython({ progress }), ensureWeb()]);
  if (python.status === 'rejected' || web.status === 'rejected') abort.abort();
  if (python.status === 'rejected') throw python.reason;
  if (web.status === 'rejected') throw web.reason;
  process.env.BILI_PYTHON = python.value;
  if (setupOnly) {
    const count = await icons;
    if (count) console.log('可选图标 ' + count.ready + '/' + count.total);
  }
}

async function main() {
  const lock = claim();
  if (!lock.acquired) {
    const url = await existingViewer(lock.port);
    if (url) show(url);
    else console.log('观赛台已在另一个窗口启动中，请稍候。');
    return;
  }
  process.once('exit', lock.release);
  await prepare();
  if (setupOnly) {
    console.log('准备就绪。');
    return;
  }

  const { createViewer } = await import('../server/app.mjs');
  const viewer = createViewer();
  const stop = async () => {
    const deadline = setTimeout(() => process.exit(1), 4500).unref();
    await viewer.close();
    clearTimeout(deadline);
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let url;
  try {
    url = await viewer.listen(Number(process.env.PORT || 3457));
  } catch (error) {
    if (error.code !== 'EADDRINUSE' || process.env.PORT) {
      await viewer.close();
      throw error;
    }
    url = await viewer.listen(0);
  }
  lock.ready(+new URL(url).port);
  show(url);
  console.log('观赛时请保留此窗口。按 Ctrl+C 可以退出。');
}

try {
  await main();
} catch (error) {
  const hint = ['EACCES', 'EPERM', 'EROFS'].includes(error.code)
    ? '请解压到可写目录后重试。'
    : error.code === 'EADDRINUSE'
      ? '指定的观赛端口已被占用。'
      : error.code === 'ENOSPC'
        ? '请腾出硬盘空间后重试。'
        : error.message;
  console.error('启动未完成。' + hint);
  process.exitCode = 1;
}
