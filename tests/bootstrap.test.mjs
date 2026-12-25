import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile, rm, utimes } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fetchVerified, verified } from '../scripts/download.mjs';
import { claim, existingViewer } from '../scripts/instance.mjs';
import { portablePath, pythonPath } from '../server/runtime.mjs';
import { createViewer } from '../server/app.mjs';
import { assetList, cacheAssets } from '../scripts/assets.mjs';
import matrix from '../scripts/runtime-lock.json' with { type: 'json' };

async function temporary(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), '全新 安装 '));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  return root;
}
const content = Buffer.from('valid test contents');
const spec = {
  url: 'https://files.pythonhosted.org/packages/testfile.whl',
  size: content.length,
  sha256: createHash('sha256').update(content).digest('hex'),
};

test('双击启动时复用本目录的观赛实例，关闭后可以重新启动', async t => {
  const root = await temporary(t);
  const server = createViewer();
  const url = await server.listen(0);
  t.after(() => server.close());
  const first = claim(root);
  assert.equal(first.acquired, true);
  assert.equal(claim(root).acquired, false);
  first.ready(Number(new URL(url).port));
  const second = claim(root);
  assert.equal(second.acquired, false);
  assert.equal(await existingViewer(second.port), url);
  first.release();
  assert.deepEqual(await readdir(root), []);
  const last = claim(root);
  assert.equal(last.acquired, true);
  last.release();
  assert.equal(await existingViewer('http://example.org'), null);
});

test('重新启动时可以替换被中断的旧锁，刚写入的锁有保护期', async t => {
  const root = await temporary(t);
  const lock = path.join(root, 'viewer.lock');
  await writeFile(lock, '');
  assert.equal(claim(root).acquired, false);
  const then = new Date(Date.now() - 20000);
  await utimes(lock, then, then);
  const recovered = claim(root);
  assert.equal(recovered.acquired, true);
  recovered.release();
  await writeFile(lock, JSON.stringify({ pid: -1 }));
  const dead = claim(root);
  assert.ok(dead.acquired);
  dead.release();
});

