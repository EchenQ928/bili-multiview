import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight } from 'lucide-react';
import { divisions } from '../../server/season/catalog.js';
import { customDivision, customTeams, parseSelection, roomFields } from '../../server/season/rooms.js';
import { clubs } from '../services/match.js';
import { request } from '../services/api.js';
import Dialog from './Dialog.jsx';

function RoomForm({ match, apply }) {
  const [busy, working] = useState(false);
  const [error, warn] = useState('');
  const current = useRef(null);
  const initial = match.rooms || {};
  useEffect(() => () => current.current?.abort(), []);
  async function submit(event) {
    event.preventDefault();
    if (current.current) return;
    const ctrl = new AbortController();
    current.current = ctrl;
    const form = new FormData(event.currentTarget);
    warn('');
    working(true);
    try {
      const fields = roomFields(parseSelection(Object.fromEntries(form)));
      const { allMembers } = await request('rooms', fields, 'POST', ctrl.signal);
      if (ctrl.signal.aborted) return;
      apply({
        teamA: customTeams[0],
        teamB: fields.players1 ? customTeams[1] : '',
        division: customDivision,
        rooms: roomFields(allMembers),
        initial: allMembers,
      });
    } catch (e) {
      if (ctrl.signal.aborted) return;
      warn(
        e.name === 'TimeoutError' || e.name === 'TypeError' ? '连接超时，请检查网络后重试' : e.message,
      );
      working(false);
      current.current = null;
    }
  }
  return (
    <form className="enter-rooms" onSubmit={submit}>
      <p>粘贴 B 站房间号或直播链接，多个用空格隔开。每队最多 5 位选手。</p>
      {customTeams.map((team, i) => (
        <label key={team}>
          {team} 选手{i === 1 ? '（选填）' : ''}
          <textarea
            name={'players' + i}
            defaultValue={initial['players' + i]}
            rows="2"
            readOnly={busy}
            maxLength={2500}
            required={!i}
            placeholder={i ? '只看一队时留空' : '例如 1234 5678'}
          />
        </label>
      ))}
      <details open={!!(initial.coach0 || initial.coach1)}>
        <summary>添加教练语音（选填）</summary>
        {customTeams.map((team, i) => (
          <label key={team}>
            {team} 教练
            <input
              name={'coach' + i}
              defaultValue={initial['coach' + i]}
              placeholder="教练房间号或链接"
              maxLength={1024}
              readOnly={busy}
            />
          </label>
        ))}
      </details>
      {error && <p role="alert">{error}</p>}
      <button className="primary wide" type="submit" disabled={busy}>
        {busy ? '正在确认直播间…' : '确认直播间'}
      </button>
    </form>
  );
}

function Presets({ match, apply, more }) {
  if (match.rooms) match = { division: divisions[0], teamA: clubs[0].id, teamB: clubs[1].id };
  const [division, group] = useState(match.division);
  const [a, left] = useState(match.teamA);
  const [b, right] = useState(match.teamB);
  return (
    <>
      <div className="segments">
        {divisions.map(d => (
          <button key={d} onClick={() => group(d)} aria-pressed={division === d}>
            {d}组
          </button>
        ))}
      </div>
      <div className="select-teams">
        <label>
          第一队
          <select
            value={a}
            onChange={e => {
              const next = e.target.value;
              if (next === b) right(a);
              left(next);
            }}
          >
            {clubs.map(t => (
              <option key={t.id} value={t.id}>
                {t.shortName}
              </option>
            ))}
          </select>
        </label>
        <em>VS</em>
        <label>
          第二队
          <select value={b} onChange={e => right(e.target.value)}>
            {clubs
              .filter(t => t.id !== a)
              .map(t => (
                <option key={t.id} value={t.id}>
                  {t.shortName}
                </option>
              ))}
            <option value="">只看第一队</option>
          </select>
        </label>
      </div>
      <button className="primary wide" onClick={() => apply({ teamA: a, teamB: b, division })}>
        选好队伍
      </button>
      <button className="row custom-entry" onClick={more}>
        使用其他 B 站直播间
        <ChevronRight />
      </button>
    </>
  );
}

export default function ChooseTeams({ match, close, apply }) {
  const [rooms, enter] = useState(Boolean(match.rooms));
  return (
    <Dialog title={rooms ? '选择直播间' : '自选对阵'} close={close}>
      {rooms ? (
        <>
          <RoomForm {...{ match, apply }} />
          <button className="row custom-entry" onClick={() => enter(false)}>
            <ArrowLeft />
            返回师徒杯队伍
          </button>
        </>
      ) : (
        <Presets {...{ match, apply }} more={() => enter(true)} />
      )}
    </Dialog>
  );
}
