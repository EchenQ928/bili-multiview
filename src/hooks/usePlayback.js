import { useEffect, useState } from 'react';
import { PresentedFrames, videoSkew } from '../media/PresentedFrames.js';
import { audioVideoSkew } from '../audio/mix.js';
import { coachBus } from '../audio/CoachBus.js';
import { danmakuClient as events } from '../services/danmakuClient.js';
import { keepProgramVisible } from '../media/wakeLock.js';
import { useStable } from './useStable.js';

// Only send bounded counters for the active track. No per-frame React state.
export function usePlayback({ main, controllers, entries, audio, ready }) {
  const [presented] = useState(() => new PresentedFrames());
  useEffect(() => {
    if (!main || !ready) return;
    return presented.watch(controllers.current.get(main));
  }, [main, controllers, ready, presented]);
  const sample = useStable(() => {
    const player = controllers.current.get(main);
    if (!player) return;
    const stat = player.state;
    const active = !document.hidden && !audio.silent && audio.coachActive && stat.ready;
    const picture = active ? presented.position(player) : null;
    const at = Date.now();
    const av = picture ? audioVideoSkew(picture, coachBus.position(), main, entries) : null;
    audio.presentation.update({ at, active, skew: videoSkew(picture, entries[main], at), av });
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
