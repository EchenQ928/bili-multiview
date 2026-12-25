import { useCallback, useEffect, useRef, useState } from 'react';

const visibleFields = ['status', 'ready', 'progress', 'error', 'limited', 'platform'];
const changed = (a, b) => visibleFields.some(field => a?.[field] !== b?.[field]);

export function useStreamStats() {
  const controllers = useRef(new Map());
  const pending = useRef(new Map());
  const [stats, set] = useState({});
  const update = useCallback((id, value) => pending.current.set(id, value), []);
  const register = useCallback(
    (id, ctrl) => {
      if (ctrl) controllers.current.set(id, ctrl);
      else controllers.current.delete(id);
      update(id, ctrl?.state);
    },
    [update],
  );
  useEffect(() => {
    const timer = setInterval(() => {
      if (!pending.current.size) return;
      const updates = pending.current;
      pending.current = new Map();
      set(old => {
        let next = old;
        for (const [id, value] of updates) {
          if (!changed(value, old[id])) continue;
          if (next === old) next = { ...old };
          if (value) next[id] = value;
          else delete next[id];
        }
        return next;
      });
    }, 150);
    const wake = () => {
      if (!document.hidden) for (const ctrl of controllers.current.values()) ctrl.wake();
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('pageshow', wake);
    window.addEventListener('online', wake);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('pageshow', wake);
      window.removeEventListener('online', wake);
    };
  }, []);
  return { controllers, stats, update, register };
}
