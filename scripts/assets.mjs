import { randomUUID } from 'node:crypto';
import { mkdir, stat, readFile, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { PROJECT_ROOT } from '../server/storage.mjs';
import { season } from '../server/season/catalog.js';
import agents from '../server/agent_icons/manifest.json' with { type: 'json' };

const slots = { Q: 'ability1', E: 'ability2', C: 'grenade', X: 'ultimate' };
const imageLimit = 2 * 1024 * 1024;
export function assetList() {
  const list = Object.entries(season.badges).map(([id, b]) => ['s4/' + id + '.webp', b.url]);
  for (const { uuid, file, abilities } of agents) {
    const base = 'https://media.valorant-api.com/agents/' + uuid + '/';
    list.push(['agents/' + file, base + 'displayicon.png']);
    for (const [slot, name] of Object.entries(abilities)) {
      list.push(['agents/abilities/' + name, base + 'abilities/' + slots[slot] + '/displayicon.png']);
    }
  }
  return list.sort(([a], [b]) => Number(a.includes('/abilities/')) - Number(b.includes('/abilities/')));
}

function validImage(file, data) {
  if (data.length <= 32 || data.length > imageLimit) return false;
  if (!file.endsWith('.png'))
    return (
      data.toString('ascii', 0, 4) === 'RIFF' &&
      data.toString('ascii', 8, 12) === 'WEBP' &&
      data.readUInt32LE(4) === data.length - 8
    );
  return (
    data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
    data.toString('ascii', 12, 16) === 'IHDR' &&
    [data.readUInt32BE(16), data.readUInt32BE(20)].every(x => x > 0 && x <= 2048) &&
    data.subarray(-12).toString('hex') === '0000000049454e44ae426082'
  );
}
async function cached(file) {
  try {
    const info = await stat(file);
    return (
      info.isFile() &&
      info.size > 32 &&
      info.size <= imageLimit &&
      validImage(file, await readFile(file))
    );
  } catch {
    return false;
  }
}

async function download(file, url, signal, fetcher) {
  if (
    ![
      'https://media.valorant-api.com',
      'https://i0.hdslb.com',
      'https://i1.hdslb.com',
      'https://i2.hdslb.com',
    ].includes(new URL(url).origin)
  )
    throw Error('不支持的图标域名');
  const response = await fetcher(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(24000)]),
    redirect: 'error',
  });
  const size = Number(response.headers.get('content-length'));
  if (!response.ok || size > imageLimit) {
    await response.body?.cancel();
    throw Error('图标暂不可用');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > imageLimit) throw Error('图标过大');
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks);
  if (!validImage(file, data)) throw Error('图标格式错误');
  await mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, data, { flag: 'wx' });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

// Icons improve recognition but are never a prerequisite for opening the viewer.
// A missing CDN only costs one shared deadline. Keep successful files between starts.
export async function cacheAssets({
  root = path.join(PROJECT_ROOT, '.runtime', 'assets'),
  timeout = 120000,
  fetcher = fetch,
  assets = assetList(),
  stop,
} = {}) {
  const total = assets.length;
  const deadline = AbortSignal.timeout(timeout);
  const signal = stop ? AbortSignal.any([deadline, stop]) : deadline;
  let ready = 0;
  const retry = [];
  // Avoid starving larger portraits during the first runtime download.
  // A second pass repairs transient failures once the connection is free.
  async function pass(inputs, concurrency, first) {
    const pending = [...inputs].reverse();
    async function lane() {
      while (pending.length) {
        const [name, url] = pending.pop();
        const file = path.join(root, name);
        if (first && (await cached(file))) {
          ready++;
          continue;
        }
        if (signal.aborted) continue;
        try {
          await download(file, url, signal, fetcher);
          ready++;
        } catch {
          if (first) retry.push([name, url]);
        }
      }
    }
    await Promise.all(Array.from({ length: concurrency }, lane));
  }
  await pass(assets, 3, true);
  if (!signal.aborted && retry.length && ready) await pass(retry, 2, false);
  return { ready, total };
}
