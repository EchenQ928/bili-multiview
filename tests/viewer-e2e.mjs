import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createViewer } from '../server/app.mjs';
import { DirectorHub } from '../server/director.mjs';
import { syntheticPool } from './live-source.mjs';
import { defaultRoster } from '../src/services/match.js';
import { localSchedule } from '../server/season/catalog.js';

const { pool, counts } = syntheticPool();
const channel = new Set();
const chat = {
  handleClient(ws) {
    channel.add(ws);
    ws.once('close', () => channel.delete(ws));
  },
};
let desk;
const viewer = createViewer({ pool, chat, createDesk: port => (desk = new DirectorHub(port, pool)) });
const base = await viewer.listen(0);
const args = [
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--mute-audio',
];
const browser = await chromium.launch({ channel: 'chromium', args });
const page = await browser.newPage({ viewport: { width: 1320, height: 780 }, locale: 'zh-CN' });
const errors = [];
const events = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', msg => {
  if (msg.type() === 'error') errors.push(msg.text().slice(0, 140));
});
page.on('websocket', ws => {
  if (!ws.url().includes('/ws/danmaku')) return;
  ws.on('framesent', ({ payload }) => {
    const msg = JSON.parse(payload);
    if (['playback_metrics', 'chat_focus'].includes(msg.type)) events.push(msg);
  });
});
const [match] = localSchedule.fixtures.filter(
  f => f.teamA === 'BJL' && f.teamB === 'ZFEI' && f.division === '师父',
);
const size = process.env.TEN_PLAYERS === '1' ? 5 : 1;
const seconds = Number(process.env.SOAK_SECONDS || 0);
assert.ok(Number.isInteger(seconds) && seconds >= 0 && seconds <= 3600);
const interrupts = process.env.TEST_INTERRUPTS === '1' || process.argv.includes('--interrupts');
const schedule = { fixtures: [{ ...match, status: 2 }] };
const home = defaultRoster
  .filter(m => m.team === match.teamA && m.role === match.division)
  .slice(0, size);
const away = defaultRoster
  .filter(m => m.team === match.teamB && m.role === match.division)
  .slice(0, size);
const allMembers = defaultRoster.map(m => ({
  ...m,
  liveStatus: Number(home.includes(m) || away.includes(m) || [1508259, 11770282].includes(m.roomId)),
}));
const fake = data => route => route.fulfill({ json: { ok: true, data } });
const shot = async name => {
  if (process.env.SHOTS)
    await page.screenshot({ path: process.env.SHOTS + '/' + name + '.png', timeout: 4000 });
};
const signal = async (predicate, description, ms = 6500) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (predicate()) return;
    await wait(120);
  }
  throw Error(description);
};
const message = (roomId, text) => {
  for (const ws of channel)
    ws.send(JSON.stringify({ type: 'danmaku', ts: Date.now() - 7900, roomId, user: '观众', text }));
};

// Run with the browser's normal frame pacing. In headless Chromium the
// media clock and totalVideoFrames can advance even at 4–8 callbacks/s.
// Measure only the program, including the wait across every camera cut.
function measureProgram(video) {
  const root = video.closest('.picture');
  const start = performance.now();
  const bins = new Uint32Array(1001);
  let active,
    request,
    frames = 0,
    last = start,
    longest = 0;
  const follow = () => {
    const next = root.querySelector('.program video');
    if (active === next) return;
    active?.cancelVideoFrameCallback(request);
    active = next;
    if (!next) return;
    const frame = () => {
      if (active !== next) return;
      const now = performance.now();
      const elapsed = Math.round(now - last);
      bins[Math.min(1000, elapsed)]++;
      longest = Math.max(longest, elapsed);
      frames++;
      last = now;
      request = next.requestVideoFrameCallback(frame);
    };
    request = next.requestVideoFrameCallback(frame);
  };
  const observer = new MutationObserver(follow);
  observer.observe(root, { subtree: true, attributeFilter: ['class'], childList: true });
  follow();
  return () => {
    observer.disconnect();
    active?.cancelVideoFrameCallback(request);
    const end = performance.now();
    const fps = Math.round((100000 * frames) / (end - start)) / 100;
    let total = 0;
    const p95 = bins.findIndex(count => (total += count) >= frames * 0.95);
    return { frames, fps, p95, longest: Math.max(longest, Math.round(end - last)) };
  };
}

