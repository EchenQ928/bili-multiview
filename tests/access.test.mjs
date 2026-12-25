import test from 'node:test';
import assert from 'node:assert/strict';
import { createViewer } from '../server/app.mjs';
import { isLocalRequest } from '../server/http/local.mjs';
import { RelayPool, sourceOrder } from '../server/media/relay.mjs';
import { HlsTickets } from '../server/media/hlsTickets.mjs';
import { getConfig, saveConfig } from '../server/storage.mjs';

const base = 'https://example.bilivideo.com/live/index.m3u8?sig=temporary';
const playlist =
  '#EXTM3U\n#EXT-X-MAP:URI="init.mp4?sig=temporary"\n#EXT-X-MEDIA-SEQUENCE:100\n#EXTINF:2.0,\npart.m4s?sig=temporary\n';
const address = () => ({ roomId: 7, liveStatus: 1, currentQn: 250, flvUrls: [], hlsUrls: [base] });

test('默认只接收当前端口的本机页面，开发端口需要显式开启', () => {
  const ok = (host, origin, site, dev) =>
    isLocalRequest({ headers: { host, origin, 'sec-fetch-site': site } }, 3457, dev);
  assert.ok(ok('127.0.0.1:3457'));
  assert.ok(ok('localhost:3457', 'http://localhost:3457', 'same-origin'));
  assert.ok(!ok('localhost:3457', 'http://localhost:5173'));
  assert.ok(ok('localhost:3457', 'http://localhost:5173', undefined, true));
  assert.ok(!ok('127.0.0.1:3457', 'null'));
  assert.ok(!ok('127.0.0.1:3457', 'https://example.org'));
  assert.ok(!ok('127.0.0.1:3457', undefined, 'cross-site'));
  assert.ok(!ok('localhost.example.org:3457'));
});

test('直播服务未暴露管理接口，拒收非 JSON 的状态更改', async t => {
  const server = createViewer();
  const url = await server.listen(0);
  t.after(() => server.close());
  const response = await fetch(url + '/api/health');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal((await response.json()).app, 'bili-multiview-live');
  for (const name of [
    'config',
    'admin',
    'programs',
    'dvr',
    'captions',
    'clips',
    'diagnostics',
    'proxy/hls',
    'proxy/img',
  ]) {
    assert.equal((await fetch(url + '/api/' + name)).status, 404);
  }
  const post = { method: 'POST', body: '{}' };
  assert.equal((await fetch(url + '/api/bili-auth/logout', post)).status, 415);
  const options = { ...post, headers: { 'Content-Type': 'application/json' } };
  assert.equal((await fetch(url + '/api/bili-auth/logout', { ...options, body: '[' })).status, 400);
  assert.equal(
    (await fetch(url + '/api/bili-auth/logout', { ...options, body: JSON.stringify('x'.repeat(50000)) }))
      .status,
    413,
  );
  assert.equal(
    (await fetch(url + '/api/health', { headers: { Origin: 'http://example.org' } })).status,
    403,
  );
  assert.equal((await fetch(url + '/api/stream/invalid')).status, 400);
});

test('会话只在当前进程中生效，退出清除，禁止额外 Cookie 字段', t => {
  t.after(() => saveConfig({ sessdata: '' }));
  assert.deepEqual(getConfig(), { sessdata: '' });
  for (const value of ['invalid;next=2', 'invalid\nvalue', '\t', 'a'.repeat(4097), null]) {
    assert.throws(() => saveConfig({ sessdata: value }));
  }
  saveConfig({ sessdata: 'temporary-test-value' });
  const copy = getConfig();
  copy.sessdata = '';
  assert.equal(getConfig().sessdata, 'temporary-test-value');
});

