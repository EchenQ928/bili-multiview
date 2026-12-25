import { useEffect, useState } from 'react';
import { request } from '../services/api.js';
import { useStable } from './useStable.js';

// Only the latest visible code may schedule another poll. A slow response
// must finish before the next poll starts, including after a network error.
export function useQrLogin(onLogin) {
  const [attempt, change] = useState(0);
  const [qr, update] = useState(null);
  const success = useStable(onLogin);
  const cancel = () => {
    change(0);
    update(null);
  };
  useEffect(() => {
    if (!attempt) return;
    const controller = new AbortController();
    const { signal } = controller;
    const read = path => request('bili-auth/' + path, null, 'GET', signal);
    let timer;
    async function begin() {
      let code;
      try {
        code = await read('qrcode');
        if (!code.qrDataUrl || !code.qrcodeKey) throw Error('二维码生成失败');
      } catch (e) {
        if (!signal.aborted) update({ error: true, message: e.message });
        return;
      }
      if (signal.aborted) return;
      const qrDataUrl = code.qrDataUrl;
      update({ qrDataUrl, message: '用哔哩哔哩 App 扫码，在手机上确认登录' });
      async function poll() {
        try {
          const result = await read('poll?key=' + encodeURIComponent(code.qrcodeKey));
          if (signal.aborted) return;
          if (result.state === 'ok') {
            cancel();
            success(result);
            return;
          }
          if (['error', 'expired'].includes(result.state)) {
            update({ error: true, message: result.message || '请重新生成二维码' });
            return;
          }
          update({ qrDataUrl, message: result.message });
        } catch {
          if (signal.aborted) return;
          update({ qrDataUrl, message: '网络暂时不可用，正在重试…' });
        }
        timer = setTimeout(poll, 2000);
      }
      timer = setTimeout(poll, 2000);
    }
    begin();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [attempt, success]);
  return {
    qr,
    cancel,
    start: () => {
      update({ message: '正在生成二维码…' });
      change(n => n + 1);
    },
  };
}
