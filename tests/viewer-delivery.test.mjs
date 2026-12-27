import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DirectorHub } from '../server/director.mjs';
import { DirectorSessions } from '../server/director/sessions.mjs';

function viewer() {
  const frames = [];
  return Object.assign(new EventEmitter(), {
    frames,
    readyState: 1,
    bufferedAmount: 0,
    send: raw => frames.push(JSON.parse(raw)),
  });
}

const closed = () => {
  throw Error('Socket already closed');
};

test('第一帧发送失败时不留下僵尸窗口，另一位观众仍会收到切镜和最新状态', t => {
  const desk = new DirectorHub(0, { find: () => null }, { autoTick: false });
  const sessions = new DirectorSessions(desk, () => desk);
  t.after(() => sessions.shutdown());
  const rejected = viewer();
  rejected.send = rejected.terminate = closed;
  assert.throws(() => sessions.attach(rejected), /断开/);
  assert.equal(desk.clients.size, 0);
  const first = viewer();
  const second = viewer();
  sessions.attach(first);
  sessions.attach(second);
  first.send = first.terminate = closed;
  desk.broadcast({ type: 'director_switch', roomId: 3, withState: true });
  desk.publish();
  assert.deepEqual(
    second.frames.map(f => f.type),
    ['director_state', 'director_switch', 'director_state'],
  );
  first.emit('close');
  assert.equal(desk.clients.size, 1);
});

test('自动选镜或单条识图回调异常时继续处理下一次输入，日志不包含原始错误内容', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const messages = [];
  t.mock.method(console, 'warn', (...args) => messages.push(args.join(' ')));
  const desk = new DirectorHub(0, { find: () => null });
  t.after(() => desk.shutdown());
  desk.worker.watch = () => {};
  desk.setSquad(
    [
      { roomId: 1, team: 'A' },
      { roomId: 2, team: 'B' },
    ],
    { enabled: true },
  );
  let ticks = 0;
  let frames = 0;
  desk.tickDirector = () => {
    if (++ticks < 3) closed();
  };
  desk.handleWorkerMessage = () => {
    if (++frames < 3) closed();
  };
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(220);
    desk.worker.receive({ type: 'telemetry' });
  }
  assert.deepEqual([ticks, frames, messages.length], [3, 3, 2]);
  assert.doesNotMatch(messages.join(' '), /Socket already closed/);
  assert.equal(desk.squad.size, 2);
});
