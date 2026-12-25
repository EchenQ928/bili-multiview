import test from 'node:test';
import assert from 'node:assert/strict';
import { mediaList, nativeWithFallback, playable } from '../server/media/hlsFlv.mjs';
import { RelayPool } from '../server/media/relay.mjs';

const base = 'https://example.bilivideo.com/live/avc.m3u8?token=test';
const info = { liveStatus: 1, flvUrls: [], hlsUrls: [base], currentQn: 250 };
function playlist(start, n, end = false) {
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:1',
    '#EXT-X-MEDIA-SEQUENCE:' + start,
    '#EXT-X-MAP:URI="init.m4s"',
    ...Array.from({ length: n }, (_, i) => '#EXTINF:1.000,\n' + (i + start) + '.m4s'),
    ...(end ? ['#EXT-X-ENDLIST'] : []),
  ].join('\n');
}

test('仅在没有 FLV 的在播 B 站直播间启用分段转封装，保留原生 HLS 后备', async () => {
  const pool = new RelayPool({ resolve: async () => info });
  const result = await pool.info(1, 80);
  assert.ok(result.remuxed && result.openFlv);
  assert.strictEqual(await pool.info(1, 80), result);
  assert.deepEqual(result.hlsUrls, [base]);
  assert.deepEqual(info.flvUrls, []);
  assert.throws(() => result.openFlv('https://elsewhere.example/sample', new AbortController().signal));
  for (const original of [
    { ...info, liveStatus: 0 },
    { ...info, flvUrls: ['native'] },
    { ...info, platform: 'douyin' },
    { ...info, hlsFmp4Urls: [] },
    { ...info, hlsUrls: [] },
    { ...info, hlsUrls: ['http://localhost/playlist.m3u8'] },
    { ...info, openFlv() {} },
  ]) {
    assert.strictEqual(playable(original), original);
  }
  pool.shutdown();
});

test('分段列表按序号和同一来源读取，不跟随跨域、凭据、加密或不连续片段', () => {
  const good = playlist(8201, 2);
  assert.deepEqual(mediaList(good, base), {
    first: 8201,
    init: new URL('init.m4s', base).href,
    rows: [8201, 8202].map(n => new URL(n + '.m4s', base).href),
    ended: false,
  });
  for (const uri of [
    'https://other.bilivideo.com/1.m4s',
    'http://127.0.0.1/1.m4s',
    'https://a:b@example.bilivideo.com/1.m4s',
    'file:///1.m4s',
    'test.m3u8',
  ]) {
    assert.throws(() => mediaList(good.replace('8201.m4s', uri), base));
    assert.throws(() => mediaList(good.replace('init.m4s', uri), base));
  }
  for (const tag of [
    '#EXT-X-KEY:METHOD=AES-128,URI="key"',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-BYTERANGE:12',
  ])
    assert.throws(() => mediaList(good + '\n' + tag, base));
  assert.throws(() => mediaList(playlist(0, 0), base));
  assert.throws(() => mediaList(playlist(0, 49), base));
  assert.throws(() => mediaList(good.replace('#EXT-X-MEDIA-SEQUENCE:8201', ''), base));
  assert.throws(() => mediaList('#EXTM3U\n#EXTINF:1\n1.ts', base));
});

test('FLV 还在列表但已失效时，仅在空缓存尝试同房间同画质的 HLS 后备', async () => {
  const flv = 'https://example.bilivideo.com/live/avc.flv';
  const original = { ...info, roomId: 7, flvUrls: [flv], hlsFmp4Urls: [base], hlsQn: 250 };
  const calls = [];
  const fetcher = async (url, { headers }) => {
    calls.push(url);
    assert.equal(headers.Cookie, undefined);
    return new Response(null, { status: 404 });
  };
  const media = nativeWithFallback(original, fetcher);
  assert.deepEqual(media.flvUrls, [flv, base]);
  assert.deepEqual(original.flvUrls, [flv]);
  const stop = new AbortController();
  assert.equal((await media.openFlv(flv, stop.signal)).status, 404);
  assert.deepEqual(calls, [flv]);
  assert.throws(() => media.openFlv('https://other.example/v.m3u8', stop.signal));
  const fallback = await media.openFlv(base, stop.signal);
  assert.ok(fallback.ok && fallback.body);
  stop.abort();
  for (const x of [
    { ...original, hlsQn: 80 },
    { ...original, platform: 'douyin' },
    { ...original, openFlv() {} },
    { ...original, hlsFmp4Urls: [] },
    { ...original, hlsFmp4Urls: ['file:///a.m3u8'] },
  ]) {
    assert.strictEqual(nativeWithFallback(x), x);
  }
});
