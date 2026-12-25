// Keep one time base per relay. Old samples cannot survive a reconnect.
export function refreshOrigin(s, pool, allowNew = false) {
  const buf = pool.find(s.roomId, s.qn)?.buffer;
  if (!buf) return;
  if (buf.id !== s.relayId) {
    if (!allowNew) return;
    s.frames = [];

    s.leadMs = 0;
    s.syncSource = 'calibrating';
    s.syncConf = 0;
    s.lastSync = 0;
    s.relayId = buf.id;
    s.originMs = null;
  }
  if (s.originMs && buf.originMs && buf.originMs !== s.originMs) {
    const shift = buf.originMs - s.originMs;
    for (const t of s.frames) t.ts += shift;
  }
  s.originMs = buf.originMs;
}

export function acceptFrame(s, pool, msg, now) {
  if (msg.type === 'source_status') {
    s.sourceStatus = msg.status;
    // A coach may deliver a video keyframe only once every 10 seconds.
    // Start matching the audio clock as soon as demuxing starts.
    if (msg.status === 'live') refreshOrigin(s, pool, true);
    return;
  }
  if (msg.type !== 'telemetry') return;
  refreshOrigin(s, pool, true);
  const { picture, lanes, type: _type, token: _token, ...frame } = msg;
  if (typeof lanes === 'string' && lanes.length === 684)
    Object.defineProperty(frame, 'floorMask', { value: Buffer.from(lanes, 'base64') });
  if (picture?.length === 128)
    Object.defineProperty(frame, 'picture', { value: Buffer.from(picture, 'base64') });
  frame.ts = s.originMs && Number.isFinite(frame.mediaMs) ? s.originMs + frame.mediaMs : msg.ts;
  s.sourceStatus = 'live';
  if (!Number.isFinite(frame.ts) || frame.ts < now - 50000 || frame.ts > now + 1500) return;
  s.frames.push(frame);
  if (s.frames.length > 180) s.frames.splice(0, s.frames.length - 180);
}
