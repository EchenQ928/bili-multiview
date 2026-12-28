import { useMemo } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronUp,
  Eye,
  Headphones,
  Maximize,
  MessageSquareText,
  Minimize,
  Radio,
  ScanLine,
  Shield,
  Swords,
  TvMinimal,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { clubName } from '../../server/season/catalog.js';
import { clubColor, nickname, live } from '../services/match.js';
import { teamGraphics, teamRole } from '../services/broadcast.js';
import { useStored } from '../hooks/useStored.js';
import { useDirector, delaySec, quality } from '../hooks/useDirector.js';
import { useStreamStats } from '../hooks/useStreamStats.js';
import { useAudioMix } from '../hooks/useAudioMix.js';
import { usePlayback } from '../hooks/usePlayback.js';
import { useControls } from '../hooks/useControls.js';
import { Badge, VoiceChoice } from './Teams.jsx';
import StreamTile from './StreamTile.jsx';
import Chat from './Chat.jsx';
import '../styles/watch.css';

const fallback = { syncTargetLagSec: delaySec };

function CameraMenu({ lineup, graphics, stats, main, select, entries }) {
  return (
    <section className="popup camera-menu" aria-label="选择选手视角">
      {lineup.sides.map(side => {
        const row = graphics.find(g => g.team === side.team);
        return (
          <div className="column" key={side.team}>
            <h3 style={{ '--club': clubColor(side.team) }}>
              {clubName(side.team)}
              {row?.role && <small>{row.role === 'attack' ? '进攻方' : '防守方'}</small>}
            </h3>
            {side.players.map(p => {
              const stat = stats[p.roomId];
              const data = row?.lineup.find(r => r.id === p.roomId);
              const current = p.roomId === main;
              const total =
                data && data.kills != null && data.deaths != null
                  ? data.kills + ' / ' + data.deaths
                  : null;
              return (
                <button
                  key={p.roomId}
                  className="row"
                  aria-pressed={current}
                  disabled={!stat?.ready}
                  title={
                    (stat?.platform || p.platform) === 'douyin'
                      ? p.alternate?.label
                        ? '抖音 · ' + p.alternate.label
                        : '抖音'
                      : undefined
                  }
                  onClick={() => select(p.roomId)}
                >
                  <span>{nickname(p.uname)}</span>
                  {current && <Check />}
                  {!current && data?.pov && <Eye aria-label="正在观战这位队友" />}
                  {!stat?.ready ? (
                    <small>{live(p) ? '连接中' : '未开播'}</small>
                  ) : entries[p.roomId]?.lateCamera ? (
                    <small title="延迟较高，可以手动查看">高延迟</small>
                  ) : (
                    total && (
                      <small
                        title={
                          row.partial
                            ? '本次观赛识别到的击杀 / 阵亡（部分回合）'
                            : '本次观赛识别到的击杀 / 阵亡'
                        }
                      >
                        {total}
                      </small>
                    )
                  )}
                </button>
              );
            })}
          </div>
        );
      })}
    </section>
  );
}

function OnAir({ person, division, role, manual, voice }) {
  return (
    <div className="on-air row" style={{ '--club': clubColor(person.team) }} key={person.roomId}>
      <Badge team={person.team} division={division} />
      <div>
        <span className="air-label row">
          {clubName(person.team)}
          {role && (
            <span className={'row ' + role}>
              {role === 'attack' ? <Swords /> : <Shield />}
              {role === 'attack' ? '进攻' : '防守'}
            </span>
          )}
          {manual && <span>锁定</span>}
        </span>
        <strong>{nickname(person.uname)}</strong>
      </div>
      {voice && (
        <span className="hearing row">
          <Headphones />
          {voice}
        </span>
      )}
    </div>
  );
}

function Waiting({ match, status }) {
  return (
    <div className="empty standby-card">
      <TvMinimal />
      <strong>
        {clubName(match.teamA)}
        {match.teamB && ' vs ' + clubName(match.teamB)}
      </strong>
      <p role="status">
        {status.stale
          ? '暂时无法获取开播信息，正在重试'
          : status.pending
            ? '正在连接直播间…'
            : '等待选手开播，开播后会自动播放'}
      </p>
      {status.stale && (
        <button className="secondary" onClick={status.refresh}>
          重新连接
        </button>
      )}
    </div>
  );
}

