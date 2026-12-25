import { lazy, Suspense, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { useRoster } from './hooks/useRoster.js';
import { useStored } from './hooks/useStored.js';
import { unlockSound } from './hooks/useAudioMix.js';
import { lineups, scheduleSelection } from './services/match.js';
import Lobby from './components/Lobby.jsx';

const Watch = lazy(() => import('./components/Watch.jsx'));

export default function App() {
  const [watching, watch] = useState(null);
  const [selected, choose] = useState(null);
  const [custom, adjust] = useState(null);
  const [choices, save] = useStored('voices', {});
  const [temporary, remember] = useState({});
  const { members, schedule, ...status } = useRoster(!!watching, custom?.rooms ? custom : null);
  const calendar = scheduleSelection(schedule.fixtures, selected);
  const match = watching ?? custom ?? calendar.current;
  const lineup = lineups(match, members, match.rooms ? temporary : choices);
  const onVoice = (key, id) =>
    match.rooms ? remember({ ...temporary, [key]: id }) : save({ ...choices, [key]: id });
  const start = () => {
    unlockSound();
    watch(match);
  };
  if (watching) {
    return (
      <Suspense
        fallback={
          <main className="empty" role="status">
            <LoaderCircle className="spin" />
            正在打开观赛台
          </main>
        }
      >
        <Watch {...{ match, lineup, onVoice, status }} exit={() => watch(null)} />
      </Suspense>
    );
  }
  return (
    <Lobby
      {...{ match, lineup, onVoice, status, start, calendar, custom }}
      adjust={data => {
        remember({});
        adjust(data);
      }}
      choose={id => {
        choose(id);
        adjust(null);
      }}
    />
  );
}
