import { getBiliHeaders } from './auth.mjs';
import { allowedSource } from '../media/biliSource.mjs';

import { parseRoomInput } from '../season/rooms.js';

export async function resolveRoom(input) {
  const id = parseRoomInput(input);
  if (!id) throw Error('请输入有效的 B 站直播间号或链接');
  const headers = await getBiliHeaders();
  const response = await fetch('https://api.live.bilibili.com/room/v1/Room/get_info?room_id=' + id, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(5500),
  });
  const { code, data } = await response.json();
  const roomId = Number(data?.room_id),
    uid = Number(data?.uid);
  if (
    code !== 0 ||
    !Number.isSafeInteger(roomId) ||
    roomId <= 0 ||
    !Number.isSafeInteger(uid) ||
    uid <= 0
  ) {
    throw Error('未找到直播间 ' + id + '，请检查房间号');
  }
  return { roomId, uid };
}

export async function getStreamInfo(roomId, qn = 10000) {
  const headers = await getBiliHeaders();
  const url =
    `https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo` +
    `?room_id=${roomId}&protocol=0,1&format=0,1,2&codec=0,1&qn=${qn}&platform=web&ptype=8&dolby=5&panorama=1`;

  const res = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(10000) }).then(
    r => r.json(),
  );
  if (res.code !== 0 || !res.data) {
    throw new Error(res.message || '获取直播流失败');
  }

  const liveStatus = Number(res.data.live_status);
  const realRoomId = Number(res.data.room_id || roomId);
  if (liveStatus !== 1) {
    return {
      roomId: realRoomId,
      liveStatus,
      currentQn: null,
      flvUrls: [],
      hlsUrls: [],
    };
  }

  const streams = res.data?.playurl_info?.playurl?.stream || [];
  const flvUrls = [];
  const hlsUrls = [];
  const hlsFmp4Urls = [];
  let currentQn = null;
  let hlsQn = null;

  const extractUrls = codecObj => {
    if (!codecObj) return [];
    const base = codecObj.base_url || '';
    return (codecObj.url_info || []).map(u => `${u.host}${base}${u.extra || ''}`).filter(allowedSource);
  };

  for (const s of streams) {
    if (s.protocol_name === 'http_stream') {
      const flvFmt = s.format?.find(f => f.format_name === 'flv');
      if (flvFmt) {
        const avc = flvFmt.codec?.find(c => c.codec_name === 'avc') || flvFmt.codec?.[0];
        if (avc) {
          currentQn = avc.current_qn || currentQn;
          flvUrls.push(...extractUrls(avc));
        }
      }
    } else if (s.protocol_name === 'http_hls') {
      const fmp4Fmt = s.format?.find(f => f.format_name === 'fmp4');
      const tsFmt = s.format?.find(f => f.format_name === 'ts');
      for (const fmt of [tsFmt, fmp4Fmt].filter(Boolean)) {
        const avc = fmt.codec?.find(c => c.codec_name === 'avc') || fmt.codec?.[0];
        if (avc) {
          hlsQn ??= avc.current_qn || null;
          const urls = extractUrls(avc);
          hlsUrls.push(...urls);
          if (fmt === fmp4Fmt && avc.codec_name === 'avc') hlsFmp4Urls.push(...urls);
        }
      }
    }
  }

  return {
    roomId: realRoomId,
    liveStatus,
    currentQn: currentQn ?? hlsQn,
    hlsQn,
    flvUrls,
    hlsUrls,
    hlsFmp4Urls,
  };
}
