import { useEffect, useState } from 'react';
import { TimedFeed } from '../services/TimedFeed.js';
import { danmakuClient as events } from '../services/danmakuClient.js';
import { useStable } from '../hooks/useStable.js';

export default function Chat({ players, main, entry, delaySec }) {
  const [feed] = useState(() => new TimedFeed());
  const [messages, show] = useState([]);
  const ids = players.map(p => p.roomId).join(',');
  const read = useStable(() => {
    if (document.hidden) return;
    const lines = feed.visible(main, entry, delaySec);
    show(old => (old.length === lines.length && old.every((v, i) => v === lines[i]) ? old : lines));
  });
  useEffect(() => {
    const close = events.onMessage(msg => feed.receive(msg));
    const timer = setInterval(read, 180);
    return () => {
      clearInterval(timer);
      events.syncRooms([]);
      close();
    };
  }, [feed, read]);
  useEffect(() => {
    events.syncRooms(ids ? ids.split(',').map(Number) : [], [main]);
    read();
  }, [ids, main, read]);
  return (
    <aside className="bubbles" aria-label="当前直播间弹幕">
      {messages
        .filter(m => m.roomId === main)
        .map(m => (
          <div key={m.key}>
            <strong>{m.user}</strong> {m.text}
          </div>
        ))}
    </aside>
  );
}
