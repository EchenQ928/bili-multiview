import { WebSocketServer } from 'ws';
import { serveCoach } from '../media/coach.mjs';
import { visibleProgram } from '../director/display.mjs';
import { isLocalRequest } from './local.mjs';
import { relayWebSocket } from './media.mjs';

function control(ws, url, { directors, chat, screen }) {
  const desk = directors.attach(ws, url.searchParams.get('view'));
  chat.handleClient(ws);
  ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    try {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'playback_ready') desk.reportPlayback(msg.ids);
      else if (msg.type === 'playback_metrics') {
        desk.measure(msg);
        screen.observe(ws, visibleProgram(desk, msg));
      } else chat.receive?.(ws, msg);
    } catch {
      /* An invalid sample cannot interrupt an active viewer. */
    }
  });
  ws.once('close', () => screen.release(ws));
}

export function installSockets(server, context) {
  const { getPort, pool, dev } = context;
  const routes = new Map();
  const register = (route, limit, maxPayload, open) => {
    const wss = new WebSocketServer({ noServer: true, maxPayload, perMessageDeflate: false });
    routes.set(route, { wss, limit, open });
  };
  register('/ws/danmaku', 12, 8192, (ws, url) => control(ws, url, context));
  register('/ws/flv', 36, 1024, (ws, url) => relayWebSocket(ws, url, pool));
  register('/ws/audio', 6, 1024, (ws, url) => serveCoach(ws, url, pool, getPort()));

  server.on('upgrade', (req, socket, head) => {
    if (!isLocalRequest(req, getPort(), dev)) return socket.destroy();
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const route = routes.get(url.pathname);
      if (!route || route.wss.clients.size >= route.limit) return socket.destroy();
      route.wss.handleUpgrade(req, socket, head, ws => {
        ws.on('error', () => ws.terminate());
        ws.alive = true;
        ws.on('pong', () => {
          ws.alive = true;
        });
        try {
          route.open(ws, url);
        } catch {
          ws.close(1008, 'Invalid request');
        }
      });
    } catch {
      socket.destroy();
    }
  });
  const heartbeat = setInterval(() => {
    for (const { wss } of routes.values()) {
      for (const ws of wss.clients) {
        if (!ws.alive) {
          ws.terminate();
          continue;
        }
        ws.alive = false;
        if (ws.readyState === 1) ws.ping();
      }
    }
  }, 20000);
  heartbeat.unref();
  return () => {
    clearInterval(heartbeat);
    for (const { wss } of routes.values()) {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    }
  };
}
