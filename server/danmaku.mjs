import zlib from 'node:zlib';
import WebSocket from 'ws';
import { ChatTimeline, HistoryQueue, historyDelay, historyLine, liveLine } from './chatTimeline.mjs';
import { getDanmuInfo, getRoomMessages } from './bilibili/chat.mjs';
import { UA } from './bilibili/auth.mjs';

const OP_HEARTBEAT = 2;
const OP_HEARTBEAT_REPLY = 3;
const OP_MESSAGE = 5;
const OP_AUTH = 7;
const OP_AUTH_REPLY = 8;

function encodePacket(op, body, protoVer = 1) {
  const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const header = Buffer.alloc(16);
  header.writeUInt32BE(16 + bodyBuf.length, 0);
  header.writeUInt16BE(16, 4);
  header.writeUInt16BE(protoVer, 6);
  header.writeUInt32BE(op, 8);
  header.writeUInt32BE(1, 12);
  return Buffer.concat([header, bodyBuf]);
}

// A single budget covers siblings and nested compressed batches.
function decodePackets(
  buf,
  out = [],
  depth = 0,
  budget = { remaining: 8 * 1024 * 1024, packets: 2048 },
) {
  if (depth > 4 || buf.length > 8 * 1024 * 1024) return out;
  let offset = 0;
  while (offset + 16 <= buf.length && budget.packets-- > 0) {
    const packetLen = buf.readUInt32BE(offset);
    const headerLen = buf.readUInt16BE(offset + 4);
    const protoVer = buf.readUInt16BE(offset + 6);
    const op = buf.readUInt32BE(offset + 8);
    if (headerLen < 16 || packetLen < headerLen || offset + packetLen > buf.length) break;

    const body = buf.subarray(offset + headerLen, offset + packetLen);
    offset += packetLen;

    if (protoVer === 2 || protoVer === 3) {
      if (depth >= 4 || budget.remaining < 16) continue;
      try {
        const decompress = protoVer === 2 ? zlib.inflateSync : zlib.brotliDecompressSync;
        const decoded = decompress(body, { maxOutputLength: budget.remaining });
        budget.remaining -= decoded.length;
        decodePackets(decoded, out, depth + 1, budget);
      } catch {
        /* Discard an invalid batch. */
      }
    } else if (op === OP_MESSAGE) {
      try {
        const json = JSON.parse(body.toString('utf8'));
        out.push({ op, data: json });
      } catch {
        // ignore non-json
      }
    } else if (op === OP_HEARTBEAT_REPLY) {
      const popularity = body.length >= 4 ? body.readUInt32BE(0) : 0;
      out.push({ op, popularity });
    } else if (op === OP_AUTH_REPLY) {
      try {
        out.push({ op, code: JSON.parse(body.toString('utf8')).code });
      } catch {
        out.push({ op, code: -1 });
      }
    }
  }
  return out;
}

class RoomDanmakuClient {
  constructor(roomId, queue, api = { getDanmuInfo, getRoomMessages }) {
    this.roomId = Number(roomId);
    this.api = api;
    this.timeline = new ChatTimeline(this.roomId);
    this.queue = queue;
    this.subscribers = new Set();
    this.focused = new Set();
    this.closed = false;
    this.generation = 0;
    this.retries = 0;
    this.retryHistoryAfter = 0;
  }

  addSubscriber(wsClient) {
    this.subscribers.add(wsClient);
    if (this.status && wsClient.readyState === WebSocket.OPEN)
      wsClient.send(JSON.stringify(this.status));
    if (!this.generation && !this.closed) this.connect();
  }

  removeSubscriber(wsClient) {
    this.subscribers.delete(wsClient);
    this.focused.delete(wsClient);
    if (!this.subscribers.size) this.destroy();
  }

  report(source) {
    if (source === this.status?.source) return;
    this.status = { type: 'danmaku_status', roomId: this.roomId, connected: source !== 'retry', source };
    this.broadcast(this.status);
  }

