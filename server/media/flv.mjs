// One parser per CDN connection. Every consumer sees the same normalized DTS.
// FLV data is only demultiplexed here, never decoded or transcoded.
const MAX_TAG = 8 * 1024 * 1024;
const FLV_HEADER = Buffer.from('464c5601050000000900000000', 'hex');

export class FlvParser {
  started = false;
  base = null;
  edge = 0;
  header = Buffer.alloc(11);
  filled = 0;
  skip = 0;
  frame = null;
  written = 0;

  #block;
  #offset = 0;

  // Tags can outlive a socket write by 24 seconds. The global Buffer pool
  // would keep unrelated data alive for as long as a single tag is cached.
  // Pack small tags by stream, never reusing bytes already handed to the GOP.
  #allocate(size) {
    if (size >= 8 * 1024) return Buffer.allocUnsafeSlow(size);
    if (!this.#block || this.#offset + size > this.#block.length) {
      this.#block = Buffer.allocUnsafeSlow(128 * 1024);
      this.#offset = 0;
    }
    const start = this.#offset;
    this.#offset += size;
    return this.#block.subarray(start, this.#offset);
  }

  // Fragments only copy newly received bytes. Skip metadata and extended
  // file headers without buffering them.
  push(chunk, accept) {
    const bytes = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let offset = 0;
    while (offset < bytes.length) {
      if (this.skip) {
        const n = Math.min(this.skip, bytes.length - offset);
        this.skip -= n;
        offset += n;
        continue;
      }
      if (this.frame) {
        const n = bytes.copy(
          this.frame,
          this.written,
          offset,
          offset + Math.min(bytes.length - offset, this.frame.length - this.written),
        );
        this.written += n;
        offset += n;
        if (this.written === this.frame.length) {
          const tag = this.frame;
          this.frame = null;
          this.emitTag(tag, accept);
        }
        continue;
      }
      const limit = this.started ? 11 : 9;
      const n = Math.min(limit - this.filled, bytes.length - offset);
      bytes.copy(this.header, this.filled, offset, offset + n);
      this.filled += n;
      offset += n;
      if (this.filled < limit) return;
      this.filled = 0;
      if (!this.started) {
        if (this.header.readUIntBE(0, 3) !== 0x464c56) throw Error('直播源未返回 FLV');
        const end = this.header.readUInt32BE(5) + 4;
        if (end < 13 || end > 65536) throw Error('FLV 头部异常');
        this.skip = end - 9;
        this.audioExpected = Boolean(this.header[4] & 4);
        this.started = true;
        continue;
      }
      const size = this.header.readUIntBE(1, 3);
      if (size > MAX_TAG) throw Error('FLV 数据包过大');
      const type = this.header[0] & 31;
      if (size < 2 || (type !== 8 && type !== 9)) {
        this.skip = size + 4;
        continue;
      }
      this.frame = this.#allocate(size + 15);
      this.written = this.header.copy(this.frame);
    }
  }

  emitTag(data, accept) {
    const kind = data[0] & 31;
    const flags = data[11];
    const audio = kind === 8;
    const config = audio
      ? flags >> 4 === 10 && data[12] === 0
      : flags & 128
        ? (flags & 15) === 0
        : data[12] === 0;
    const key = !config && !audio && ((flags >> 4) & 7) === 1 && (flags & 128 || data[12] === 1);
    const raw = data.readUIntBE(4, 3) + data[7] * 0x1000000;
    if (!config) this.base ??= raw;
    // Compare the signed displacement before clamping early AAC frames.
    // A timestamp reset in the first few seconds would otherwise look
    // like harmless preroll at DTS zero.
    const relative = config ? this.edge : (raw - this.base) | 0;
    if (!config && (relative + 5000 < this.edge || relative > this.edge + 60000)) {
      throw Error('直播时间戳重置，重新对齐');
    }
    const dts = Math.max(0, relative);
    data.writeUIntBE(dts & 0xffffff, 4, 3);
    data[7] = dts >>> 24;
    this.edge = Math.max(this.edge, dts);
    accept({ data, kind, config, key, dts, audioExpected: this.audioExpected });
  }
}

