import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { digest } from './process.mjs';

const hosts = new Set([
  'files.pythonhosted.org',
  'github.com',
  'release-assets.githubusercontent.com',
  'nodejs.org',
]);

export async function verified(file, expected) {
  const info = await stat(file).catch(() => null);
  return (
    !!info?.isFile() &&
    (!expected.size || expected.size === info.size) &&
    (await digest(file)) === expected.sha256
  );
}

function trusted(url) {
  return (
    url.protocol === 'https:' && !url.username && !url.password && !url.port && hosts.has(url.hostname)
  );
}

async function request(url, signal, fetcher, remaining = 4) {
  if (!trusted(url)) throw Error('下载地址无效');
  const response = await fetcher(url.href, { signal, redirect: 'manual' });
  const next = response.headers.get('location');
  if (remaining && next && [301, 302, 303, 307, 308].includes(response.status)) {
    await response.body?.cancel();
    return request(new URL(next, url), signal, fetcher, remaining - 1);
  }
  return response;
}

async function download(spec, dest, fetcher, onProgress) {
  const timeout = AbortSignal.timeout(600000);
  const response = await request(new URL(spec.url), timeout, fetcher);
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error('下载服务暂不可用');
  }
  // Open first so an early stream failure cannot race cleanup and
  // recreate a .part file after the catch handler has removed it.
  const file = await open(dest, 'wx', 0o600);
  let received = 0;
  try {
    await pipeline(
      response.body,
      async function* limited(source) {
        for await (const chunk of source) {
          received += chunk.length;
          onProgress?.(spec, received);
          if (received > (spec.size || 128 * 1024 * 1024)) throw Error('文件大小不符');
          yield chunk;
        }
      },
      file.createWriteStream(),
      { signal: timeout },
    );
  } finally {
    await file.close();
  }
  if (!(await verified(dest, spec))) throw Error('下载文件校验失败');
}

// Partial downloads cannot replace a valid cached file. Check both the
// content hash and the exact byte length before opening a native archive.
export async function fetchVerified(spec, dir, { fetcher = fetch, attempts = 3, onProgress } = {}) {
  const url = new URL(spec.url);
  const name = decodeURIComponent(path.posix.basename(url.pathname));
  if (!trusted(url) || !/^[a-zA-Z0-9][\w.+-]*$/.test(name) || !/^[a-f0-9]{64}$/.test(spec.sha256))
    throw Error('运行环境清单无效');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  if (await verified(file, spec)) return file;
  let cause;
  for (let i = 0; i < attempts; i++) {
    const tmp = file + '.' + randomUUID() + '.part';
    try {
      await download(spec, tmp, fetcher, onProgress);
      await rename(tmp, file);
      return file;
    } catch (error) {
      cause = error;
      await rm(tmp, { force: true });
      if (i + 1 < attempts) await wait(700 * (i + 1));
    }
  }
  throw Error('无法下载或校验 ' + name + '，请检查 ' + url.hostname + ' 的连接后重新启动。', { cause });
}
