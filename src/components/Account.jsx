import { useEffect, useState } from 'react';
import { CircleUserRound, LoaderCircle, QrCode } from 'lucide-react';
import { request } from '../services/api.js';
import { useQrLogin } from '../hooks/useQrLogin.js';
import Dialog from './Dialog.jsx';

export default function Account({ refresh }) {
  const [account, set] = useState(null);
  const [open, show] = useState(false);
  const [issue, warn] = useState('');
  const qr = useQrLogin(data => {
    set(data);
    show(false);
    refresh();
  });
  useEffect(() => {
    const ctrl = new AbortController();
    request('bili-auth/status', null, 'GET', ctrl.signal)
      .then(set)
      .catch(() => {});
    return () => ctrl.abort();
  }, []);
  const loggedIn = account?.loggedIn;
  const close = () => {
    qr.cancel();
    show(false);
    warn('');
  };
  const logout = async () => {
    try {
      set(await request('bili-auth/logout', {}));
      close();
      refresh();
    } catch {
      warn('退出登录失败，请稍后重试');
    }
  };
  return (
    <>
      <button
        className="account row"
        onClick={() => {
          show(true);
          if (!loggedIn) qr.start();
        }}
      >
        {loggedIn ? <CircleUserRound /> : <QrCode />}
        <span>{loggedIn ? account.uname || '已登录' : 'B 站登录'}</span>
      </button>
      {open && (
        <Dialog title={loggedIn ? '当前账号' : '扫码登录 B 站'} close={close}>
          {loggedIn ? (
            <>
              <p>{account.uname} 已登录。关闭本机服务后登录状态会自动清除。</p>
              {issue && <p role="alert">{issue}</p>}
              <button className="secondary wide" onClick={logout}>
                退出登录
              </button>
            </>
          ) : (
            <>
              <div className="qr">
                {qr.qr?.qrDataUrl ? (
                  <img alt="哔哩哔哩登录二维码" src={qr.qr.qrDataUrl} />
                ) : qr.qr?.error ? (
                  <button className="secondary" onClick={qr.start}>
                    重新生成
                  </button>
                ) : (
                  <LoaderCircle className="spin" />
                )}
              </div>
              <p role="status">{qr.qr?.message}</p>
              <small>登录可获取账号支持的清晰度。登录信息只保留在本机服务运行期间。</small>
            </>
          )}
        </Dialog>
      )}
    </>
  );
}