test('验证运行环境清单、Windows 路径和启动脚本中的实际下载校验值', async () => {
  const shell = await readFile('start.sh', 'utf8');
  const cmd = await readFile('Start.cmd', 'utf8');
  const deps = await readFile('requirements.txt', 'utf8');
  const checked = await readFile('scripts/runtime.mjs', 'utf8');
  assert.ok([...cmd].every(c => c.charCodeAt(0) < 128));
  for (const family of ['win32', 'darwin', 'linux']) {
    for (const arch of ['x64', 'arm64']) {
      const record = matrix[family + '-' + arch];
      assert.ok(record);
      const launcher = family === 'win32' ? cmd : shell;
      assert.ok(launcher.includes(record.node.sha256));
      assert.ok(launcher.includes(new URL(record.node.url).pathname.split('/')[2]));
      assert.match(
        record.python.url,
        /^https:\/\/github.com\/astral-sh\/python-build-standalone\/.+cpython-3\.13\./,
      );
      for (const row of [record.node, record.python, ...record.wheels]) {
        assert.match(row.sha256, /^[\da-f]{64}$/);
        assert.match(row.url, /^https:\/\//);
        if (row !== record.node) assert.ok(row.size > 1e6 && row.size < 140e6);
      }
      for (const line of deps.split(/\r?\n/).filter(line => line.includes('=='))) {
        const [name, version] = line.split('==');
        assert.ok(
          record.wheels.some(w =>
            path.posix.basename(w.url).startsWith(name.replaceAll('-', '_') + '-' + version + '-'),
          ),
        );
        assert.ok(checked.includes(version));
      }
      if (family === 'win32') {
        assert.ok(
          record.wheels.every(w => w.url.endsWith(arch === 'x64' ? '-win_amd64.whl' : '-win_arm64.whl')),
        );
      }
    }
  }
  const root = path.resolve('测试 目录');
  assert.equal(portablePath(root, 'win32'), path.join(root, 'python.exe'));
  assert.equal(pythonPath(root, 'win32'), path.join(root, '.venv', 'Scripts', 'python.exe'));
});

test('下载完成并校验后复用本地文件，不重复访问上游', async t => {
  const root = await temporary(t);
  let count = 0;
  const fetcher = async () => {
    count++;
    return new Response(content);
  };
  const dest = await fetchVerified(spec, root, { fetcher });
  assert.ok(await verified(dest, spec));
  assert.equal(await fetchVerified(spec, root, { fetcher }), dest);
  assert.equal(count, 1);
});

test('校验失败、文件过大或非法跳转不会替换原文件，也不留临时下载', async t => {
  const root = await temporary(t);
  const dest = path.join(root, 'testfile.whl');
  await writeFile(dest, 'incomplete');
  for (const bad of [Buffer.alloc(spec.size, 0), Buffer.alloc(spec.size + 1), Buffer.from('small')]) {
    await assert.rejects(
      fetchVerified(spec, root, { attempts: 1, fetcher: async () => new Response(bad) }),
    );
    assert.equal(await readFile(dest, 'utf8'), 'incomplete');
  }
  let count = 0;
  await assert.rejects(
    fetchVerified(spec, root, {
      attempts: 1,
      fetcher: async () => {
        count++;
        return Response.redirect('https://example.org/other');
      },
    }),
  );
  assert.equal(count, 1);
  assert.deepEqual(await readdir(root), ['testfile.whl']);
  for (const url of [
    'http://github.com/test.whl',
    'https://example.org/test.whl',
    'https://github.com/t%2Ffile.whl',
  ]) {
    await assert.rejects(
      fetchVerified({ ...spec, url }, root, {
        attempts: 1,
        fetcher: async () => {
          count++;
        },
      }),
    );
  }
  assert.equal(count, 1);
});

test('可选资产只包含队标和识图参考图，优先获取小地图所需头像', () => {
  const files = assetList().map(([name]) => name);
  assert.equal(files.length, new Set(files).size);
  assert.ok(files.length > 100);
  assert.ok(files.every(p => /^(?:s4\/\d+\.webp|agents\/(?:abilities\/)?[\w-]+\.png)$/.test(p)));
  assert.equal(
    files.findIndex(p => p.includes('abilities/')),
    files.filter(p => !p.includes('abilities/')).length,
  );
});

test('图标暂时缺失可以重试，损坏的缓存被替换，完整缓存不再请求', async t => {
  const root = await temporary(t);
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c020000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082',
    'hex',
  );
  const assets = ['a', 'b'].map(name => [name + '.png', 'https://media.valorant-api.com/' + name]);
  const hits = [];
  const fetcher = async url => {
    const key = url.at(-1);
    const fail = key === 'a' && !hits.includes(key);
    hits.push(key);
    return new Response(fail ? png.subarray(0, -4) : png);
  };
  await writeFile(path.join(root, 'a.png'), png.subarray(0, -8));
  const load = () => cacheAssets({ root, assets, fetcher });
  assert.deepEqual(await load(), { ready: 2, total: 2 });
  assert.equal(hits.length, 3);
  assert.deepEqual(await readFile(path.join(root, 'a.png')), png);
  assert.deepEqual(await load(), { ready: 2, total: 2 });
  assert.equal(hits.length, 3);
});

test('可选图标停止下载时不会占用启动队列，异常域名不会被读取', async t => {
  const root = await temporary(t);
  let calls = 0;
  const fetcher = async () => {
    calls++;
    return new Response(null, { status: 503 });
  };
  const invalid = [['bad.png', 'https://example.org/bad.png']];
  assert.equal((await cacheAssets({ root, assets: invalid, fetcher })).ready, 0);
  assert.equal(
    (await cacheAssets({ root, stop: AbortSignal.abort(), assets: assetList().slice(0, 5), fetcher }))
      .ready,
    0,
  );
  assert.equal(calls, 0);
});
