import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { DirectorDisplay, visibleProgram } from '../server/director/display.mjs';
import { keepProgramVisible } from '../src/media/wakeLock.js';

function operatingSystem(options = {}) {
  let at = 500000;
  const calls = [];
  const guard = new DirectorDisplay({
    platform: 'darwin',
    now: () => at,
    start: (cmd, args, stdio) => {
      assert.equal(cmd, '/usr/bin/caffeinate');
      assert.deepEqual(args, ['-diu', '-t', '180', '-w', String(process.pid)]);
      assert.deepEqual(stdio, { stdio: 'ignore' });
      const child = Object.assign(new EventEmitter(), {
        kills: 0,
        unref() {},
        kill() {
          this.kills++;
        },
      });
      calls.push(child);
      return child;
    },
    ...options,
  });
  return {
    calls,
    guard,
    advance: ms => {
      at += ms;
    },
  };
}

test('只有前台正在播放的导播台可以保持亮屏，菜单和后台不启用', () => {
  const desk = { enabled: true, squad: new Map([[3, {}]]) };
  const live = { main: 3, ready: 5, hidden: false };
  assert.ok(visibleProgram(desk, live));
  for (const patch of [{ ready: 0 }, { hidden: true }, { hidden: undefined }, { main: 4 }])
    assert.equal(visibleProgram(desk, { ...live, ...patch }), false);
  assert.equal(visibleProgram({ ...desk, enabled: false }, live), false);
  assert.equal(visibleProgram({ ...desk, squad: new Map([[3, { isCoach: true }]]) }, live), false);
});

test('切视角、两页共用与换班时持续持有，最后一页退出和服务关闭时释放', t => {
  const { guard, calls, advance } = operatingSystem();
  t.after(() => guard.close());
  const a = {},
    b = {};
  for (let i = 0; i < 100; i++) guard.observe(a, true);
  guard.observe(b, true);
  assert.equal(calls.length, 1);
  guard.release(a);
  assert.equal(calls[0].kills, 0);
  advance(150001);
  guard.observe(b, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].kills, 1);
  calls[0].emit('exit');
  guard.observe(b, false);
  assert.equal(calls[1].kills, 1);
  guard.observe(b, true);
  guard.close();
  guard.observe(a, true);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].kills, 1);
});

test('观赛心跳丢失会自动释放，系统调用失败不影响导播，也不会反复重试', async t => {
  const { guard, calls, advance } = operatingSystem({ ttlMs: 30 });
  t.after(() => guard.close());
  guard.observe(1, true);
  calls[0].emit('error', Error('unavailable'));
  guard.observe(1, true);
  assert.equal(calls.length, 1);
  advance(11000);
  guard.observe(1, true);
  await wait(65);
  assert.equal(calls[1].kills, 1);
  assert.equal(guard.views.size, 0);
  assert.equal(guard.child, null);
  const other = operatingSystem({ platform: 'linux' });
  other.guard.observe(1, true);
  assert.equal(other.calls.length, 0);
  other.guard.close();
});

function foreground(request) {
  const page = Object.assign(new EventTarget(), { hidden: false, defaultView: new EventTarget() });
  const signal = hidden => {
    page.hidden = hidden;
    page.dispatchEvent(new Event('visibilitychange'));
  };
  const close = keepProgramVisible(page, { wakeLock: { request } });
  return { signal, page, close };
}
function sentinel() {
  return Object.assign(new EventTarget(), {
    released: false,
    async release() {
      this.released = true;
      this.dispatchEvent(new Event('release'));
    },
  });
}

test('浏览器在页面切走及退出时释放，回来自动重获，迟到的旧请求不会覆盖新锁', async () => {
  const requests = [];
  const { page, signal, close } = foreground(kind => {
    assert.equal(kind, 'screen');
    return new Promise(resolve => requests.push(resolve));
  });
  page.dispatchEvent(new Event('pointerdown'));
  assert.equal(requests.length, 1);
  signal(true);
  signal(false);
  const old = sentinel(),
    current = sentinel();
  requests[1](current);
  requests[0](old);
  await wait(0);
  assert.equal(current.released, false);
  assert.equal(old.released, true);
  page.defaultView.dispatchEvent(new Event('pagehide'));
  assert.equal(current.released, true);
  page.defaultView.dispatchEvent(new Event('pageshow'));
  const late = sentinel();
  close();
  requests[2](late);
  await wait(0);
  assert.equal(late.released, true);
  signal(false);
  assert.equal(requests.length, 3);
});

test('浏览器拒绝、自动回收或不支持时，下一次交互可重试，不轮询', async () => {
  let calls = 0;
  const locks = [];
  const { page, close, signal } = foreground(async () => {
    if (!calls++) throw Error('not allowed');
    const lock = sentinel();
    locks.push(lock);
    return lock;
  });
  await wait(0);
  assert.equal(calls, 1);
  page.dispatchEvent(new Event('keydown'));
  await wait(0);
  assert.equal(locks.length, 1);
  await locks[0].release();
  page.dispatchEvent(new Event('pointerdown'));
  await wait(0);
  assert.equal(locks.length, 2);
  signal(true);
  assert.ok(locks[1].released);
  close();
  assert.equal(keepProgramVisible(page, {}), undefined);
});
