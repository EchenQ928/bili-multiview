import { useEffect } from 'react';
import { audioVideoSkew } from '../audio/mix.js';
import { coachBus } from '../audio/CoachBus.js';
import { danmakuClient as events } from '../services/danmakuClient.js';
import { keepProgramVisible } from '../media/wakeLock.js';
import { useStable } from './useStable.js';

// Only send bounded counters for the active track. No per-frame React state.
export function usePlayback({ main, controllers, entries, audio }) {
  const sample = useStable(() => {
    const player = controllers.current.get(main);
    if (!player) return;
    const stat = player.state;
    const active = !document.hidden && !audio.silent && audio.coachActive && stat.ready;
    const av = active ? audioVideoSkew(player.position(), coachBus.position(), main, entries) : null;
    audio.presentation.update({ at: Date.now(), active, skew: stat.calibrated ? stat.skew : null, av });
    const bus = coachBus.selected;
    events.send({
      type: 'playback_metrics',
      main,
      sound: audio.track.id,
      silent: audio.silent,
      hidden: document.hidden,
      ready: stat.ready ? 1 : 0,
      stalls: stat.stalls,
      fps: stat.fps,
      dropped: stat.dropped,
      gaps: bus.gapCount + (bus.active?.gaps || 0),
    });
  });
  useEffect(() => {
    const timer = setInterval(sample, 1000);
    document.addEventListener('visibilitychange', sample);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', sample);
    };
  }, [sample]);
  const playing = !!main;
  useEffect(() => (playing ? keepProgramVisible() : undefined), [playing]);
}
