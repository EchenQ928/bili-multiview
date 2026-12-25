import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { directory, installedPython, local, portablePath, target } from '../server/runtime.mjs';
import { fetchVerified } from './download.mjs';
import { run } from './process.mjs';

const check = [
  'import sys, av, numpy, cv2',
  'from importlib.metadata import version',
  'assert sys.version_info[:2]==(3,13)',
  'assert version("av")=="19.1.0" and version("numpy")=="2.5.5"',
  'assert version("opencv-python-headless")=="5.1.0.95"',
  'assert av.Codec("h264","r") and av.Codec("aac","r")',
  'print("ready")',
].join('\n');

async function usablePython(executable) {
  if (!existsSync(executable)) return false;
  try {
    const result = await run(executable, ['-I', '-X', 'utf8', '-c', check], {
      quiet: true,
      timeout: 30000,
    });
    return result === 'ready';
  } catch {
    return false;
  }
}

export async function ensurePython({ progress } = {}) {
  const current = installedPython();
  if (await usablePython(current)) return current;
  if (process.env.BILI_PYTHON)
    throw Error('指定的 Python 环境无法加载识图依赖，请按 README 安装 requirements.txt。');
  if (!target) throw Error('当前系统没有预编译环境，请按 README 手动安装 Python 依赖。');

  const dir = directory();
  const cache = path.join(local, 'downloads');
  console.log('首次启动，正在下载并校验本机识图环境…');
  const files = [target.python, ...target.wheels];
  await mkdir(cache, { recursive: true });
  const downloads = await Promise.allSettled(
    files.map(async spec => {
      const file = await fetchVerified(spec, cache, { onProgress: progress });
      const component = spec === target.python ? 'Python' : path.basename(file).split('-')[0];
      console.log('已校验 ' + component + ' · ' + Math.ceil(spec.size / 1048576) + ' MB');
      return file;
    }),
  );
  const failed = downloads.find(job => job.status === 'rejected');
  if (failed) throw failed.reason;
  const [archive, ...wheels] = downloads.map(job => job.value);
  const stage = await mkdtemp(path.join(local, 'install-'));
  const runtime = path.join(stage, 'python');
  const exe = portablePath(runtime);
  try {
    const tar =
      process.platform === 'win32'
        ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
        : 'tar';
    await run(tar, ['-xzf', archive, '-C', stage]);
    await run(exe, [
      '-I',
      '-X',
      'utf8',
      '-m',
      'pip',
      '--isolated',
      '--disable-pip-version-check',
      'install',
      '--quiet',
      '--no-index',
      '--no-compile',
      '--no-deps',
      '--no-cache-dir',
      ...wheels,
    ]);
    if (!(await usablePython(exe))) throw Error('识图环境检查未通过');
    if (existsSync(dir)) {
      if (await usablePython(portablePath(dir))) return portablePath(dir);
      await rename(dir, path.join(local, 'previous-' + Date.now()));
    }
    await rename(runtime, dir);
    const installed = portablePath(dir);
    if (!(await usablePython(installed))) throw Error('运行环境无法启动');
    await Promise.all([archive, ...wheels].map(f => rm(f, { force: true })));
    return installed;
  } catch (error) {
    throw Error('识图环境安装失败，请将项目解压到较短的可写路径，再次启动。 ' + error.message, {
      cause: error,
    });
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}