// mpegts.js rebases playback to the first media DTS. Pass that DTS in an AMF
// metadata tag so a late-joining browser can map currentTime back to the relay.
function clockTag(relayId, firstDts) {
  const name = Buffer.from('onMetaData');
  const fields = [Buffer.from([2, 0, name.length]), name, Buffer.from([3])];
  for (const [key, value] of Object.entries({ relayId, firstDts })) {
    const number = Buffer.alloc(9);
    number.writeDoubleBE(value, 1);
    fields.push(Buffer.from([0, key.length]), Buffer.from(key), number);
  }
  const payload = Buffer.concat([...fields, Buffer.from([0, 0, 9])]);
  const tag = Buffer.alloc(15 + payload.length);
  tag[0] = 18;
  tag.writeUIntBE(payload.length, 1, 3);
  payload.copy(tag, 11);
  tag.writeUInt32BE(11 + payload.length, tag.length - 4);
  return tag;
}

// Most groups have a single format. If the encoder changes it mid-group,
// preserve the update at its original packet boundary for late joiners.
// Keep headers out of the samples used for audio continuity and timing.
function* withFormatChanges(group) {
  let offset = 0;
  for (const change of group.changes) {
    while (offset < change.before) yield group.tags[offset++];
    yield change.tag;
  }
  while (offset < group.tags.length) yield group.tags[offset++];
}

export class GopBuffer {
  constructor({ durationMs = 24000, maxBytes = 32 * 1024 * 1024, id = 0 } = {}) {
    this.durationMs = durationMs;
    this.maxBytes = maxBytes;
    this.id = id;
    this.groups = [];
    this.audioLead = [];
    this.bytes = 0;
    this.config = new Map();
    this.edge = 0;
    this.originMs = null;
    this.anchors = [];
  }

  add(tag, now) {
    const { data, dts, kind, key, config } = tag;
    if (config) {
      if (data.length > 256 * 1024) throw Error('编解码信息过大');
      const old = this.config.get(kind);
      if (old) {
        // Periodic repeats differ only in the FLV timestamp.
        if (data.length === old.data.length && data.subarray(11, -4).equals(old.data.subarray(11, -4)))
          return;
        const group = this.groups.at(-1) ?? (kind === 8 ? this.audioLead.at(-1) : null);
        if (group) {
          const changes = (group.changes ??= []);
          if (changes.length >= 128) throw Error('编解码参数变更过于频繁');
          changes.push({ before: group.tags.length, tag });
          this.bytes += data.length;
          group.size += data.length;
          this.trim();
        }
      }
      // A CDN can put the first AAC sequence header after the first
      // video keyframe, even in the same network read. Backfill its GOP
      // before priming late subscribers. Never replace a prior codec.
      if (kind === 8 && !this.config.has(8)) {
        for (const group of this.groups) group.config.set(8, tag);
      }
      this.config.set(kind, tag);
      return;
    }
    this.edge = Math.max(this.edge, dts);
    // Minimum over a sliding window rejects TCP bunching and slow reads.
    const anchor = now - dts;
    while (this.anchors.length && this.anchors.at(-1).anchor >= anchor) this.anchors.pop();
    this.anchors.push({ now, anchor });
    while (now - this.anchors[0].now > 20000) this.anchors.shift();
    // A delayed network burst can move the minimum by hundreds of ms as
    // the old sample expires. Once playing, slew the clock at most 3 ms/s.
    // Keep the original media cadence even when a CDN drains its backlog.
    const measured = this.anchors[0].anchor;
    this.firstArrival ??= now;
    if (now - this.firstArrival < 3200 || Math.abs(measured - this.originMs) > 2300) {
      this.estimate = measured;
    } else {
      const limit = Math.min(5, Math.max(0, now - this.lastArrival) * 0.003);
      this.estimate += Math.min(limit, Math.max(-limit, measured - this.estimate));
    }
    this.lastArrival = now;
    this.originMs = Math.round(this.estimate);

    if (key)
      this.groups.push({
        start: dts,
        size: 0,
        tags: [],
        config: new Map(this.config),
        audioExpected: tag.audioExpected,
      });
    let group = this.groups.at(-1);
    if (
      !group &&
      kind === 8 &&
      this.videoDts == null &&
      this.config.has(8) &&
      dts > (this.audioDts ?? -1)
    ) {
      group = this.audioLead.at(-1);
      if (!group || dts - group.start >= 1000 || group.config.get(8) !== this.config.get(8)) {
        group = { start: dts, size: 0, tags: [], config: new Map([[8, this.config.get(8)]]) };
        this.audioLead.push(group);
      }
    }
    if (!group) return;
    // Bytes, codec headers and repeated timestamps are not playback progress.
    // Require a decodable group before either track can be considered live.
    if (kind === 9 && dts > (this.videoDts ?? -1)) {
      this.videoDts = dts;
      this.videoAt = now;
    } else if (kind === 8 && dts > (this.audioDts ?? -1)) {
      this.audioDts = dts;
      this.audioAt = now;
    }
    group.size += data.length;
    group.tags.push(tag);
    this.bytes += data.length;
    this.trim();
  }

