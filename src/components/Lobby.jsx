import { useEffect, useState, useRef } from 'react';
import {
  ArrowLeftRight,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  Headphones,
  Play,
  Radio,
} from 'lucide-react';
import { clubName, dayText, timeText } from '../../server/season/catalog.js';
import { nickname, clubColor, live } from '../services/match.js';
import Account from './Account.jsx';
import ChooseTeams from './ChooseTeams.jsx';
import { Badge, VoiceChoice } from './Teams.jsx';
import '../styles/lobby.css';

function Opponent({ team, division }) {
  return (
    <span className="opponent">
      <Badge {...{ team, division }} />
      {clubName(team)}
    </span>
  );
}

function Schedule({ calendar, choose, custom }) {
  const { current, list, prev, next } = calendar;
  const listRef = useRef(null);
  useEffect(() => {
    const root = listRef.current;
    const card = root.querySelector('[aria-pressed=true]');
    if (!card || root.scrollWidth <= root.clientWidth) return;
    const delta = card.getBoundingClientRect().left - root.getBoundingClientRect().left;
    if (delta < 0 || delta + card.clientWidth > root.clientWidth) {
      root.scrollLeft += delta - (root.clientWidth - card.clientWidth) / 2;
    }
  }, [current.id, custom]);
  return (
    <section className="schedule" aria-label="赛事日程">
      <div className="date row between">
        <button
          className="icon"
          aria-label="上一个比赛日"
          disabled={!prev}
          onClick={() => choose(prev.id)}
        >
          <ChevronLeft />
        </button>
        <strong className="row">
          <CalendarDays />
          {dayText(current.start)}
        </strong>
        <button
          className="icon"
          aria-label="下一个比赛日"
          disabled={!next}
          onClick={() => choose(next.id)}
        >
          <ChevronRight />
        </button>
      </div>
      <div className="games" ref={listRef}>
        {list.map(game => {
          const active = game.id === current.id && !custom;
          return (
            <button key={game.id} aria-pressed={active} onClick={() => choose(game.id)} className="game">
              <span className="game-head row">
                <time>{timeText(game.start)}</time>
                <span>{game.division}组</span>
                {game.status === 2 && (
                  <span className="live">
                    <Radio />
                    进行中
                  </span>
                )}
                {game.status === 3 && <span>已结束</span>}
                {active && <Check className="selected" />}
              </span>
              <span className="game-teams">
                <Opponent team={game.teamA} division={game.division} />
                <em>VS</em>
                <Opponent team={game.teamB} division={game.division} />
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function Stage({ match, lineup }) {
  const { division, start, status, stage } = match;
  return (
    <section className="stage" aria-label="当前对阵">
      <div className="stage-meta row">
        <span>{stage || '自选对阵'}</span>
        {!match.rooms && <span>{division}组</span>}
        {start && <time>{timeText(start)}</time>}
        {status === 2 && <span className="live">进行中</span>}
      </div>
      <div className="versus">
        {lineup.sides.map(({ team, players }, index) => (
          <div key={team} className="team" style={{ '--club': clubColor(team) }}>
            {index === 1 && (
              <em className="vs" aria-hidden="true">
                VS
              </em>
            )}
            <Badge {...{ team, division }} />
            <h2>{clubName(team)}</h2>
            {match.rooms && (
              <span className="room-names" title={players.map(p => p.uname).join('、')}>
                {players.map(p => nickname(p.uname)).join('、')}
              </span>
            )}
            <span className={'members' + (players.some(live) ? ' online' : '')}>
              {players.filter(live).length} / {players.length} 人开播
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

export default function Lobby({
  calendar,
  choose,
  custom,
  adjust,
  match,
  lineup,
  onVoice,
  status,
  start,
}) {
  const [dialog, show] = useState(false);
  const waiting = !lineup.players.length;
  const voiceSides = lineup.sides.filter(side => side.coaches.length);
  const voiceOffline = lineup.sides.some(s => s.voice && !live(s.voice));
  const message = status.stale
    ? '开播信息暂时不可用'
    : status.pending
      ? '正在查看开播情况…'
      : match.status === 3
        ? '本场已结束，进入后将播放选手当前的直播'
        : waiting
          ? '可以提前进入，选手开播后自动接入'
          : !lineup.sides.some(s => s.voice)
            ? '自动切换视角，播放选手原声'
            : voiceOffline
              ? '教练未开播时，自动播放选手原声'
              : '切换队伍时，语音跟随当前视角';
  return (
    <div className="lobby">
      <header className="top">
        <div className="wrap row between">
          <div className="brand row">
            <img alt="" src="/mark.svg" width="34" height="34" />
            瓦哩观赛台<small>全自动导播</small>
          </div>
          <Account refresh={status.refresh} />
        </div>
      </header>
      <main className="wrap home">
        <div className="title row between">
          <h1>
            师徒杯 <i>S4</i>
          </h1>
          <button className="secondary row" onClick={() => show(true)}>
            <ArrowLeftRight />
            自选对阵
          </button>
        </div>
        <div className="layout">
          <Schedule {...{ calendar, choose, custom }} />
          <div className="match">
            <Stage {...{ match, lineup }} />
            <div className="prepare">
              {voiceSides.length > 0 && (
                <>
                  <h3 className="row">
                    <Headphones />
                    教练语音
                  </h3>
                  <div className="voices">
                    {voiceSides.map(side => (
                      <VoiceChoice key={side.team} {...{ side, onVoice }} />
                    ))}
                  </div>
                </>
              )}
              <p role="status">
                {message}
                {status.stale && (
                  <button onClick={status.refresh} className="text-action">
                    重试
                  </button>
                )}
              </p>
              <button className="primary wide" onClick={start}>
                <Play fill="currentColor" />
                开始观赛
              </button>
            </div>
          </div>
        </div>
      </main>
      {dialog && (
        <ChooseTeams
          match={match}
          close={() => show(false)}
          apply={data => {
            adjust(data);
            show(false);
          }}
        />
      )}
    </div>
  );
}
