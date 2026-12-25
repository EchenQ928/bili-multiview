const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);

// HTTP and upgrade requests must follow the same rules. Command-line
// health checks and the local decoder do not send a browser Origin.
export function isLocalRequest(req, port, dev = false) {
  const { host, origin } = req.headers;
  if (!port || typeof host !== 'string') return false;
  const allowed = authority =>
    [...loopback].some(name => authority === name + ':' + port || (dev && authority === name + ':5173'));
  if (!allowed(host) || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']))
    return false;
  if (!origin) return true;
  try {
    const url = new URL(origin);
    return (
      url.origin === origin &&
      url.protocol === 'http:' &&
      allowed(url.host) &&
      (dev || url.host === host)
    );
  } catch {
    return false;
  }
}

export function protectLocal(getPort, dev = false) {
  return (req, res, next) => {
    if (!isLocalRequest(req, getPort(), dev)) return res.status(403).end();
    if (req.method === 'POST' && !req.is('application/json'))
      return res.status(415).json({ ok: false, error: '需要 JSON 请求' });
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy':
        "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'",
    });
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    next();
  };
}

export function publicError(error, req, res, next) {
  if (res.headersSent) return next(error);
  const code = error.status === 413 ? 413 : error.name === 'TimeoutError' ? 504 : 400;
  const safe =
    typeof error.message === 'string' &&
    error.message.length < 96 &&
    /^[\p{Script=Han}A-Za-z0-9，。 ·、：/（）!?…-]+$/u.test(error.message) &&
    /[\p{Script=Han}]/u.test(error.message);
  const message =
    code === 413
      ? '请求内容太长'
      : code === 504
        ? '上游响应超时，请重试'
        : safe
          ? error.message
          : '暂时无法完成请求，请稍后重试';
  res.status(code).json({ ok: false, error: message });
}
