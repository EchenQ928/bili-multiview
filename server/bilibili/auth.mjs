import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { getConfig, saveConfig } from '../storage.mjs';

export const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14,
  39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59,
  6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

let revision = 0;
let authCache = {
  buvid3: '',
  buvid4: '',
  imgKey: '',
  subKey: '',
  uid: 0,
  uname: '',
  loggedIn: false,
  expiresAt: 0,
};

export function clearBiliAuthCache() {
  revision++;
  pendingSession = null;
  authCache.expiresAt = 0;
  authCache.uid = 0;
  authCache.uname = '';
  authCache.loggedIn = false;
}

let pendingSession;
export function ensureBiliSession(force = false) {
  if (!force && pendingSession) return pendingSession;
  const work = refreshSession(force).finally(() => {
    if (work === pendingSession) pendingSession = null;
  });
  pendingSession = work;
  return work;
}

async function refreshSession(force) {
  const version = revision;
  if (!force && authCache.buvid3 && authCache.imgKey && Date.now() < authCache.expiresAt) {
    return authCache;
  }

  const spiRes = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(6000),
    redirect: 'error',
  }).then(r => r.json());

  const buvid3 = spiRes?.data?.b_3 || authCache.buvid3 || `${crypto.randomUUID()}infoc`;
  const buvid4 = spiRes?.data?.b_4 || authCache.buvid4 || '';

  const cookie = buildCookieHeader(buvid3, buvid4);
  const navRes = await fetch('https://api.bilibili.com/x/web-interface/nav', {
    headers: {
      'User-Agent': UA,
      Referer: 'https://live.bilibili.com/',
      Cookie: cookie,
    },
    signal: AbortSignal.timeout(6000),
    redirect: 'error',
  }).then(r => r.json());

  const imgUrl = navRes?.data?.wbi_img?.img_url || '';
  const subUrl = navRes?.data?.wbi_img?.sub_url || '';
  const imgKey = imgUrl.split('/').pop()?.split('.')[0] || authCache.imgKey;
  const subKey = subUrl.split('/').pop()?.split('.')[0] || authCache.subKey;
  const loggedIn = Boolean(navRes?.data?.isLogin);
  const uid = loggedIn ? Number(navRes?.data?.mid || 0) : 0;
  const uname = loggedIn ? String(navRes?.data?.uname || '') : '';

  if (version !== revision) throw Error('登录状态已更新');
  authCache = {
    buvid3,
    buvid4,
    imgKey,
    subKey,
    uid,
    uname,
    loggedIn,
    expiresAt: Date.now() + 25 * 60 * 1000,
  };
  return authCache;
}

export async function getBiliLoginStatus(force = false) {
  if (!getConfig().sessdata) return { loggedIn: false, uname: '' };
  const s = await ensureBiliSession(force);
  return {
    loggedIn: Boolean(s.loggedIn),
    uid: s.uid || 0,
    uname: s.uname || '',
  };
}

export async function generateBiliQrCode() {
  const res = await fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', {
    headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
    signal: AbortSignal.timeout(6000),
    redirect: 'error',
  }).then(r => r.json());
  if (res.code !== 0 || !res.data?.url || !res.data?.qrcode_key) {
    throw new Error(res.message || '获取 B 站登录二维码失败');
  }
  const qrDataUrl = await QRCode.toDataURL(res.data.url, { width: 220, margin: 1 });
  return {
    qrcodeKey: res.data.qrcode_key,
    qrDataUrl,
  };
}

export async function pollBiliQrCode(qrcodeKey, valid) {
  const resp = await fetch(
    `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(qrcodeKey)}`,
    {
      headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
      signal: AbortSignal.timeout(6000),
      redirect: 'error',
    },
  );
  const json = await resp.json();
  const code = json?.data?.code;
  if (code === 86101) return { state: 'waiting', message: '请使用 B 站手机 App 扫码' };
  if (code === 86090) return { state: 'scanned', message: '已扫码，请在手机上确认登录' };
  if (code === 86038) return { state: 'expired', message: '二维码已过期，请重新生成' };
  if (code !== 0) return { state: 'error', message: json?.data?.message || '扫码状态异常' };

  // Extract SESSDATA from Set-Cookie headers or callback URL query params
  let sessdata = '';
  const setCookies = typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : [];
  for (const c of setCookies) {
    const m = c.match(/(?:^|;\s*)SESSDATA=([^;]+)/);
    if (m && m[1]) {
      sessdata = m[1];
      break;
    }
  }
  if (!sessdata && json?.data?.url) {
    try {
      const cbUrl = new URL(json.data.url);
      sessdata = cbUrl.searchParams.get('SESSDATA') || '';
    } catch {
      // ignore
    }
  }
  if (!sessdata) {
    return { state: 'error', message: '登录失败，请重试' };
  }

  if (!valid()) return { state: 'expired', message: '二维码已失效' };
  saveConfig({ sessdata });
  clearBiliAuthCache();
  const version = revision;
  const status = await getBiliLoginStatus(true).catch(() => ({ loggedIn: false, uname: '' }));
  if (version !== revision) return { state: 'expired', message: '登录状态已变更' };
  return {
    state: 'ok',
    message: status.loggedIn ? '登录成功，画质以实际可用档位为准' : '登录状态待确认',
    ...status,
  };
}

function buildCookieHeader(buvid3, buvid4) {
  const { sessdata } = getConfig();
  const parts = [];
  if (buvid3) parts.push(`buvid3=${buvid3}`);
  if (buvid4) parts.push(`buvid4=${buvid4}`);
  if (sessdata) parts.push(`SESSDATA=${sessdata}`);
  return parts.join('; ');
}

export async function getBiliHeaders() {
  const session = await ensureBiliSession();
  return {
    'User-Agent': UA,
    Referer: 'https://live.bilibili.com/',
    Origin: 'https://live.bilibili.com',
    Cookie: buildCookieHeader(session.buvid3, session.buvid4),
  };
}

export function signWbi(params, imgKey, subKey) {
  const raw = imgKey + subKey;
  const mixinKey = MIXIN_KEY_ENC_TAB.map(i => raw[i] || '')
    .join('')
    .slice(0, 32);
  const signed = { ...params, wts: Math.round(Date.now() / 1000) };
  const query = Object.keys(signed)
    .sort()
    .map(k => {
      const val = String(signed[k]).replace(/[!'()*]/g, '');
      return `${encodeURIComponent(k)}=${encodeURIComponent(val)}`;
    })
    .join('&');
  const wRid = crypto
    .createHash('md5')
    .update(query + mixinKey)
    .digest('hex');
  return `${query}&w_rid=${wRid}`;
}
