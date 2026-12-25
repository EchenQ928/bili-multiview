// Local UI contracts use deterministic public roster data and no login or live stream.
import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright';
import { createViewer } from '../server/app.mjs';
import { localSchedule } from '../server/season/catalog.js';
import { parseSelection } from '../server/season/rooms.js';
import { defaultRoster } from '../src/services/match.js';

const engines = { chromium, firefox, webkit };
const fixture = {
  ...localSchedule,
  stale: false,
  fixtures: localSchedule.fixtures.map((game, i) => ({
    ...game,
    status: i === 1 ? 2 : i === 0 ? 3 : 1,
  })),
};
const account = { loggedIn: false };
const mock = (route, data) => route.fulfill({ json: { ok: true, data } });
const unknown = /管理|诊断|参数设置|投稿|集锦|录制|字幕|声纹|码率|调试/;

async function check(engine, base) {
  const browser = await engines[engine].launch(engine === 'chromium' ? { channel: 'chromium' } : {});
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, locale: 'zh-CN' });
  const errors = [],
    calls = [];
  page.on('requestfailed', req => {
    if (process.env.TEST_DEBUG) console.warn(new URL(req.url()).pathname, req.failure()?.errorText);
  });
  page.on('console', m => {
    if (process.env.TEST_DEBUG && m.type() === 'error') console.warn(m.text().slice(0, 155));
  });
  page.setDefaultTimeout(6000);
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/api/**', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/tournament/s4') return mock(route, { allMembers: defaultRoster, stale: false });
    if (path === '/api/tournament/s4/schedule') return mock(route, fixture);
    if (path === '/api/bili-auth/status') return mock(route, account);
    if (path === '/api/bili-auth/qrcode')
      return mock(route, { qrDataUrl: '/mark.svg', qrcodeKey: 'test' });
    if (path === '/api/bili-auth/poll')
      return mock(route, { state: 'expired', message: '二维码已失效' });
    if (path === '/api/rooms') {
      const values = request.postDataJSON();
      calls.push(values);
      return mock(route, {
        allMembers: parseSelection(values).map(m => ({ ...m, uname: '选手' + m.roomId, liveStatus: 0 })),
      });
    }
    if (path.startsWith('/api/director/')) return route.continue();
    return route.fulfill({ status: 404 });
  });
  await page.route(base + '/s4/*', route =>
    route.fulfill({ path: 'public/mark.svg', contentType: 'image/svg+xml' }),
  );
  const button = name => page.getByRole('button', { name, exact: true });
  const close = () => page.keyboard.press('Escape');
  const field = name => page.locator('[name=' + name + ']');
  const begin = button('开始观赛');
  try {
    await page.goto(base);
    await page.getByText('进行中').first().waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), unknown);
    assert.equal(await page.locator('.game[aria-pressed=true]').count(), 1);
    assert.equal(await page.getByRole('combobox').count(), 2);
    assert.equal(await page.locator('.primary').count(), 1);
    for (const [width, height] of [
      [1440, 900],
      [1024, 720],
      [390, 844],
      [320, 640],
    ]) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(140);
      const dimensions = await page.evaluate(() => {
        const box = document.querySelector('.primary').getBoundingClientRect();
        return {
          full: document.documentElement.scrollWidth <= window.innerWidth,
          visible: box.bottom <= innerHeight + 1,
        };
      });
      assert.ok(dimensions.full, engine + ' 首屏出现横向溢出 ' + width);
      if (height >= 720) assert.ok(dimensions.visible, engine + ' 开始观赛被截断 ' + width);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await button('下一个比赛日').click();
    await button('上一个比赛日').click();
    await button('B 站登录').focus();
    await page.keyboard.press('Enter');
    await page.getByRole('img', { name: '哔哩哔哩登录二维码' }).waitFor();
    await close();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    assert.ok(await button('B 站登录').evaluate(n => document.activeElement === n));
    await button('自选对阵').click();
    await button('徒弟组').click();
    await page.getByRole('dialog').getByRole('combobox').nth(1).selectOption('');
    await button('选好队伍').click();
    assert.equal(await page.locator('.team').count(), 1);
    assert.equal(await page.locator('.voice').count(), 1);
    await page.locator('.voice select').selectOption('0');
    await button('自选对阵').click();
    await button('使用其他 B 站直播间').click();
    await field('players0').fill('12 12');
    await button('确认直播间').click();
    await page.getByRole('alert').waitFor();
    assert.equal(calls.length, 0);
    await field('players0').fill('https://live.bilibili.com/1234?ref=query 5678');
    await button('确认直播间').click();
    await page.getByText('选手1234、选手5678').waitFor();
    assert.equal(await page.locator('.voice').count(), 0);
    assert.equal(calls[0].players0, '1234 5678');
    await begin.click();
    await page.getByText('等待选手开播，开播后会自动播放').waitFor();
    assert.equal(await page.locator('video').count(), 0);
    assert.doesNotMatch(await page.locator('body').innerText(), unknown);
    await button('返回赛程').click();
    await begin.waitFor();
    await page.locator('.game').first().click();
    assert.equal(await page.locator('.team').count(), 2);
    assert.deepEqual(errors, []);
    console.log(engine + ' 通过 4 个窗口尺寸、日期切换、登录取消、单队、双队和等待开播');
  } catch (error) {
    console.error(
      engine,
      errors,
      (
        await page
          .locator('body')
          .innerText()
          .catch(() => '')
      ).slice(0, 250),
    );
    throw error;
  } finally {
    await browser.close();
  }
}

const viewer = createViewer();
const url = await viewer.listen(0);
try {
  const targets = process.env.ALL_BROWSERS === '1' ? Object.keys(engines) : ['chromium'];
  for (const engine of targets) await check(engine, url);
} finally {
  await viewer.close();
}
