import { HlsTickets } from '../media/hlsTickets.mjs';
import { serveHls } from './playlist.mjs';
import { quality, validRoom } from '../media/relay.mjs';
export { allowedSource } from '../media/biliSource.mjs';

function relayHttp(req, res, pool) {
  const relay = pool.get(req.params.id, req.query.qn);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'video/x-flv');
  const stop = relay.subscribe(
    {
      write(bytes) {
        if (res.destroyed) return false;
        if (res.writableLength > 24 * 1024 * 1024) {
          res.destroy();
          return false;
        }
        res.write(bytes);
      },
      end() {
        if (!res.headersSent) res.status(503);
        res.end();
      },
    },
    {
      warmSec: +req.query.warm || 0,
      audioOnly: req.query.audio === '1',
      audioClock: req.query.clock === 'audio',
    },
  );
  res.once('close', stop);
  res.once('error', stop);
}

export function relayWebSocket(ws, url, pool) {
  const relay = pool.get(url.searchParams.get('roomId'), url.searchParams.get('qn'));
  const stop = relay.subscribe(
    {
      write(bytes) {
        if (ws.readyState !== 1) return false;
        if (ws.bufferedAmount > 24 * 1024 * 1024) {
          ws.close(1011, 'Slow consumer');
          return false;
        }
        ws.send(bytes, { binary: true });
      },
      end() {
        if (ws.readyState === 1) ws.close(1011, 'Stream ended');
      },
    },
    { warmSec: Number(url.searchParams.get('warm')) || 0 },
  );
  ws.once('close', stop);
  ws.once('error', stop);
}

export function installMedia(app, pool, tickets = new HlsTickets()) {
  app.get('/api/stream/:roomId', async (req, res) => {
    const id = validRoom(req.params.roomId);
    const qn = quality(req.query.qn || 10000);
    const info = await pool.info(id, qn);
    res.json({
      ok: true,
      data: {
        roomId: id,
        platform: info.platform || 'bilibili',
        liveStatus: info.liveStatus,
        requestedQn: qn,
        currentQn: info.currentQn,
        flvProxyUrls: info.flvUrls.length ? [`/ws/flv?roomId=${id}&qn=${qn}`] : [],
        hlsProxyUrls: tickets.roots(info.hlsUrls),
        hlsQn: info.hlsQn,
      },
    });
  });
  app.get('/api/relay/:id', (req, res) => relayHttp(req, res, pool));
  app.get('/api/hls/:key', (req, res) => serveHls(req, res, tickets, pool.fetch));
}
