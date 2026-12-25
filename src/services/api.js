export async function request(path, body, method = body == null ? 'GET' : 'POST', signal) {
  const timeout = AbortSignal.timeout(18000);
  const res = await fetch('/api/' + path, {
    method,
    headers: body == null ? {} : { 'Content-Type': 'application/json' },
    body: body == null ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  const msg = await res.json().catch(() => {
    throw Error('本机服务暂时不可用');
  });
  signal?.throwIfAborted();
  if (!res.ok || !msg.ok) throw Error(msg.error || '服务请求失败');
  return msg.data ?? msg;
}

// Keep the identity in memory, so duplicating a tab always creates a new
// control desk. It has no relationship to the signed-in Bilibili account.
export const viewId = crypto.randomUUID();
export const direct = (path, body = {}) => request('director/' + path + '?view=' + viewId, body);