try {
  await page.route('**/api/tournament/s4', fake({ allMembers, stale: false }));
  await page.route('**/api/tournament/s4/schedule', fake(schedule));
  await page.route('**/api/bili-auth/status', fake({ loggedIn: false }));
  await page.goto(base);
  await page.getByText('进行中').first().waitFor({ timeout: 5000 });
  assert.equal(await page.getByRole('combobox').count(), 2);
  await page.getByRole('button', { name: '开始观赛' }).click({ timeout: 4500 });
  await page.locator('.watch').waitFor({ timeout: 4000 });
  await page.waitForTimeout(1600);
  await shot('sync');
  await signal(() => desk?.readyReport?.ids.size === size * 2, '所有机位未完成预热', 24000);
  await signal(
    () => [...desk.squad.values()].every(s => s.frames.length > 1),
    '识图进程没有返回每路画面',
    8500,
  );
  const player = page.locator('.program video');
  const before = await player.evaluate(el => el.currentTime);
  await wait(700);
  assert.ok((await player.evaluate(el => el.currentTime)) > before + 0.15);
  assert.equal(counts.size, size * 2 + 2);
  assert.ok(
    [...counts.values()].every(n => n === 1),
    '同一源重复连接',
  );
  if (seconds) {
    const program = await player.evaluateHandle(measureProgram);
    const deadline = performance.now() + seconds * 1000;
    let last = 0,
      cycles = 0;
    while (performance.now() < deadline) {
      await wait(5000);
      assert.equal(channel.size, 1, '控制连接断开');
      const current = await player.evaluate(el => ({ time: el.currentTime, height: el.videoHeight }));
      assert.ok(current.time > last + 2.5, '前台视频时间没有持续前进');
      last = current.time;
      if (++cycles % 3 === 0) {
        console.log(
          JSON.stringify({
            seconds: cycles * 5,
            height: current.height,
            ready: desk.readyReport.ids.size,
            subscriptions: pool.relays.size,
            bufferMiB: Math.round(pool.status().reduce((s, r) => s + r.bytes, 0) / 1048576),
            nodeMiB: Math.round(process.memoryUsage().rss / 1048576),
            stalls: Math.max(0, ...events.map(e => e.stalls || 0)),
            gaps: Math.max(0, ...events.map(e => e.gaps || 0)),
          }),
        );
      }
      if (cycles % 2 === 0) await page.keyboard.press(String(cycles % 4 ? size + 1 : 1));
    }
    const cadence = await program.evaluate(stop => stop());
    await program.dispose();
    console.log('program cadence', JSON.stringify(cadence));
    // The test patterns run at 24 or 30 fps. Surface freezes even if
    // decode counters, connection heartbeats and audio all look healthy.
    assert.ok(cadence.fps >= 16 && cadence.p95 < 100, '主画面呈现频率过低');
    assert.ok(cadence.longest < 1000, '主画面连续一秒未呈现新帧');
    assert.equal(pool.relays.size, 2 * size + 2);
    assert.ok(
      [...counts.values()].every(n => n === 1),
      '连接发生了意外重启',
    );
    assert.ok(events.some(e => e.type === 'playback_metrics' && e.ready));
  }
  await page.keyboard.press('1');
  await signal(() => desk.currentDirectedRoomId === home[0].roomId && desk.manual, '选手锁定未生效');
  await page.locator('.hearing').filter({ hasText: 'KMD' }).waitFor({ timeout: 5500 });
  assert.equal(await page.locator('video').evaluateAll(els => els.filter(el => !el.muted).length), 0);
  if (interrupts) {
    const original = [...channel][0];
    const onAirTime = await player.evaluate(e => e.currentTime);
    original.close(1012, 'Restart');
    await signal(() => channel.size === 1 && !channel.has(original), '控制连接没有自动恢复');
    await signal(
      () => desk.manual && desk.currentDirectedRoomId === home[0].roomId,
      '控制连接恢复后失去锁定',
    );
    assert.ok((await player.evaluate(e => e.currentTime)) > onAirTime, '控制连接断开影响了主画面');
    const source = pool.find(home[0].roomId, 10000);
    const alternate = pool.find(away[0].roomId, 10000);
    assert.ok(source && alternate);
    const previousTime = await page
      .locator('video')
      .nth(size)
      .evaluate(e => e.currentTime);
    const interrupted = Date.now();
    source.close();
    await signal(() => !desk.manual, '主视角失效后没有自动恢复导播');
    await page.locator('.hearing').filter({ hasText: 'sword9' }).waitFor({ timeout: 4200 });
    const recovery = Date.now() - interrupted;
    assert.equal(pool.find(away[0].roomId, 10000), alternate);
    assert.ok((await player.evaluate(e => e.currentTime)) > previousTime, '备用机位没有连续播放');
    await signal(
      () => desk.readyReport?.ids.size === size * 2 && pool.find(home[0].roomId, 10000) !== source,
      '原机位没有在后台重新接入',
      22000,
    );
    await page.keyboard.press('1');
    await page.locator('.hearing').filter({ hasText: 'KMD' }).waitFor({ timeout: 5500 });
    console.log(JSON.stringify({ recoveryMs: recovery, restored: desk.readyReport.ids.size }));
  }
  const established = new Map(counts);
  message(home[0].roomId, '第一队的消息');
  message(away[0].roomId, '第二队的消息');
  await page.getByText('第一队的消息').waitFor({ timeout: 2400 });
  assert.equal(await page.getByText('第二队的消息').count(), 0);
  await shot('program');
  await page.getByText('切换视角').click();
  await shot('cameras');
  await page.keyboard.press(String(size + 1));
  await page.getByText('第二队的消息').waitFor({ timeout: 2200 });
  assert.equal(await page.getByText('第一队的消息').count(), 0);
  await page.locator('.hearing').filter({ hasText: 'sword9' }).waitFor({ timeout: 3200 });
  await signal(
    () => events.filter(e => e.type === 'chat_focus').at(-1)?.ids[0] === away[0].roomId,
    '未切换弹幕房间',
  );
  assert.deepEqual(counts, established, '切镜触发重连');
  await page.keyboard.press('m');
  await page.getByLabel('取消静音', { exact: true }).waitFor({ timeout: 1800 });
  await page.keyboard.press('m');
  await page.keyboard.press('d');
  assert.equal(await page.locator('.bubbles').count(), 0);
  await page.keyboard.press('d');
  await page.getByRole('button', { name: '教练语音' }).click();
  await shot('voice');
  await page.getByRole('combobox').nth(1).selectOption('0');
  await signal(() => !desk.squad.has(11770282), '没有关闭指定教练');
  await page.waitForFunction(() => !document.querySelector('.program video').muted, null, {
    timeout: 2500,
  });
  assert.equal(
    await page.locator('video').evaluateAll(els => els.filter(el => !el.muted && el.volume > 0).length),
    1,
  );
  await page.keyboard.press('Escape');
  await page.keyboard.press('a');
  await signal(() => !desk.manual, '未恢复自动切镜');
  await page.mouse.move(5, 5);
  await page.waitForTimeout(3600);
  await shot('quiet');
  const full = await page.locator('video').evaluateAll(els =>
    els.map(v => ({
      height: v.videoHeight,
      frames: v.getVideoPlaybackQuality().totalVideoFrames,
      dropped: v.getVideoPlaybackQuality().droppedVideoFrames,
    })),
  );
  const samples = events.filter(e => e.type === 'playback_metrics');
  assert.ok(samples.some(e => e.ready && e.sound));
  await page.mouse.move(130, 92);
  await page.getByText('返回赛程').click({ timeout: 3200 });
  await signal(() => desk.squad.size === 0 && channel.size === 0, '退出后未释放导播订阅');
  await signal(() => pool.relays.size === 0, '退出后未释放媒体连接', 9000);
  if (interrupts) {
    // Leave during setup three times. The next entry must be independent
    // of pending media callbacks and old stop requests on this tab.
    const start = page.getByRole('button', { name: '开始观赛' });
    const leave = page.getByText('返回赛程');
    for (let i = 0; i < 3; i++) {
      await start.click();
      await leave.click();
    }
    await start.click();
    await signal(
      () => channel.size === 1 && desk.readyReport?.ids.size === size * 2,
      '重新进入后未恢复播放',
      25000,
    );
    await player.waitFor({ timeout: 4000 });
    await page.waitForFunction(() => document.querySelector('.program video')?.currentTime > 0, null, {
      timeout: 8000,
    });
    assert.equal(await page.locator('video').count(), size * 2);
    assert.equal(desk.manual, false);
    await page.mouse.move(64, 68);
    await page.locator('.watch.shown').waitFor({ timeout: 1500 });
    await leave.click({ timeout: 3200 });
    await signal(
      () => desk.squad.size === 0 && channel.size === 0 && pool.relays.size === 0,
      '连续进出后仍有导播订阅或媒体连接',
      12000,
    );
    console.log(JSON.stringify({ reentries: 4, released: true }));
  }
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      inputs: counts.size,
      players: full.length,
      frames: full.reduce((s, p) => s + p.frames, 0),
      dropped: full.reduce((s, p) => s + p.dropped, 0),
      heartbeats: samples.length,
      stalls: Math.max(...samples.map(m => m.stalls || 0)),
      gaps: Math.max(...samples.map(m => m.gaps || 0)),
      errors: errors.length,
    }),
  );
} catch (error) {
  console.error(
    '播放器测试中断',
    errors.slice(0, 8),
    await page
      .locator('body')
      .innerText()
      .catch(() => ''),
  );
  console.error(
    '时钟',
    desk?.readyReport?.ids.size,
    [...desk.squad.values()].map(s => [s.sourceStatus, s.frames.length]),
    events.at(-1),
  );
  throw error;
} finally {
  await browser.close();
  await viewer.close();
}
