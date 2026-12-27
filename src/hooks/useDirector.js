import { useEffect, useMemo, useRef, useState } from 'react';
import { direct } from '../services/api.js';
import { readyForCut } from '../media/cutClock.js';
import { presentSnapshot } from '../services/broadcast.js';
import { standbyCamera } from '../services/match.js';
import { danmakuClient as events } from '../services/danmakuClient.js';
import { useStable } from './useStable.js';

const empty = { squad: [], matchPhase: 'unknown' };
export const delaySec = 8;
export const quality = 10000;
const member = ({ roomId, team, role, uname }, isCoach = false) => ({
  roomId,
  team,
  role,
  uname,
  isCoach,
  qn: isCoach ? 80 : quality,
});

// Commands are ordered across exits and immediate re-entry. A late stop must
// never clear the newer match on the same tab.
let queue = Promise.resolve();
function execute(path, body) {
  const next = queue.then(() => direct(path, body));
  queue = next.catch(() => {});
  return next;
}

export function useDirector({ lineup, controllers, stats }) {
  const { players, pair, teams, division } = lineup;
  const [state, update] = useState(empty);
  const [connected, connect] = useState(false);
  const [failed, warn] = useState(false);
  const [attempt, retry] = useState(0);
  const [selected, cut] = useState(null);
  const [manual, hold] = useState(null);
  const locked = useRef(null);
  const subscribed = useRef(false);
  const main = players.find(p => p.roomId === selected)?.roomId ?? players[0]?.roomId ?? null;
  const entries = useMemo(() => Object.fromEntries(state.squad.map(s => [s.roomId, s])), [state]);
  const payload = JSON.stringify({
    rooms: players.length ? [...players.map(r => member(r)), ...pair.map(r => member(r, true))] : [],
    config: { teams, division },
  });
  const ready = players
    .filter(p => stats[p.roomId]?.ready)
    .map(p => p.roomId)
    .join(',');
  const report = useStable(() => {
    const ids = players.filter(p => controllers.current.get(p.roomId)?.state.ready).map(p => p.roomId);
    if (subscribed.current) events.reportReady(ids);
  });
  const change = useStable((id, snapshot) => {
    if (
      !locked.current &&
      id &&
      players.some(p => p.roomId === id) &&
      readyForCut(
        controllers.current.get(id),
        snapshot?.squad?.find(r => r.roomId === id),
      )
    )
      cut(id);
  });
  const accept = useStable(data => {
    if (!players.length || !data.enabled) return;
    update(prev => (prev.serverTime >= data.serverTime ? prev : presentSnapshot(prev, data)));
  });
  const onMessage = useStable(msg => {
    if (msg.type === 'connected') {
      connect(true);
      report();
    } else if (msg.type === 'disconnected') connect(false);
    else if (msg.type === 'director_state') {
      accept(msg.data);
      if (!msg.data.manual) change(msg.data.currentDirectedRoomId, msg.data);
    } else if (msg.type === 'director_switch' && !msg.withState) change(msg.roomId);
  });
  useEffect(() => {
    const close = events.onMessage(onMessage);
    if (events.connected) connect(true);
    const timer = setInterval(report, 700);
    return () => {
      clearInterval(timer);
      if (subscribed.current) {
        subscribed.current = false;
        events.reportReady([]);
        execute('squad', { rooms: [] }).catch(() => {});
      }
      close();
    };
  }, [onMessage, report]);
  useEffect(() => {
    if (!connected) return;
    const body = JSON.parse(payload);
    if (!body.rooms.length && !subscribed.current) return;
    let disposed = false,
      timeout;
    subscribed.current = !!body.rooms.length;
    if (!subscribed.current) {
      update(empty);
      events.reportReady([]);
    }
    execute('squad', body)
      .then(data => {
        if (disposed) return;
        warn(false);
        accept(data);
        report();
        if (locked.current && (!data.manual || data.currentDirectedRoomId !== locked.current)) {
          execute('manual-override', { roomId: locked.current }).catch(() => {});
        } else if (!locked.current && data.manual) {
          execute('resume').catch(() => {});
        }
      })
      .catch(() => {
        if (disposed) return;
        warn(true);
        timeout = setTimeout(() => retry(n => n + 1), 4200);
      });
    return () => {
      disposed = true;
      clearTimeout(timeout);
    };
  }, [payload, connected, attempt, accept, report]);
  useEffect(() => {
    report();
  }, [ready, report]);
  const resume = useStable(() => {
    locked.current = null;
    hold(null);
    execute('resume').catch(() => retry(n => n + 1));
  });
  const select = useStable(id => {
    if (!players.some(p => p.roomId === id) || !controllers.current.get(id)?.state.ready) return;
    locked.current = id;
    hold(id);
    cut(id);
    execute('manual-override', { roomId: id }).catch(() => retry(n => n + 1));
  });
  const fallbackId = standbyCamera(main, players, entries, stats);
  const activeReady = stats[main]?.ready;
  const activeStatus = stats[main]?.status;
  const failedTransport = activeStatus === 'playing' && !!stats[main]?.error;
  // Switch while the last healthy frames are still on screen. A transient
  // clock correction can wait longer than a confirmed transport failure.
  useEffect(() => {
    if (!main) {
      locked.current = null;
      hold(null);
      cut(null);
      return;
    }
    if (manual && manual !== main) resume();
    if (activeReady || !fallbackId) return;
    const id = fallbackId;
    const timer = setTimeout(
      () => {
        if (controllers.current.get(main)?.state.ready || !controllers.current.get(id)?.state.ready)
          return;
        if (locked.current) resume();
        cut(id);
      },
      failedTransport ? 200 : activeStatus === 'playing' ? 1250 : 420,
    );
    return () => clearTimeout(timer);
  }, [main, manual, activeReady, activeStatus, failedTransport, fallbackId, controllers, resume]);
  return { state, entries, main, manual, select, resume, connected: connected && !failed };
}
