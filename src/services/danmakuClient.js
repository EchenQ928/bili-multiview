import { viewId } from './api.js';

// One control connection per watching window. Re-subscribe on reconnect,
// including when chat is turned off.
class DanmakuClient {
  ws = null;
  desiredRooms = new Set();
  focus = [];
  listeners = new Set();
  connected = false;
  ready = null;
  failures = 0;

  send(message) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(message));
  }

  emit(message) {
    for (const listener of this.listeners) listener(message);
  }

  wake = () => {
    if (document.hidden || !this.listeners.size) return;
    const ws = this.ws;
    // WebKit may defer close/error events until a suspended page resumes.
    // Never tear down a healthy connection or discard desired room sets.
    if (ws && (ws.readyState >= 2 || (ws.readyState === 0 && Date.now() - this.connectAt > 13500))) {
      this.ws = null;
      const notify = this.connected;
      this.connected = false;
      try {
        ws.close();
      } catch {
        /* Already detached by the browser. */
      }
      if (notify) this.emit({ type: 'disconnected' });
    }
    this.connect();
  };

  connect = () => {
    if (this.ws || !this.listeners.size) return;
    clearTimeout(this.retry);
    const url = new URL('/ws/danmaku', location.href);
    url.searchParams.set('view', viewId);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    this.connectAt = Date.now();
    const ws = (this.ws = new WebSocket(url));
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.connected = true;
      this.failures = 0;
      for (const roomId of this.desiredRooms) this.send({ type: 'subscribe', roomId });
      if (this.focus.length) this.send({ type: 'chat_focus', ids: this.focus });
      if (this.ready) this.reportReady(this.ready);
      this.emit({ type: 'connected' });
    };
    ws.onmessage = ev => {
      if (this.ws !== ws) return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      this.emit(msg);
    };
    ws.onerror = () => ws.close();
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.connected = false;
      this.ws = null;
      this.emit({ type: 'disconnected' });
      if (this.listeners.size)
        this.retry = setTimeout(this.connect, Math.min(8000, 800 * 2 ** this.failures++));
    };
  };

  sync(ids, previous, start, stop) {
    const rooms = new Set(ids.map(Number).filter(Boolean));
    for (const roomId of previous) if (!rooms.has(roomId)) this.send({ type: stop, roomId });
    for (const roomId of rooms) if (!previous.has(roomId)) this.send({ type: start, roomId });
    return rooms;
  }

  syncRooms(ids, focus = []) {
    const available = new Set(ids.map(Number).filter(id => Number.isSafeInteger(id) && id > 0));
    this.focus = [...new Set(focus.map(Number).filter(id => available.has(id)))].slice(0, 2);
    const wanted = [...new Set([...this.focus, ...available])].slice(0, 10);
    this.desiredRooms = this.sync(wanted, this.desiredRooms, 'subscribe', 'unsubscribe');
    this.send({ type: 'chat_focus', ids: this.focus });
  }

  reportReady(ids) {
    this.ready = ids;
    this.send({ type: 'playback_ready', ids });
  }

  onMessage(fn) {
    this.listeners.add(fn);
    document.addEventListener('visibilitychange', this.wake);
    globalThis.window?.addEventListener?.('pageshow', this.wake);
    globalThis.window?.addEventListener?.('online', this.wake);
    this.connect();
    return () => {
      this.listeners.delete(fn);
      if (this.listeners.size) return;
      document.removeEventListener('visibilitychange', this.wake);
      globalThis.window?.removeEventListener?.('pageshow', this.wake);
      globalThis.window?.removeEventListener?.('online', this.wake);
      clearTimeout(this.retry);
      const ws = this.ws;
      this.ws = this.ready = null;
      this.connected = false;
      this.desiredRooms.clear();
      this.focus = [];
      ws?.close();
    };
  }
}

export const danmakuClient = new DanmakuClient();
