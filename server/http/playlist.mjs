import { pipeline } from 'node:stream/promises';
import { UA } from '../bilibili/auth.mjs';
const baseHeaders = {
  'User-Agent': UA,
  Referer: 'https://live.bilibili.com/',
  Origin: 'https://live.bilibili.com',
};
const listLimit = 256 * 1024;
const segmentLimit = 24 * 1024 * 1024;

async function* bounded(source, limit) {
  let total = 0;
  for await (const part of source) {
    total += part.length;
    if (total > limit) throw Error('分段过大');
    yield part;
  }
}

export async function serveHls(req, res, tickets, fetcher = fetch) {
  const ticket = tickets.get(req.params.key);
  if (!ticket) return res.status(404).end();
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(11000)]);
  res.once('close', () => stop.abort());
  const headers = { ...baseHeaders };
  const range = req.headers.range;
  if (!ticket.isList && range) {
    if (!/^bytes=\d{1,14}-\d{0,14}$/.test(range)) return res.status(416).end();
    headers.Range = range;
  }
  try {
    const upstream = await fetcher(ticket.url, { headers, signal, redirect: 'error' });
    const limit = ticket.isList ? listLimit : segmentLimit;
    if (
      !upstream.ok ||
      !upstream.body ||
      Number(upstream.headers.get('content-length')) > limit ||
      ticket.generation !== tickets.generation
    ) {
      await upstream.body?.cancel();
      return res.status(502).end();
    }
    res.set('Cache-Control', 'no-store');
    if (ticket.isList) {
      const chunks = [];
      for await (const chunk of bounded(upstream.body, limit)) chunks.push(chunk);
      const body = tickets.rewrite(ticket, Buffer.concat(chunks).toString('utf8'));
      return res.type('application/vnd.apple.mpegurl').send(body);
    }
    const type = upstream.headers.get('content-type')?.split(';')[0] || 'application/octet-stream';
    if (
      !/^(?:(?:audio|video)\/(?:mp4|mp2t|aac|iso\.segment)|application\/(?:octet-stream|mp4))$/i.test(
        type,
      )
    ) {
      await upstream.body.cancel();
      return res.status(415).end();
    }
    res.status(upstream.status);
    res.set('Content-Type', type);
    for (const key of ['accept-ranges', 'content-range']) {
      if (upstream.headers.has(key)) res.set(key, upstream.headers.get(key));
    }
    await pipeline(bounded(upstream.body, limit), res, { signal });
  } catch {
    if (!res.headersSent) res.status(502).end();
    else res.destroy();
  } finally {
    stop.abort();
  }
}