  prioritize(client, focused) {
    if (focused) this.focused.add(client);
    else this.focused.delete(client);
    const now = Date.now();
    // Warm the newly visible room while live authentication is pending.
    // All requests still pass through the shared queue and error backoff.
    if (
      focused &&
      !this.live &&
      !this.polling &&
      now >= this.retryHistoryAfter &&
      now - (this.lastPoll || 0) >= 3200
    )
      this.requestHistory();
  }

  requestHistory() {
    clearTimeout(this.historyTimer);
    this.historyTimer = null;
    if (!this.closed && !this.live && !this.polling) this.queue.enqueue(this);
  }

  async pollHistory() {
    if (this.closed || this.live || this.polling) return;
    this.polling = true;
    this.lastPoll = Date.now();
    let delay;
    try {
      const rows = await this.api.getRoomMessages(this.roomId);
      if (this.closed || this.live) return;
      let fresh = 0;
      for (const line of rows.map(historyLine).sort((a, b) => a.ts - b.ts)) {
        const payload = this.timeline.accept(line, 'history');
        if (payload) {
          fresh++;
          this.broadcast(payload);
        }
      }
      this.report('history');
      this.retryHistoryAfter = 0;
      delay = historyDelay(this.focused.size, fresh);
    } catch {
      if (this.closed || this.live) return;
      this.report('retry');
      delay = 28000;
      this.retryHistoryAfter = Date.now() + delay;
    } finally {
      this.polling = false;
    }
    this.historyTimer = setTimeout(() => this.requestHistory(), delay);
    this.historyTimer.unref();
  }

  async connect() {
    if (this.closed || !this.subscribers.size) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.cleanupSocket();
    const generation = ++this.generation;
    const fail = code => {
      if (this.closed || generation !== this.generation || this.reconnectTimer) return;
      this.cleanupSocket();
      if (!this.historyTimer) this.requestHistory();
      if (this.status?.source !== 'history') this.report('retry');
      this.retries++;
      const delay = code === -352 ? 180000 : Math.min(5000 * 2 ** Math.min(this.retries, 4), 75000);
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
      this.reconnectTimer.unref();
    };
    try {
      const info = await this.api.getDanmuInfo(this.roomId);
      if (this.closed || !this.subscribers.size || generation !== this.generation) return;
      const hostObj = info.hostList[this.retries % Math.max(info.hostList.length, 1)] || {
        host: 'broadcastlv.chat.bilibili.com',
        wss_port: 443,
      };
      const ws = (this.ws = new WebSocket(`wss://${hostObj.host}:${hostObj.wss_port || 443}/sub`, {
        headers: { 'User-Agent': UA, Origin: 'https://live.bilibili.com' },
        handshakeTimeout: 7000,
        maxPayload: 8 * 1024 * 1024,
        perMessageDeflate: false,
      }));
      ws.on('open', () => {
        ws.send(
          encodePacket(
            OP_AUTH,
            JSON.stringify({
              uid: info.uid || 0,
              roomid: this.roomId,
              protover: 3,
              buvid: info.buvid3,
              platform: 'web',
              type: 2,
              key: info.token,
            }),
          ),
        );
        this.authTimer = setTimeout(fail, 6500);
      });
      ws.on('message', data => {
        if (generation !== this.generation || ws !== this.ws) return;
        for (const pkt of decodePackets(Buffer.isBuffer(data) ? data : Buffer.from(data))) {
          if (pkt.op === OP_HEARTBEAT_REPLY || pkt.op === OP_MESSAGE) this.lastReply = Date.now();
          if (pkt.op === OP_AUTH_REPLY) {
            if (pkt.code !== 0) return fail(pkt.code);
            if (this.live) continue;
            clearTimeout(this.authTimer);
            clearTimeout(this.historyTimer);
            this.historyTimer = null;
            this.queue.cancel(this);
            this.live = true;
            this.retries = 0;
            this.report('live');
            this.lastReply = Date.now();
            this.heartbeatTimer = setInterval(() => {
              if (this.stale()) return fail();
              if (ws.readyState === WebSocket.OPEN)
                ws.send(encodePacket(OP_HEARTBEAT, '[object Object]'));
            }, 28000);
          }
          if (
            this.live &&
            String(pkt.data?.cmd).startsWith('DANMU_MSG') &&
            Array.isArray(pkt.data.info)
          ) {
            const msg = this.timeline.accept(liveLine(pkt.data.info), 'live');
            if (msg) this.broadcast(msg);
          }
        }
      });
      ws.on('close', () => fail());
      ws.on('error', () => fail());
    } catch (error) {
      fail(error.code);
    }
  }

