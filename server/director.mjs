import { localSource } from './media/paths.mjs';
import { deliver, STATE_LIMIT } from './viewerDelivery.mjs';
import { VisionWorker } from './director/worker.mjs';
import { Synchronizer } from './director/sync.mjs';
import { PlaybackLoad, protectPicture } from './director/load.mjs';
import { MatchTimeline, sampleMatch } from './director/timeline.mjs';
import { chooseCamera } from './director/camera.mjs';
import { distinctCameras } from './director/mirrors.mjs';
import { matchGroup, resolveScore } from './director/cohort.mjs';

import { normalizeSquad } from './director/roster.mjs';
import { refreshOrigin, acceptFrame } from './director/telemetry.mjs';
import { confirmedSources, pendingRelay } from './director/generation.mjs';
import { broadcastState } from './director/snapshot.mjs';

export class DirectorHub {
  constructor(port, pool, { worker, autoTick = true } = {}) {
    this.port = port;
    this.pool = pool;
    this.retryWarnings = new Map();
    this.worker =
      worker || new VisionWorker(msg => this.runStep('画面识别', this.handleWorkerMessage, msg));
    this.clients = new Set();
    this.squad = new Map();
    this.sequence = 0;
    this.enabled = false;
    this.delaySec = 8;
    this.autoTick = autoTick;
    this.resetMatch();
  }

  // An uncaught exception on a timer or a child process stream would
  // otherwise shut down all viewers. Only isolate those two entry points.
  runStep(name, task, input) {
    try {
      task.call(this, input);
    } catch {
      const now = Date.now();
      if (now < this.retryWarnings.get(name)) return;
      this.retryWarnings.set(name, now + 15000);
      console.warn(name + '暂时中断，下一次更新时重试');
    }
  }

  resetMatch() {
    if (this.loadLevel >= 2)
      for (const s of this.squad.values()) this.worker.cadence?.(s.roomId, s.token, 300);
    this.sync = new Synchronizer();
    this.match = new MatchTimeline();
    this.load = new PlaybackLoad();
    this.loadLevel = 0;
    this.currentDirectedRoomId = null;
    this.lastSwitchAt = 0;
    this.manual = false;
    this.readyReport = null;
    this.lastState = 0;
  }

  isAvailable() {
    return this.worker.available();
  }
  getVideoPlayers() {
    return [...this.squad.values()].filter(r => !r.isCoach && !r.isOb);
  }
  viewerTime(now = Date.now()) {
    return now - this.delaySec * 1000;
  }

  addClient(ws) {
    const state = JSON.stringify({ type: 'director_state', data: this.getStateSnapshot() });
    if (!deliver(ws, state, STATE_LIMIT)) return false;
    clearTimeout(this.idle);
    this.idle = null;
    this.clients.add(ws);
    return true;
  }

  removeClient(ws) {
    if (!this.clients.delete(ws)) return;
    if (!this.clients.size) {
      this.idle = setTimeout(() => {
        if (!this.clients.size) this.setSquad([]);
      }, 30000);
      this.idle.unref();
    }
  }

  broadcast(obj) {
    if (!this.clients.size) return;
    const raw = JSON.stringify(obj);
    for (const ws of this.clients) deliver(ws, raw, STATE_LIMIT);
  }

  publish() {
    const data = this.getStateSnapshot();
    this.broadcast({ type: 'director_state', data });
    return data;
  }

  setSquad(rooms = [], config = {}) {
    this.lastGroup = null;
    const { desired, players, teams, matchKey } = normalizeSquad(rooms, config, this.matchTeams);
    // Keep history and the shared clock across a late join, a temporary
    // offline room or a coach change. A different matchup starts cleanly.
    const changed = matchKey !== this.matchKey;
    if (changed || !desired.size) this.resetMatch();
    this.matchTeams = desired.size ? teams : null;
    this.matchKey = desired.size ? matchKey : null;
    if (this.currentDirectedRoomId && !players.some(s => s.roomId === this.currentDirectedRoomId)) {
      this.manual = false;
      this.currentDirectedRoomId = null;
      this.lastSwitchAt = 0;
    }
    for (const [id, s] of this.squad) {
      const room = desired.get(id);
      if (!room || s.isCoach !== room.isCoach || s.qn !== room.qn || s.team !== room.team) {
        this.squad.delete(id);
        this.readyReport?.ids.delete(id);
        this.worker.unwatch(id);
      }
    }
    for (const [id, room] of desired) {
      const previous = this.squad.get(id);
      if (previous) {
        Object.assign(previous, room);
        if (changed) {
          previous.frames = [];
          previous.syncConf = 0;
          previous.leadMs = 0;
          previous.lastSync = 0;
          previous.syncSource = 'calibrating';
        }
        continue;
      }
      const token = ++this.sequence;
      this.squad.set(id, {
        ...room,
        token,
        sourceStatus: this.isAvailable() ? 'connecting' : 'unavailable',
        frames: [],
        leadMs: 0,
        syncSource: 'calibrating',
        syncConf: 0,
      });
      this.worker.watch({
        cmd: 'watch',
        roomId: id,
        token,
        team: room.team,
        isCoach: room.isCoach,
        url: localSource(this.port, id, room.qn) + (room.isCoach ? '&clock=audio' : ''),
      });
    }
    this.squad = new Map([...desired.keys()].map(id => [id, this.squad.get(id)]));
    if (desired.size && this.autoTick && !this.tickTimer)
      this.tickTimer = setInterval(() => this.runStep('自动切镜', this.tickDirector), 220);
    if (!desired.size) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.enabled = players.length > 0;
    return this.publish();
  }

