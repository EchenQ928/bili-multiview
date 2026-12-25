import { getBiliHeaders, ensureBiliSession, signWbi } from './auth.mjs';

// The public room timeline is independent of the real-time chat connection.
export async function getRoomMessages(roomId) {
  const headers = await getBiliHeaders();
  const url = 'https://api.live.bilibili.com/xlive/web-room/v1/dM/gethistory?roomid=' + roomId;
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('近期弹幕暂不可用');
  const res = await response.json();
  if (res.code !== 0 || !Array.isArray(res.data?.room)) throw new Error('近期弹幕暂不可用');
  return res.data.room;
}

export async function getDanmuInfo(roomId) {
  const session = await ensureBiliSession();
  const headers = await getBiliHeaders();
  const query = signWbi({ id: roomId, type: 0 }, session.imgKey, session.subKey);
  const res = await fetch(
    `https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?${query}`,
    { headers, signal: AbortSignal.timeout(10000) },
  ).then(r => r.json());

  if (res.code !== 0 || !res.data) {
    throw Object.assign(new Error(res.message || '获取弹幕服务器信息失败'), { code: res.code });
  }

  return {
    token: res.data.token || '',
    hostList: res.data.host_list || [],
    buvid3: session.buvid3,
    uid: session.uid || 0,
  };
}
