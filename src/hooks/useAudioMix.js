import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { audioEngine } from '../audio/AudioEngine.js';
import { coachBus } from '../audio/CoachBus.js';
import { syncOutputMute } from '../audio/ProgramOutput.js';
import { PresentationDelay } from '../audio/PresentationDelay.js';
import { mixPlan } from '../audio/mix.js';
import { useStored } from './useStored.js';

export function unlockSound() {
  coachBus.unlock();
  audioEngine.retry();
}

export function useAudioMix({ coach, main, pair, entries, delaySec, qn }) {
  const [volume, save] = useStored('volume', 0.85);
  const [muted, mute] = useState(false);
  const [blocked, mark] = useState([]);
  const [track, observe] = useState({ id: null, state: 'off' });
  const [presentation] = useState(() => new PresentationDelay());
  const selection = useRef(null);
  const fallback = !coach && blocked.includes(main);
  const wanted = coach?.roomId ?? (fallback ? main : null);
  const apply = useCallback(active => {
    if (!selection.current) return;
    const next = mixPlan({ ...selection.current, active });
    if (!next.volume) {
      coachBus.setVolume(0);
      if (!next.silent) syncOutputMute(coachBus.ctx);
    }
    audioEngine.applyMix(next.native, next.master, next.silent);
    if (next.volume) coachBus.setVolume(next.volume);
  }, []);
  useLayoutEffect(() => {
    coachBus.mount();
    audioEngine.onBlocked = (isBlocked, id) => {
      if (id) mark(prev => (prev.includes(id) ? prev : [...prev, id]));
    };
    coachBus.onChange = status => {
      apply(status.id);
      observe(prev =>
        prev.id === status.id && prev.state === status.state
          ? prev
          : { id: status.id, state: status.state },
      );
    };
    const timer = setInterval(() => {
      const s = selection.current;
      if (s) coachBus.pump(s.delay, Date.now(), s.offsets);
    }, 55);
    return () => {
      clearInterval(timer);
      selection.current = null;
      audioEngine.onBlocked = null;
      coachBus.onChange = null;
      audioEngine.applyMix({}, 0, true);
      coachBus.stop();
    };
  }, [apply]);
  useLayoutEffect(() => {
    const warm = main && !fallback ? pair.map(c => c.roomId) : [];
    const lag = id =>
      Math.max(
        700,
        (entries[id]?.syncTargetLagSec ?? delaySec) * 1000 + (fallback ? 0 : presentation.ms),
      );
    const offsets = Object.fromEntries(warm.map(id => [id, lag(id)]));
    selection.current = { main, wanted, muted, volume, delay: lag(wanted), offsets };
    coachBus.normalize = !fallback;
    coachBus.select(wanted, fallback ? qn : 80, fallback ? 'player' : 'coach', warm);
    apply(coachBus.audibleId);
  });
  useLayoutEffect(() => {
    const s = selection.current;
    if (document.hidden && s) coachBus.refill(s.delay, s.offsets);
  }, [entries]);
  const silent = muted || !volume;
  const toggle = () => {
    if (silent) {
      unlockSound();
      if (!volume) save(0.85);
      mute(false);
      mark([]);
    } else mute(true);
  };
  const change = next => {
    if (silent && next) unlockSound();
    mute(false);
    save(next);
  };
  const unlock = () => {
    mark([]);
    unlockSound();
  };
  return {
    volume,
    silent,
    toggle,
    change,
    unlock,
    track,
    presentation,
    coachActive: !!coach && track.id === coach.roomId,
    blocked: !silent && (track.state === 'blocked' || (fallback && track.id !== main)),
  };
}
