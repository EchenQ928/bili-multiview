import { HlsTickets } from './media/hlsTickets.mjs';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { PROJECT_ROOT } from './storage.mjs';
import { RelayPool } from './media/relay.mjs';
import { DanmakuHub } from './danmaku.mjs';
import { DirectorHub } from './director.mjs';
import { DirectorDisplay } from './director/display.mjs';
import { DirectorSessions } from './director/sessions.mjs';
import { installAlternate } from './season/alternate.mjs';
import { installPlatform } from './http/platform.mjs';
import { installDirector } from './http/director.mjs';
import { installMedia } from './http/media.mjs';
import { installSockets } from './http/sockets.mjs';
import { protectLocal, publicError } from './http/local.mjs';

export function createViewer({
  pool = new RelayPool(),
  chat = new DanmakuHub(),
  dev = false,
  createDesk,
} = {}) {
  const app = express();
  const server = http.createServer(app);
  const getPort = () => server.address()?.port;
  const make = () => (createDesk ? createDesk(getPort(), pool) : new DirectorHub(getPort(), pool));
  const screen = new DirectorDisplay();
  const directors = new DirectorSessions(make(), make);
  const alternate = installAlternate(pool);

  app.disable('x-powered-by');
  app.use(protectLocal(getPort, dev));
  app.use(express.json({ limit: '48kb' }));
  app.get('/api/health', (_req, res) =>
    res.json({
      ok: true,
      app: 'bili-multiview-live',
      version: pkg.version,
      port: getPort(),
      directorAvailable: directors.base.isAvailable(),
    }),
  );
  const tickets = new HlsTickets();
  installPlatform(app, { pool, chat, alternate, tickets });
  installMedia(app, pool, tickets);
  installDirector(app, req => directors.get(req.query.view));
  const disconnect = installSockets(server, { getPort, dev, directors, pool, chat, screen });

  const staticOptions = { index: false, redirect: false, maxAge: '1d' };
  app.use('/s4', express.static(path.join(PROJECT_ROOT, '.runtime', 'assets', 's4'), staticOptions));
  app.use('/api', (_req, res) => res.status(404).json({ ok: false, error: '接口不存在' }));
  app.use(
    '/assets',
    express.static(path.join(PROJECT_ROOT, 'dist', 'assets'), {
      ...staticOptions,
      maxAge: '1y',
      immutable: true,
    }),
  );
  app.use(
    express.static(path.join(PROJECT_ROOT, 'dist'), {
      setHeaders: res => res.setHeader('Cache-Control', 'no-cache'),
    }),
  );
  app.use(publicError);

  let closing;
  function close() {
    if (closing) return closing;
    closing = new Promise(resolve => {
      server.close(() => resolve());
      disconnect();
      tickets.clear();
      chat.shutdown?.();
      directors.shutdown();
      screen.close();
      pool.shutdown();
      server.closeAllConnections();
    });
    return closing;
  }
  async function listen(port = 3457) {
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('端口无效');
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    directors.base.port = getPort();
    return 'http://127.0.0.1:' + getPort();
  }
  return { listen, close };
}
