// One controller per tab. Media relays remain shared across viewers.
export class DirectorSessions {
  constructor(base, create, ttl = 30000) {
    this.base = base;
    this.create = create;
    this.ttl = ttl;
    this.views = new Map();
  }

  get(id) {
    if (!id) return this.base;
    if (typeof id !== 'string' || !/^[a-z0-9-]{12,48}$/i.test(id)) throw Error('无效的观赛窗口');
    const cached = this.views.get(id);
    if (cached) return cached.hub;
    if (this.views.size >= 8) throw Error('观赛窗口过多，请关闭未使用的页面');
    const entry = { hub: this.create() };
    this.views.set(id, entry);
    // A setup POST can race a websocket handshake. Reap unused desks even
    // if the tab disappears before the connection ever arrives.
    this.arm(id, entry);
    return entry.hub;
  }

  arm(id, entry) {
    clearTimeout(entry.timer);
    if (entry.hub.clients.size) return;
    entry.timer = setTimeout(() => {
      if (entry.hub.clients.size || this.views.get(id) !== entry) return;
      this.views.delete(id);
      entry.hub.shutdown();
    }, this.ttl);
    entry.timer.unref();
  }

  attach(ws, id) {
    const hub = this.get(id);
    if (hub.addClient(ws) === false) throw Error('观赛窗口已断开');
    if (id) this.arm(id, this.views.get(id));
    ws.once('close', () => {
      hub.removeClient(ws);
      const entry = this.views.get(id);
      if (entry?.hub === hub) this.arm(id, entry);
    });
    return hub;
  }

  shutdown() {
    for (const { hub, timer } of this.views.values()) {
      clearTimeout(timer);
      hub.shutdown();
    }
    this.views.clear();
    this.base.shutdown();
  }
}
