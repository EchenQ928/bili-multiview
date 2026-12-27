import { bufferedWindow, changeRate, clockOrigin, playbackPlan } from './clock.js';
import { observeCutClock, rememberCutSeek } from './cutClock.js';
import { audioEngine } from '../audio/AudioEngine.js';

export class StreamController {
  constructor(el, id, options, send) {
    this.video = el;
    this.id = id;
    this.options = options;
    this.send = send;
    this.state = { status: 'loading', ready: false, stalls: 0, retries: 0 };
    this.disposed = false;
    this.serial = 0;
    this.hooks = [];
    this.detach = audioEngine.attach(id, el);
    this.listen('waiting', () => {
      if (this.primed && !el.seeking && Date.now() - this.lastWait > 1500) {
        this.lastWait = Date.now();
        this.update({ stalls: this.state.stalls + 1, ready: false, status: 'buffering' });
      }
    });
    this.listen('error', () => {
      if (el.error) this.recover('视频解码失败');
    });
    this.listen('playing', () => {
      this.lastProgress = Date.now();
      audioEngine.enforceSingle(id);
    });
    this.timer = setInterval(() => this.tick(), 250);
    this.open();
  }

  get settings() {
    return this.options.current;
  }

  listen(name, action) {
    this.video.addEventListener(name, action);
    this.hooks.push(() => this.video.removeEventListener(name, action));
  }

  update(partial) {
    if (this.disposed || !Object.keys(partial).some(k => this.state[k] !== partial[k])) return;
    this.state = { ...this.state, ...partial };
    this.send(this.state);
  }

  release() {
    this.serial++;
    clearTimeout(this.backoff);
    this.backoff = null;
    this.abort?.abort();
    this.meta = null;
    this.firstMetaAt = null;
    try {
      this.player?.destroy();
    } catch {
      /* Source already closed */
    }
    this.player = null;
    try {
      this.hls?.destroy();
    } catch {
      /* Source already closed */
    }
    this.hls = null;
    const v = this.video;
    v.muted = true;
    v.volume = 0;
    v.pause();
    v.removeAttribute('src');
    v.load();
    v.playbackRate = 1;
    this.primed = false;
    this.locked = false;
    this.cutClock = null;
    this.playing = false;
    this.baseDelay = null;
    this.fpsSample = null;
    this.skewSince = 0;
    this.lastCorrection = 0;
    this.lastRateChange = 0;
    this.liveAnchor = null;
  }

