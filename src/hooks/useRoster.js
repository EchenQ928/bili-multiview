import { useEffect, useState } from 'react';
import { request } from '../services/api.js';
import { localSchedule } from '../../server/season/catalog.js';
import { defaultRoster, mergeRoster } from '../services/match.js';

export function useRoster(watching, custom) {
  const [standard, setMembers] = useState(defaultRoster);
  const [personal, setPersonal] = useState(null);
  const members = custom ? (personal?.match === custom ? personal.members : custom.initial) : standard;
  const [stale, warn] = useState(false);
  const [pending, loading] = useState(true);
  const [attempt, change] = useState(0);
  const [schedule, setSchedule] = useState(localSchedule);
  useEffect(() => {
    const ctrl = new AbortController();
    let timer;
    const read = async () => {
      try {
        const result = await request('tournament/s4/schedule', null, 'GET', ctrl.signal);
        if (result?.fixtures?.length && !ctrl.signal.aborted) setSchedule(result);
      } catch {
        /* The bundled schedule remains available offline. */
      }
      if (!ctrl.signal.aborted) timer = setTimeout(read, 180000);
    };
    if (!watching) read();
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [watching]);
  useEffect(() => {
    const ctrl = new AbortController();
    let timer;
    const read = async (force = false) => {
      try {
        const data = custom
          ? await request('rooms', custom.rooms, 'POST', ctrl.signal)
          : await request('tournament/s4' + (force ? '?force=1' : ''), null, 'GET', ctrl.signal);
        if (ctrl.signal.aborted) return;
        if (!data.stale) {
          if (custom)
            setPersonal(prev => ({
              match: custom,
              members: mergeRoster(
                prev?.match === custom ? prev.members : custom.initial,
                data.allMembers,
                watching,
              ),
            }));
          else setMembers(prev => mergeRoster(prev, data.allMembers, watching));
        }
        warn(!!data.stale);
      } catch {
        if (!ctrl.signal.aborted) warn(true);
      }
      if (!ctrl.signal.aborted) {
        loading(false);
        timer = setTimeout(read, watching ? 22500 : 40000);
      }
    };
    read(attempt > 0);
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [attempt, watching, custom]);
  return { members, schedule, stale, pending, refresh: () => change(n => n + 1) };
}
