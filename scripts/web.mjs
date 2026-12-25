import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PROJECT_ROOT } from '../server/storage.mjs';
import { local, system } from '../server/runtime.mjs';
import { run } from './process.mjs';

export function findNpm() {
  const bin = path.dirname(process.execPath);
  const candidates = [
    process.env.npm_execpath,
    path.join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(bin, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(bin, 'npm'),
  ];
  for (const entry of candidates) {
    if (!entry || !existsSync(entry)) continue;
    const file = realpathSync(entry);
    if (path.basename(file) === 'npm-cli.js') return file;
  }
  throw Error('找不到 npm，请使用发布页的观赛包，或安装包含 npm 的 Node.js。');
}

async function stamp(file) {
  return readFile(file, 'utf8').catch(() => '');
}

async function sourceHash(key) {
  const files = [
    'index.html',
    'vite.config.js',
    'server/shitubei-s4.mjs',
    'server/season/rooms.js',
    'server/season/catalog.js',
    'server/season/s4.json',
    'server/season/nicknames.json',
  ];
  for (const dir of ['public', 'src']) {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && !entry.name.startsWith('.'))
        files.push(path.join(entry.parentPath, entry.name));
    }
  }
  const hash = createHash('sha256').update(key);
  for (const file of files.sort()) hash.update(file).update(await readFile(file));
  return hash.digest('hex');
}

export async function ensureWeb() {
  // A release archive already includes its frontend and runtime JS dependencies.
  if (existsSync('bundle.json')) {
    if (
      !existsSync('dist/index.html') ||
      !['express', 'ws', 'qrcode'].every(name => existsSync('node_modules/' + name + '/package.json'))
    ) {
      throw Error('观赛包没有完整解压。请解压全部文件后启动。');
    }
    return;
  }
  const vite = path.join('node_modules', 'vite', 'bin', 'vite.js');
  const key = createHash('sha256')
    .update(system)
    .update(await readFile('package-lock.json'))
    .digest('hex');
  const deps = path.join(local, 'deps');
  if (!existsSync(vite) || (await stamp(deps)) !== key) {
    // The lock file and runtime architecture define the install.
    console.log('正在准备网页依赖…');
    await run(
      process.execPath,
      [findNpm(), 'ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
      {
        timeout: 600000,
        cwd: PROJECT_ROOT,
      },
    );
    await writeFile(deps, key);
  }
  const built = path.join(local, 'built');
  const current = await sourceHash(key);
  if (!existsSync('dist/index.html') || (await stamp(built)) !== current) {
    console.log('正在构建观赛界面…');
    await run(process.execPath, [vite, 'build'], { cwd: PROJECT_ROOT });
    await writeFile(built, current);
  }
}