  async open() {
    if (this.disposed) return;
    this.release();
    const serial = this.serial;
    this.opened = this.lastWait = this.lastProgress = Date.now();
    this.lastTime = -1;
    this.lastEdge = -1;
    this.lastPacket = Date.now();
    this.video.dataset.holding = 'true';
    this.abort = new AbortController();
    this.update({
      status: 'loading',
      ready: false,
      progress: 0,
      error: '',
      height: 0,
      fps: 0,
      limited: false,
      calibrated: false,
      qn: null,
      transport: null,
    });
    try {
      const qn = this.settings.qn;
      const res = await fetch(`/api/stream/${this.id}?qn=${qn}`, {
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(13500)]),
      });
      const { ok, data, error } = await res.json();
      if (serial !== this.serial) return;
      if (!ok) throw Error(error || '获取直播源失败');
      if (data.liveStatus !== 1) return this.recover('等待开播', true);
      this.update({ qn: data.currentQn, platform: data.platform });
      this.info = data;
      const flv = data.flvProxyUrls?.[0];
      const hls = data.hlsProxyUrls?.[0];
      const useHls = hls && (!flv || this.forceHls);
      if (!useHls && flv) {
        const { default: mpegts } = await import('mpegts.js');
        if (serial !== this.serial) return;
        if (mpegts.isSupported()) return this.loadFlv(mpegts, flv, serial);
      }
      if (!hls) throw Error('暂无兼容的直播源');
      await this.loadHls(hls, serial);
    } catch (error) {
      if (serial === this.serial) this.recover(error.message);
    }
  }

  loadFlv(mpegts, path, serial) {
    const url = new URL(path, location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('warm', Math.ceil(this.settings.entry?.syncTargetLagSec || 2) + 2);
    this.update({ transport: 'FLV' });
    const player = (this.player = mpegts.createPlayer(
      { type: 'flv', isLive: true, url: url.href },
      {
        enableWorker: true,
        enableStashBuffer: false,
        lazyLoad: false,
        liveBufferLatencyChasing: false,
        liveSync: false,
        autoCleanupSourceBuffer: true,
        autoCleanupMaxBackwardDuration: 25,
        autoCleanupMinBackwardDuration: 13,
        statisticsInfoReportInterval: 1600,
      },
    ));
    const guard =
      fn =>
      (...args) => {
        if (serial === this.serial) fn(...args);
      };
    player.on(
      mpegts.Events.METADATA_ARRIVED,
      guard(meta => {
        if (Number.isFinite(meta.firstDts)) {
          this.meta = meta;
          this.firstMetaAt ??= Date.now();
        }
      }),
    );
    player.on(
      mpegts.Events.MEDIA_INFO,
      guard(info => {
        this.update({ sourceFps: Math.round(info.fps || 0), hasAudio: info.hasAudio });
      }),
    );
    player.on(
      mpegts.Events.ERROR,
      guard(() => this.recover('线路中断', false, true)),
    );
    player.on(
      mpegts.Events.LOADING_COMPLETE,
      guard(() => this.recover('直播流已结束', false, true)),
    );
    player.attachMediaElement(this.video);
    player.load();
  }

  async loadHls(url, serial) {
    this.update({ transport: 'HLS', qn: this.info.hlsQn ?? null });
    const el = this.video;
    if (el.canPlayType('application/vnd.apple.mpegurl')) {
      el.src = url;
      el.load();
      return;
    }
    const { default: Hls } = await import('hls.js/light');
    if (this.serial !== serial) return;
    if (!Hls.isSupported()) throw Error('当前浏览器不支持该视频编码');
    const hls = (this.hls = new Hls({
      lowLatencyMode: false,
      maxBufferLength: 36,
      backBufferLength: 18,
      liveSyncDuration: Math.max(3, this.settings.entry?.syncTargetLagSec || 3),
      maxLiveSyncPlaybackRate: 1,
    }));
    hls.on(Hls.Events.ERROR, (_, issue) => {
      if (serial === this.serial && issue.fatal) this.recover('备用线路中断', false, true);
    });
    hls.loadSource(url);
    hls.attachMedia(el);
  }

  recover(reason, offline = false, canDrain = false) {
    if (this.backoff || this.disposed) return;
    const retries = this.state.retries + 1;
    this.forceHls = Boolean(
      this.state.transport === 'FLV' && this.info?.hlsProxyUrls?.length && retries % 2 === 0,
    );
    // A transport disconnect can leave seconds of good frames in MSE.
    // Withdraw readiness now but let the on-air video run until the desk
    // has time to cut. Decoder errors cannot safely use this path.
    if (
      canDrain &&
      this.primed &&
      this.settings.visible &&
      !this.video.paused &&
      !this.video.error &&
      this.video.readyState >= 2
    ) {
      const remaining = bufferedWindow(this.video)?.end - this.video.currentTime;
      if (remaining > 1.1) {
        this.update({ ready: false, retries, error: reason });
        this.backoff = setTimeout(() => this.open(), Math.min(4500, (remaining - 0.35) * 1000));
        return;
      }
    }
    this.release();
    this.update({ status: offline ? 'offline' : 'retry', ready: false, error: reason, retries });
    const wait = offline ? 27000 : Math.min(12000, 650 * 2 ** Math.min(5, retries - 1));
    this.backoff = setTimeout(() => this.open(), wait);
  }

  wake(now = Date.now()) {
    if (this.disposed || (!this.settings.visible && !this.settings.audible)) return;
    if (this.lastWake && now - this.lastWake < 1500) return;
    this.lastWake = now;
    // Expedite a failed program/voice source, leaving quiet rooms, valid
    // playback and a partially drained standby alone.
    if (this.backoff && this.state.status === 'retry') return this.open();
    if (!this.backoff && this.state.status !== 'offline' && now - this.lastPacket > 9000) this.tick();
  }

  tick() {
    if (this.disposed) return;
    if (this.backoff) {
      // A replacement camera is on air. The old stream can reconnect
      // immediately instead of waiting for its visible tail to elapse.
      if (!this.settings.visible && this.state.status === 'playing') this.open();
      return;
    }
    const v = this.video;
    const now = Date.now();
    const hls = this.state.transport === 'HLS';
    const window = bufferedWindow(v, hls);
    const { entry, visible, audible } = this.settings;
    const targetLag = entry?.syncTargetLagSec || 0;
    if (!window || v.readyState < 1) {
      // The local FLV header is sent with a keyframe. A partial initial
      // track can leave MSE empty indefinitely. Retry once within the
      // normal pre-roll, without cutting short a slow upstream connection.
      const partial =
        !hls &&
        !window &&
        !this.state.retries &&
        !this.primed &&
        this.firstMetaAt != null &&
        now - this.firstMetaAt > 3400 &&
        !globalThis.document?.hidden;
      if (partial || now - this.opened > 14500) this.recover('等待首帧超时');
      return;
    }
    const { start, end } = window;
    if (end > this.lastEdge + 0.01) {
      this.lastEdge = end;
      this.lastPacket = now;
      // Smooth stepwise HLS playlist updates between segment arrivals.
      const arrival = now - end * 1000;
      if (this.liveAnchor === null || Math.abs(arrival - this.liveAnchor) > 4500)
        this.liveAnchor = arrival;
      else this.liveAnchor = Math.min(this.liveAnchor + 45, arrival);
    }
    if (now - this.lastPacket > 9000) return this.recover('画面停止更新');
    const origin = clockOrigin(this.meta, entry);
    const locked = Boolean(origin && ['clock', 'audio', 'hud'].includes(entry?.syncSource));
    observeCutClock(this, entry, locked ? origin : null, now);
    const baseDelay = targetLag - (entry?.leadMs || 0) / 1000;
    const changed = this.baseDelay != null && Math.abs(baseDelay - this.baseDelay) > 0.5;
    if (changed) this.primed = false;
    this.baseDelay = baseDelay;
    const plan = playbackPlan({
      start,
      end,
      current: v.currentTime,
      targetLag,
      now,
      mediaOrigin: origin ?? (hls ? this.liveAnchor : null),
      precise: origin != null,
      followVoice:
        locked &&
        this.settings.followVoice &&
        !audible &&
        v.muted &&
        !v.paused &&
        !v.seeking &&
        v.readyState >= 2 &&
        !globalThis.document?.hidden,
      shortWindow: hls && now - this.opened > Math.max(10000, targetLag * 1000 + 1500),
      rejoin: this.skewSince && now - this.skewSince > 4500 && now - this.lastCorrection > 14000,
      visible: visible || audible,
      primed: this.primed,
      initialLock: locked && !this.locked,
    });
    v.dataset.holding = String(plan.wait === true);
    if (plan.wait) {
      if (now - this.opened > 40000 && this.lastTime === -1)
        return this.recover('当前线路无法建立同步缓冲');
      if (!v.paused) v.pause();
      audioEngine.enforceSingle(this.id);
      this.lastProgress = now;
      this.update({ status: 'warming', ready: false, progress: Math.floor(plan.progress * 100) });
      return;
    }
    if (locked) this.locked = true;
    if (targetLag && Math.abs(plan.error) >= 1.55 && !v.seeking && !plan.limited) this.skewSince ||= now;
    else this.skewSince = 0;
    v.preservesPitch = true;
    if (plan.seek != null && !v.seeking) {
      v.currentTime = plan.seek;
      if (this.primed) rememberCutSeek(this, plan.seek, now);
      this.lastCorrection = now;
      this.skewSince = 0;
      this.lastWait = now;
    }
    if (changeRate(v.playbackRate, plan.rate, now - this.lastRateChange)) {
      v.playbackRate = plan.rate;
      this.lastRateChange = now;
    }
    this.primed = true;
    // play() can be queued while the seek is completing. Waiting for the
    // next poll adds a quarter-second at cold start and on late joins.
    if (v.paused && !this.playing) {
      this.playing = true;
      audioEngine.enforceSingle(this.id);
      Promise.resolve(audioEngine.requestPlay(this.id, v)).finally(() => {
        this.playing = false;
      });
    }
    if (Math.abs(v.currentTime - this.lastTime) > 0.015) {
      this.lastProgress = now;
      this.lastTime = v.currentTime;
    }
    const stuck = now - this.lastProgress;
    if (stuck > 7800 && !document.hidden) return this.recover('画面无响应');
    const ready =
      !v.paused && !v.seeking && v.readyState >= 2 && stuck < 1300 && end - v.currentTime > 0.2;
    const safe = ready && !plan.limited && (!targetLag || Math.abs(plan.error) < 0.75);
    const stats = v.getVideoPlaybackQuality?.();
    const patch = {
      status: ready ? 'playing' : 'buffering',
      ready: safe,
      height: v.videoHeight || 0,
      calibrated: Boolean(origin),
      limited: Boolean(plan.limited),
      dropped: stats?.droppedVideoFrames || 0,
      skew: Math.round(plan.error * 1000),
      lag: Math.round((end - v.currentTime) * 10) / 10,
    };
    const count = stats?.totalVideoFrames ?? v.webkitDecodedFrameCount;
    if (Number.isFinite(count) && ready) {
      const sample = this.fpsSample;
      if (!sample || now - sample.time >= 1800) {
        if (sample && count > sample.count) {
          patch.fps = Math.round(((count - sample.count) * 1000) / (now - sample.time));
        }
        this.fpsSample = { count, time: now };
      }
    } else this.fpsSample = null;
    // A cut must not be delayed by UI metrics updates.
    if (
      this.state.ready !== safe ||
      this.state.status !== patch.status ||
      patch.fps ||
      !this.sampledAt ||
      now - this.sampledAt > 950
    ) {
      this.sampledAt = now;
      this.update(patch);
    }
  }

  position() {
    const v = this.video;
    if (!this.meta || !this.primed || v.seeking || v.readyState < 2 || !Number.isFinite(v.currentTime))
      return null;
    return {
      relayId: this.meta.relayId,
      mediaMs: this.meta.firstDts + Math.round(v.currentTime * 1000),
    };
  }

  destroy() {
    this.disposed = true;
    this.detach();
    for (const off of this.hooks) off();
    clearInterval(this.timer);
    this.release();
  }
}