  stale(now = Date.now()) {
    return this.live && now - this.lastReply >= 75000;
  }

  cleanupSocket() {
    this.live = false;
    clearTimeout(this.authTimer);
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      try {
        sock.removeAllListeners();
        // Always keep a no-op error listener while tearing down a connecting socket
        sock.on('error', () => {});
        if (sock.readyState === WebSocket.OPEN) {
          // A remote close handshake can otherwise keep the Node process
          // and one socket per room alive after the viewer has already left.
          const finish = setTimeout(() => sock.terminate(), 800);
          finish.unref();
          sock.once('close', () => clearTimeout(finish));
          sock.close();
        } else if (sock.readyState !== WebSocket.CLOSED) {
          sock.terminate();
        }
      } catch {
        // ignore
      }
    }
  }

  broadcast(payload) {
    const raw = JSON.stringify(payload);
    for (const client of this.subscribers) {
      if (client.readyState === WebSocket.OPEN && !(client.bufferedAmount > 256 * 1024)) {
        client.send(raw);
      }
    }
  }

  destroy() {
    this.closed = true;
    this.queue.cancel(this);
    clearTimeout(this.historyTimer);
    this.focused.clear();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.cleanupSocket();
    this.subscribers.clear();
  }
}

export class DanmakuHub {
  constructor() {
    this.queue = new HistoryQueue();
    this.rooms = new Map(); // roomId -> RoomDanmakuClient
    this.clientSubs = new Map(); // wsClient -> Set<roomId>
  }

  handleClient(ws) {
    this.clientSubs.set(ws, new Set());

    ws.on('close', () => {
      const subs = this.clientSubs.get(ws);
      if (subs) {
        for (const roomId of subs) {
          this.unsubscribe(ws, roomId);
        }
      }
      this.clientSubs.delete(ws);
    });
  }

  receive(ws, msg) {
    if (msg.type === 'chat_focus' && Array.isArray(msg.ids)) {
      const ids = new Set(msg.ids.slice(0, 2).map(Number));
      for (const id of this.clientSubs.get(ws) || []) this.rooms.get(id)?.prioritize(ws, ids.has(id));
    } else if (msg.type === 'subscribe') {
      this.subscribe(ws, Number(msg.roomId));
    } else if (msg.type === 'unsubscribe') {
      this.unsubscribe(ws, Number(msg.roomId));
    }
  }

  shutdown() {
    for (const room of this.rooms.values()) room.destroy();
    this.rooms.clear();
    this.clientSubs.clear();
  }

  subscribe(ws, roomId) {
    if (!Number.isSafeInteger(roomId) || roomId <= 0) return;
    const subs = this.clientSubs.get(ws);
    if (!subs || subs.size >= 10 || subs.has(roomId)) return;
    subs.add(roomId);

    let roomClient = this.rooms.get(roomId);
    if (!roomClient) {
      roomClient = new RoomDanmakuClient(roomId, this.queue);
      this.rooms.set(roomId, roomClient);
    }
    roomClient.addSubscriber(ws);
  }

  unsubscribe(ws, roomId) {
    const subs = this.clientSubs.get(ws);
    if (!subs?.delete(roomId)) return;

    const roomClient = this.rooms.get(roomId);
    if (roomClient) {
      roomClient.removeSubscriber(ws);
      if (roomClient.subscribers.size === 0) {
        this.rooms.delete(roomId);
      }
    }
  }

  reconnectAll() {
    for (const roomClient of this.rooms.values()) {
      roomClient.retries = 0;
      roomClient.connect();
    }
  }
}