  trim() {
    // Bound audio that arrives before the first picture. Evict whole blocks.
    while (
      this.audioLead.length &&
      (this.bytes > this.maxBytes ||
        this.audioLead.length > 96 ||
        (!this.groups.length && this.bytes > 512 * 1024) ||
        this.edge - this.audioLead[0].start > Math.min(this.durationMs, 12000))
    ) {
      this.bytes -= this.audioLead.shift().size;
    }
    while (
      this.groups.length &&
      (this.bytes > this.maxBytes ||
        this.groups.length > 96 ||
        (this.groups.length > 1 && this.edge - this.groups[1].start > this.durationMs))
    ) {
      this.bytes -= this.groups.shift().size;
    }
  }

  // Always join on a keyframe. Consumers can request an audio-only stream.
  read(from, until = Infinity, audioOnly = false) {
    const groups = audioOnly && this.audioLead.length ? this.audioLead.concat(this.groups) : this.groups;
    if (!groups.length || (audioOnly && this.audioDts == null)) return null;
    const index = Math.max(
      0,
      groups.findLastIndex(g => g.start <= from),
    );
    const group = groups[index];
    // Some silent sources still advertise audio. Bound the grace period
    // and release the picture even when the audio track never arrives.
    if (group.audioExpected && !group.config.has(8) && this.edge - groups[0].start < 1000) return null;
    const header = Buffer.from(FLV_HEADER);
    header[4] = (group.config.has(8) ? 4 : 0) | (audioOnly ? 0 : 1);
    const parts = [header, clockTag(this.id, group.start)];
    for (const [kind, tag] of group.config) {
      if (!audioOnly || kind === 8) {
        const cfg = Buffer.from(tag.data);
        cfg.fill(0, 4, 8);
        parts.push(cfg);
      }
    }
    let last = -1;
    for (const g of groups.slice(index)) {
      if (g.start > until) break;
      for (const tag of g.changes ? withFormatChanges(g) : g.tags) {
        if (tag.dts > until || (audioOnly && tag.kind !== 8)) continue;
        parts.push(tag.data);
        if (!tag.config) last = Math.max(last, tag.dts);
      }
    }
    if (last < 0) return null;
    return { start: group.start, end: last, parts };
  }

  get seconds() {
    return this.groups.length ? (this.edge - this.groups[0].start) / 1000 : 0;
  }
}
