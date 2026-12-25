import {
  clearBiliAuthCache,
  generateBiliQrCode,
  getBiliLoginStatus,
  pollBiliQrCode,
} from '../bilibili/auth.mjs';
import { createRoomReader } from '../season/custom.mjs';
import { readRoster } from '../season/roster.mjs';
import { saveConfig } from '../storage.mjs';
import { readSchedule } from '../season/schedule.mjs';

export function installPlatform(app, { pool, chat, alternate, tickets }) {
  const send = (res, data) => res.json({ ok: true, data });
  const refresh = () => {
    tickets.clear();
    pool.invalidateAuth();
    chat.reconnectAll();
  };
  const pending = new Map();
  app.get('/api/tournament/s4/schedule', async (_req, res) => send(res, await readSchedule()));
  app.get('/api/tournament/s4', async (req, res) => {
    const force = req.query.force === '1';
    send(res, await alternate.roster(await readRoster(force), force));
  });
  const readRooms = createRoomReader();
  app.post('/api/rooms', async (req, res) => {
    const data = await readRooms(req.body);
    data.allMembers = await Promise.all(data.allMembers.map(m => alternate.decorate(m)));
    send(res, data);
  });
  app.get('/api/bili-auth/status', async (req, res) => {
    send(res, await getBiliLoginStatus(req.query.force === '1'));
  });
  app.get('/api/bili-auth/qrcode', async (_req, res) => {
    const qr = await generateBiliQrCode();
    while (pending.size >= 4) pending.delete(pending.keys().next().value);
    pending.set(qr.qrcodeKey, Date.now() + 180000);
    send(res, qr);
  });
  app.get('/api/bili-auth/poll', async (req, res) => {
    const key = req.query.key;
    if (!pending.has(key) || pending.get(key) < Date.now()) {
      pending.delete(key);
      return send(res, { state: 'expired', message: '二维码已失效，请重新扫码' });
    }
    const data = await pollBiliQrCode(key, () => !res.destroyed && pending.get(key) > Date.now());
    if (data.state === 'ok') {
      pending.clear();
      refresh();
    }
    send(res, data);
  });
  app.post('/api/bili-auth/logout', (_req, res) => {
    pending.clear();
    saveConfig({ sessdata: '' });
    clearBiliAuthCache();
    refresh();
    send(res, { loggedIn: false, uid: 0, uname: '' });
  });
}
