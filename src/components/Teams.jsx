import { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { clubName, teamBadge } from '../../server/season/catalog.js';
import { clubColor, live } from '../services/match.js';

// A local crest keeps team identity visible during the first download
// and when an external image server is unavailable.
function Crest({ team }) {
  const name = clubName(team);
  const initials = /^[A-Za-z]{2,3}$/.test(name) ? name.toUpperCase() : name.slice(0, 1);
  return (
    <svg className="crest" viewBox="0 0 100 100" style={{ color: clubColor(team) }}>
      <path fill="currentColor" d="M50 5 91 17 84 63 50 96 16 63 9 17Z" />
      <path fill="#151b25" d="M50 9 87 20 80 61 50 90 20 61 13 20Z" />
      <path fill="currentColor" opacity=".25" d="M50 14 82 23 77 57 50 84Z" />
      <path fill="currentColor" d="m34 65 16 6 16-6-16 15Z" />
      <text
        x="50"
        y="57"
        fill="#fff"
        textAnchor="middle"
        fontSize={initials.length > 1 ? 26 : 35}
        fontWeight="900"
      >
        {initials}
      </text>
    </svg>
  );
}

export function Badge({ team, division }) {
  const [missing, set] = useState(null);
  const badge = teamBadge(team, division);
  const src = badge?.src;
  // A newly installed viewer may open while the local cache is filling.
  // Leave the crest in place until a complete badge is available.
  useEffect(() => {
    if (!src || missing !== src) return;
    const schedule = [3000, 12000, 36000, 68000];
    let next = 0,
      timeout;
    const probe = new Image();
    const retry = () => {
      if (next < schedule.length)
        timeout = setTimeout(() => {
          probe.src = src;
        }, schedule[next++]);
    };
    probe.onload = () => set(null);
    probe.onerror = retry;
    retry();
    return () => {
      clearTimeout(timeout);
      probe.onload = probe.onerror = null;
    };
  }, [src, missing]);
  return (
    <span className="badge" aria-hidden="true">
      {badge && missing !== badge.src ? (
        <img alt="" src={badge.src} onError={() => set(badge.src)} />
      ) : (
        <Crest team={team} />
      )}
    </span>
  );
}

export function VoiceChoice({ side, onVoice }) {
  const { team, voice, coaches, voiceKey } = side;
  return (
    <label className="voice">
      <span className="voice-team">
        <i style={{ background: clubColor(team) }} />
        {clubName(team)}
      </span>
      <span className="voice-select">
        <select
          aria-label={clubName(team) + ' 的语音'}
          value={voice?.roomId || 0}
          onChange={e => onVoice(voiceKey, Number(e.target.value))}
        >
          {coaches.map(person => (
            <option key={person.roomId} value={person.roomId}>
              {person.uname}
              {live(person) ? ' · 直播中' : ''}
            </option>
          ))}
          <option value={0}>选手原声</option>
        </select>
        <ChevronDown />
      </span>
    </label>
  );
}