test('原生线路多于三条时仍有一次分段流备援，单线路不重复', () => {
  const order = (nativeCount, total, first) =>
    sourceOrder({ nativeCount, flvUrls: Array(total) }, first);
  assert.deepEqual(order(5, 7, 0), [0, 1, 5]);
  assert.deepEqual(order(5, 7, 4), [4, 0, 5]);
  assert.deepEqual(order(5, 7, 6), [1, 2, 6]);
  assert.deepEqual(order(1, 2, 0), [0, 1]);
  assert.deepEqual(order(undefined, 5, 4), [4, 0, 1]);
  assert.deepEqual(order(undefined, 0, 0), []);
});

test('临时播放地址有数量、过期和退出限制，正在播放的清单会续期', () => {
  let time = 0;
  const store = new HlsTickets({ capacity: 2, now: () => time });
  const key = store.roots([base])[0].split('/').pop();
  time += 110000;
  const previous = store.get(key);
  assert.ok(previous);
  assert.equal(store.roots([base])[0], '/api/hls/' + key);
  time += 110000;
  assert.ok(store.get(key));
  time += 125000;
  assert.equal(store.get(key), null);
  store.roots([base, base + '2', base + '3']);
  assert.equal(store.entries.size, 2);
  assert.equal(store.keys.size, 2);
  store.clear();
  assert.throws(() => store.rewrite(previous, playlist));
  assert.equal(store.keys.size, 0);
});

test('只映射上游公开且未加密的同源播放清单和分段', () => {
  const store = new HlsTickets();
  assert.deepEqual(
    store.roots([
      'file:///test.m3u8',
      'https://test.invalid/stream.m3u8',
      'https://i0.hdslb.com/image.jpg',
    ]),
    [],
  );
  const key = store.roots([base])[0].split('/').pop();
  for (const source of [
    'invalid',
    '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"',
    '#EXTM3U\n//example.com/live.ts',
    '#EXTM3U\nhttps://other.bilivideo.com/play.ts',
    '#EXTM3U\nfoo.html',
    '#EXTM3U\n#EXT-X-SESSION-KEY:URI="key"',
  ])
    assert.throws(() => store.rewrite(store.get(key), source));
  const safe = store.rewrite(store.get(key), playlist);
  assert.ok(!safe.includes('sig=') && !safe.includes('bilivideo'));
  assert.equal(safe.match(/\/api\/hls\//g).length, 2);
});

test('分段经本机转发，清单地址不含上游参数，退出后立即失效', async t => {
  let large = false;
  const pending = [];
  const pool = new RelayPool({
    resolve: async () => address(),
    fetch: async (url, options) => {
      pending.push({ url, options });
      if (url === base) return new Response(playlist);
      return new Response(new Uint8Array([10, 20, 30]), {
        headers: { 'content-type': 'video/mp4', 'content-length': large ? '32000000' : '3' },
      });
    },
  });
  const server = createViewer({ pool });
  const url = await server.listen(0);
  t.after(() => server.close());
  const { data } = await fetch(url + '/api/stream/7').then(r => r.json());
  assert.doesNotMatch(JSON.stringify(data), /temporary|bilivideo/);
  assert.equal(pending.length, 0);
  const local = url + data.hlsProxyUrls[0];
  const text = await fetch(local).then(r => r.text());
  assert.doesNotMatch(text, /temporary|bilivideo/);
  assert.equal(pending[0].url, base);
  const segment = url + text.split('\n').at(-1);
  const piece = await fetch(segment, { headers: { range: 'bytes=0-2' } });
  assert.equal(piece.status, 200);
  assert.deepEqual(new Uint8Array(await piece.arrayBuffer()), new Uint8Array([10, 20, 30]));
  assert.equal(pending[1].options.headers.Range, 'bytes=0-2');
  assert.equal(pending[1].options.headers.Cookie, undefined);
  assert.equal(pending[1].options.redirect, 'error');
  assert.equal((await fetch(segment, { headers: { range: 'invalid' } })).status, 416);
  large = true;
  assert.equal((await fetch(segment)).status, 502);
  const out = await fetch(url + '/api/bili-auth/logout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(out.status, 200);
  assert.equal((await fetch(local)).status, 404);
  assert.equal((await fetch(segment)).status, 404);
});