export default function Watch({ lineup, match, status, exit, onVoice }) {
  const { players, pair, sides } = lineup;
  const [chat, toggle] = useStored('chat', true);
  const { stats, controllers, register, update } = useStreamStats();
  const { entries, main, state, manual, select, resume, connected } = useDirector({
    lineup,
    controllers,
    stats,
  });
  const person = players.find(p => p.roomId === main);
  const coach = pair.find(p => p.team === person?.team);
  const audio = useAudioMix({ coach, main, pair, entries, delaySec, qn: quality });
  usePlayback({ main, controllers, entries, audio, ready: !!stats[main]?.ready });
  const controls = useControls({
    players,
    select,
    resume,
    toggleSound: audio.toggle,
    toggleChat: () => toggle(!chat),
  });
  const { root, menu, open, show, toggleMenu, full, fullscreen, notice } = controls;
  const voiceSides = sides.filter(side => side.coaches.length);
  const playing = stats[main]?.status === 'playing';
  const shown = controls.visible || !playing || audio.blocked;
  const voice = audio.coachActive && !audio.silent ? coach?.uname : null;
  const graphics = useMemo(
    () =>
      menu === 'cameras'
        ? teamGraphics(
            state,
            entries,
            main,
            sides.flatMap(s => s.players),
          )
        : [],
    [menu, state, entries, main, sides],
  );
  const selectRoom = id => {
    select(id);
    open(null);
    show();
  };
  return (
    <main
      ref={root}
      className={'watch ' + (shown ? 'shown' : 'quiet')}
      onPointerMove={show}
      onFocus={show}
      onPointerDown={show}
    >
      <div
        className="picture"
        onClick={() => {
          open(null);
          show();
        }}
        onDoubleClick={fullscreen}
      >
        {players.map(room => (
          <StreamTile
            key={room.roomId}
            room={room}
            visible={room.roomId === main}
            followVoice={room.roomId === main && !manual && !!voice && audio.track.state === 'playing'}
            qn={quality}
            entry={entries[room.roomId] || fallback}
            stat={stats[room.roomId]}
            register={register}
            update={update}
          />
        ))}
        {!main && <Waiting {...{ match, status }} />}
      </div>
      {playing && person && (
        <OnAir
          {...{ person, manual, voice }}
          division={match.division}
          role={teamRole(state.onAir?.side, person.team)}
        />
      )}
      {main && chat && (
        <Chat players={players} stats={stats} main={main} entry={entries[main]} delaySec={delaySec} />
      )}
      <div className="exit-area">
        <button className="exit row" onClick={exit}>
          <ArrowLeft />
          返回赛程
        </button>
      </div>
      {notice && <span className="notice">{notice}</span>}
      {main && (
        <div className="dock">
          {audio.blocked && (
            <button onClick={audio.unlock} className="unlock row">
              <Volume2 />
              点击开启声音
            </button>
          )}
          {menu === 'cameras' && (
            <CameraMenu {...{ lineup, graphics, stats, main, entries }} select={selectRoom} />
          )}
          {menu === 'voice' && (
            <section className="popup mic-menu" aria-label="语音选择">
              <h3>教练语音</h3>
              <div className="voices">
                {voiceSides.map(side => (
                  <VoiceChoice key={side.team} {...{ side, onVoice }} />
                ))}
              </div>
              <p role="status">
                {audio.silent ? '已静音' : voice ? '正在听 ' + voice : '正在听选手原声'}
              </p>
            </section>
          )}
          <div className="toolbar row">
            <button
              className={'auto row ' + (manual ? 'resume' : '')}
              onClick={() => {
                resume();
                open(null);
              }}
              title="恢复自动导播 (A)"
              disabled={!manual}
            >
              {manual ? <ScanLine /> : <Radio />}
              {manual ? '恢复自动' : connected ? '自动导播' : '连接中…'}
            </button>
            <button
              className="row camera"
              aria-expanded={menu === 'cameras'}
              onClick={() => toggleMenu('cameras')}
            >
              <TvMinimal />
              切换视角
              <ChevronUp />
            </button>
            <span className="spacer" />
            {voiceSides.length > 0 && (
              <button
                className="icon"
                aria-label="教练语音"
                aria-expanded={menu === 'voice'}
                title="教练语音"
                onClick={() => toggleMenu('voice')}
              >
                <Headphones />
              </button>
            )}
            <button
              className="icon"
              aria-label="弹幕"
              aria-pressed={chat}
              title="弹幕 (D)"
              onClick={() => toggle(!chat)}
            >
              <MessageSquareText />
            </button>
            <button
              className="icon"
              aria-label={audio.silent ? '取消静音' : '静音'}
              title="静音 (M)"
              onClick={audio.toggle}
            >
              {audio.silent ? <VolumeX /> : <Volume2 />}
            </button>
            <input
              type="range"
              min="0"
              max="1"
              step=".01"
              value={audio.silent ? 0 : audio.volume}
              aria-label="音量"
              onChange={e => audio.change(Number(e.target.value))}
            />
            <button
              className="icon"
              aria-label={full ? '退出全屏' : '全屏'}
              title="全屏 (F)"
              onClick={fullscreen}
            >
              {full ? <Minimize /> : <Maximize />}
            </button>
          </div>
        </div>
      )}
    </main>
  );
}