  notifyManualOverride(id) {
    if (!this.enabled || !this.getVideoPlayers().some(s => s.roomId === +id)) return;
    this.manual = true;
    this.currentDirectedRoomId = +id;
    this.lastSwitchAt = Date.now();

    return this.publish();
  }

  resumeAutoDirector() {
    // A return to auto mode is not a camera cut. The existing shot still
    // owns its normal minimum duration and can yield to urgent plays.
    this.manual = false;
    return this.publish();
  }

  measure(msg, now = Date.now()) {
    const source = this.squad.get(msg.main);
    if (!this.enabled || !source || source.isCoach || source.isOb) return;
    this.load.observe(msg, now);
  }

  protectProgram(now) {
    this.load.recover(now);
    const level = this.enabled ? this.load.level : 0;
    if (level < 2 && this.loadLevel < 2) {
      this.loadLevel = level;
      return;
    }
    this.loadLevel = level;
    const primary = new Set([this.currentDirectedRoomId, this.load.last?.id, this.load.last?.sound]);
    for (const s of this.squad.values()) {
      if (s.isCoach) continue;
      const protectedSource = level < 2 || protectPicture(s, primary);
      this.worker.cadence?.(s.roomId, s.token, protectedSource ? 300 : 480);
    }
  }

  reportPlayback(ids, now = Date.now()) {
    if (Array.isArray(ids)) this.readyReport = { ids: new Set(ids.slice(0, 12).map(Number)), ts: now };
  }

  handleWorkerMessage(msg, now = Date.now()) {
    if (msg.type === 'audio_edges') {
      for (const source of this.squad.values()) refreshOrigin(source, this.pool);
      this.sync.observeAudio(msg.edges, confirmedSources(this.squad, this.pool), now);
      return;
    }
    const source = this.squad.get(+msg.roomId);
    if (!source || source.token !== msg.token) return;
    if (msg.relayId != null && this.pool.find(source.roomId, source.qn)?.buffer?.id !== msg.relayId)
      return;
    acceptFrame(source, this.pool, msg, now);
  }

  cameras(now, viewerTime) {
    const ready = this.readyReport && now - this.readyReport.ts < 3200 ? this.readyReport.ids : null;
    const roster = this.getVideoPlayers().filter(
      s => !this.sync.waiting(s) && !pendingRelay(s, this.pool.find(s.roomId, s.qn)?.buffer),
    );
    const distinct = distinctCameras(roster, viewerTime, this.currentDirectedRoomId, ready);
    const { players, different } = matchGroup(distinct.players, viewerTime);
    for (const [id, first] of distinct.repeats) if (different.has(first)) different.add(id);
    const score = resolveScore(players, viewerTime, this.match.score, this.matchTeams?.[0]);
    return { players, different, repeats: distinct.repeats, ready, score };
  }

  getStateSnapshot(now = Date.now(), analysis = null) {
    return broadcastState(this, now, analysis ?? this.cameras(now, this.viewerTime(now)));
  }
  tickDirector(now = Date.now()) {
    if (!this.squad.size || (this.idle && !this.clients.size)) return;
    this.protectProgram(now);
    for (const source of this.squad.values()) refreshOrigin(source, this.pool);
    // Use the preceding vote so a clock update cannot validate its own input.
    const confirmed = confirmedSources(this.squad, this.pool);
    this.sync.apply(confirmed, now, this.lastGroup?.different, this.lastGroup?.repeats, this.delaySec);
    const viewerTime = this.viewerTime(now);
    const analysis = this.cameras(now, viewerTime);
    this.lastGroup = { different: analysis.different, repeats: analysis.repeats };
    const { players, ready, score } = analysis;
    const observation = sampleMatch(players, viewerTime);
    if (score) observation.scoreTotal = score[0] + score[1];
    const previousScore = this.match.score;
    const evolution = this.match.update(observation, viewerTime);
    const newMap = previousScore > 0 && this.match.score === 0;
    if (newMap) {
      this.load = new PlaybackLoad();
    }
    const auto = this.enabled && !this.manual;
    const predict = auto && this.loadLevel < 2;
    let cut = false;
    if (auto) {
      const decision = chooseCamera({
        players,
        currentId: this.currentDirectedRoomId,
        viewerTime,
        delaySec: this.delaySec,
        elapsed: now - this.lastSwitchAt,
        phase: this.match.phase,
        ready,
        forecast: predict,
      });
      if (decision && decision.roomId !== this.currentDirectedRoomId) {
        this.currentDirectedRoomId = decision.roomId;
        this.lastSwitchAt = now;
        // Existing clients still receive the compact notification. The
        // new player commits the cut with this same tick's room clocks.
        cut = true;
        this.broadcast({ type: 'director_switch', roomId: decision.roomId, ts: now, withState: true });
      }
    }
    if (cut || now - this.lastState >= 850 || evolution.changed) {
      this.lastState = now;
      if (this.clients.size)
        this.broadcast({ type: 'director_state', data: this.getStateSnapshot(now, analysis) });
    }
  }

  shutdown() {
    clearTimeout(this.idle);
    clearInterval(this.tickTimer);
    this.clients.clear();
    this.squad.clear();
    this.worker.shutdown();
  }
}
