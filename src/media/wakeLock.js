// Screen Wake Lock belongs to the visible program, not an individual
// player. A camera cut should not churn the lock.
export function keepProgramVisible(page = document, browser = page.defaultView?.navigator) {
  const api = browser?.wakeLock;
  if (typeof api?.request !== 'function') return;
  const win = page.defaultView;
  let held,
    pending,
    closed = false,
    away = false;
  const release = async lock => {
    if (!lock || lock.released) return;
    try {
      await lock.release();
    } catch {
      /* already revoked by the OS */
    }
  };
  const stop = () => {
    const lock = held;
    held = pending = null;
    void release(lock);
  };
  async function update() {
    if (closed || away || page.hidden) return stop();
    if (pending || (held && !held.released)) return;
    const attempt = (pending = {});
    try {
      const lock = await api.request('screen');
      if (pending !== attempt || closed || away || page.hidden) return void release(lock);
      held = lock;
      lock.addEventListener(
        'release',
        () => {
          if (held === lock) held = null;
        },
        { once: true },
      );
    } catch {
      // Permission, low battery or an unsupported frame can deny a request.
      // Retry on user interaction or foregrounding, never in a polling loop.
    } finally {
      if (pending === attempt) pending = null;
    }
  }
  const hide = () => {
    away = true;
    stop();
  };
  const show = () => {
    away = false;
    void update();
  };
  const events = [
    [page, 'visibilitychange', update],
    [page, 'pointerdown', update],
    [page, 'keydown', update],
    [win, 'pagehide', hide],
    [win, 'pageshow', show],
  ];
  for (const [target, event, fn] of events) target?.addEventListener(event, fn);
  void update();
  return () => {
    closed = true;
    for (const [target, event, fn] of events) target?.removeEventListener(event, fn);
    stop();
  };
}
