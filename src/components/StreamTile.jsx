import { useEffect, useLayoutEffect, useRef } from 'react';
import { Loader, TvMinimal } from 'lucide-react';
import { StreamController } from '../media/StreamController.js';

const playStatus = {
  loading: '连接直播间',
  offline: '等待开播',
  retry: '正在重连',
  warming: '正在同步画面',
  buffering: '缓冲中',
  playing: '播放中',
};
// Every live POV owns exactly one media element. Program cuts only change
// stacking, layout and mute gates. Decoder lifetime is independent of focus.
export default function StreamTile({ room, visible, entry, qn, register, update, stat, followVoice }) {
  const ref = useRef(null);
  const options = useRef({});
  const id = room.roomId;
  useLayoutEffect(() => {
    options.current = { visible, entry, audible: visible && !followVoice, qn, followVoice };
  });
  useEffect(() => {
    const el = ref.current;
    el.defaultMuted = true;
    el.muted = true;
    el.volume = 0;
    const ctrl = new StreamController(el, id, options, patch => update(id, patch));
    register(id, ctrl);
    return () => {
      register(id, null);
      ctrl.destroy();
    };
  }, [id, qn, register, update]);
  const status = stat?.status || 'loading';
  const waiting = ['loading', 'offline', 'retry', 'warming'].includes(status);
  return (
    <div
      className={visible ? 'video-tile program' : 'video-tile standby'}
      aria-hidden={!visible}
      data-room={id}
    >
      <video
        ref={ref}
        playsInline
        muted
        disablePictureInPicture
        preload="auto"
        aria-label={room.uname + ' 的视角'}
      />
      {visible && waiting && (
        <div className="buffer-cover">
          {status === 'offline' ? <TvMinimal size={29} /> : <Loader size={26} className="spin" />}
          <strong>{room.uname}</strong>
          <small>
            {playStatus[status]}
            {status === 'warming' && ' · ' + (stat?.progress || 0) + '%'}
          </small>
          {status === 'warming' && (
            <div className="progress">
              <i style={{ width: (stat?.progress || 0) + '%' }} />
            </div>
          )}
          {status === 'retry' && <small>{stat?.error || '正在重新连接'}</small>}
        </div>
      )}
      {visible && status === 'buffering' && (
        <span className="buffer-dot">
          <Loader size={19} className="spin" />
        </span>
      )}
    </div>
  );
}
