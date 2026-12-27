"""Long-lived vision and audio analysis worker. The Node relay owns all media."""

import base64
import json
import signal
import sys
import threading
import time
from collections import deque

import av
import cv2
import numpy as np

from embedded_replay import picture_key
from kill_cue import CueDetector
from relay_clock import relay_id
from sync_audio import AudioEnvelope, correlate_rooms
from vision import REFERENCES, ValorantHudAnalyzer

write_lock = threading.Lock()
watchers = {}
audio_lock = threading.Lock()
envelopes = {}


class DecodeBudget:
    """Temporarily drop non-key analysis frames under sustained backlog.

    Track the best arrival-to-PTS delta in a moving time window so a network
    outage cannot permanently demote a healthy camera. Playback is independent.
    """

    def __init__(self):
        self.samples = deque()
        self.key_only = False
        self.changed = None
        self.since = None

    def update(self, now, media_ms):
        lag = now - media_ms
        if self.changed is None:
            self.changed = now
        while self.samples and self.samples[0][0] < now - 16000:
            self.samples.popleft()
        while self.samples and self.samples[-1][1] >= lag:
            self.samples.pop()
        self.samples.append((now, lag))
        excess = lag - self.samples[0][1]
        relevant = excess < 650 if self.key_only else excess > 2400
        if relevant:
            if self.since is None:
                self.since = now
            wait = 3200 if self.key_only else 850
            if now - self.since >= wait and now - self.changed >= 6200:
                self.changed, self.since = now, None
                self.key_only = not self.key_only
        else:
            self.since = None
        return self.key_only


def emit(kind, **data):
    line = json.dumps(
        dict(type=kind, **data),
        ensure_ascii=False,
        allow_nan=False,
        separators=(",", ":"),
        default=lambda o: o.item(),
    )
    with write_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def analyze_source(config, stop, publish=None):
    publish = publish or emit
    rid, token = config["roomId"], config["token"]
    coach = bool(config.get("isCoach"))
    analysis = ValorantHudAnalyzer(rid, is_coach=coach)
    audio = AudioEnvelope()
    cue = None if coach else CueDetector()
    pending = deque()

    def flush(media_now, next_frame=None):
        while pending and pending[0]["mediaMs"] <= media_now - 520:
            packet = pending.popleft()
            if packet.get("spikePlanted") and packet.get("hudVisible") and not coach:
                cadence = cue.spike.cadence(packet["mediaMs"])
                if cadence:
                    packet["spikeBeatMs"] = cadence
            if cue is not None and packet.get("selfKillByFeed"):
                strength = cue.score(packet["mediaMs"], consume=True)
                following = list(pending) + ([next_frame] if next_frame else [])
                badge = packet.get("killEmblemPulse") or any(
                    other.get("killEmblemPulse") and other["mediaMs"] - packet["mediaMs"] < 540
                    for other in following
                )
                packet["killAudioScore"] = strength
                packet["killAudioChime"] = strength >= 0.60
                packet["killEmblemPulse"] = bool(badge)
                duel = any(packet.get(key) for key in ("shooting", "enemyInSight", "takingDamage"))
                packet["killBanner"] = bool(
                    badge or (duel and packet["selfConfidence"] >= 0.75 and strength >= 0.60)
                )
            publish("telemetry", **identity, **packet)

    interval = 900 if coach else 300
    protect_to = 0
    options = {"analyzeduration": "500000", "probesize": "524288"}
    with av.open(config["url"], timeout=(14, 10), options=options) as container:
        video = container.streams.video[0]
        audio_track = next(iter(container.streams.audio), None)
        video.codec_context.thread_count = 1
        video.codec_context.skip_frame = "NONKEY" if coach else "NONREF"
        if stop.is_set():
            return
        generation = relay_id(container)
        identity = {} if generation is None else {"relayId": generation}
        publish("source_status", roomId=rid, token=token, status="live", **identity)
        with audio_lock:
            envelopes[rid] = (config["team"], token, audio, generation)
        previous = -float("inf")
        opened = int(time.time() * 1000)
        seen = None
        key_only = coach
        budget = DecodeBudget()
        for packet in container.demux([video] + ([audio_track] if audio_track else [])):
            if stop.is_set():
                break
            if packet.dts is None:
                continue
            now = int(time.time() * 1000)
            if packet.stream == audio_track:
                for frame in packet.decode():
                    rms = audio.push(frame, now)
                    if not coach:
                        cue.accept(frame)
                    if rms is not None:
                        analysis.update_audio_rms(rms)
                continue
            for frame in packet.decode():
                if frame.pts is None:
                    continue
                media_ms = round(frame.pts * float(frame.time_base) * 1000)
                if seen is None:
                    seen = media_ms
                # If the CPU cannot keep up, protect playback and the audio clock.
                if not coach:
                    only_keys = budget.update(time.monotonic_ns() // 1_000_000, media_ms)
                    if only_keys != key_only:
                        key_only = only_keys
                        video.codec_context.skip_frame = "NONKEY" if key_only else "NONREF"
                cadence = analysis_interval(stop, interval, media_ms, protect_to)
                if media_ms - previous < cadence:
                    continue
                previous = media_ms
                screen = frame.reformat(width=1280, height=720, format="bgr24").to_ndarray()
                telemetry, floor = analysis.analyze_frame(screen, opened + media_ms - seen)
                if not coach:
                    if high_priority(telemetry):
                        protect_to = media_ms + 1750
                    telemetry["analysisIntervalMs"] = cadence
                if not coach and telemetry.get("hudVisible"):
                    telemetry["picture"] = picture_key(screen)
                    radar = telemetry.get("minimap") or {}
                    if (
                        floor is not None
                        and radar.get("valid")
                        and radar.get("layout")
                        and radar.get("selfPt")
                        and telemetry.get("gamePhase") == "live"
                    ):
                        # A transient one-bit walkability grid, no player
                        # portraits. Never part of a public snapshot.
                        lanes = cv2.resize(floor, (64, 64), interpolation=cv2.INTER_NEAREST) > 0
                        telemetry["lanes"] = base64.b64encode(np.packbits(lanes).tobytes()).decode(
                            "ascii"
                        )
                telemetry.update(ts=now, mediaMs=media_ms, token=token, keyOnly=key_only)
                flush(media_ms, telemetry)
                pending.append(telemetry)
        if not stop.is_set():
            flush(float("inf"))


def watch(config, stop):
    rid, token = config["roomId"], config["token"]
    failures = 0
    while not stop.is_set():
        emit("source_status", roomId=rid, token=token, status="connecting")
        try:
            analyze_source(config, stop)
            failures = 0
        except Exception as error:
            failures += 1
            if not stop.is_set():
                emit(
                    "source_status",
                    roomId=rid,
                    token=token,
                    status="reconnecting",
                    message=type(error).__name__,
                )
        finally:
            with audio_lock:
                if envelopes.get(rid, (None, None))[1] == token:
                    envelopes.pop(rid, None)
        stop.wait(min(10.0, 1.0 + 1.5 * failures))


def audio_sync_loop():
    history = {}
    while True:
        time.sleep(2)
        with audio_lock:
            snap = {
                rid: (team, token, env.snapshot())
                for rid, (team, token, env, _) in envelopes.items()
            }
            generations = {rid: item[3] for rid, item in envelopes.items()}
        if len(snap) < 2:
            continue
        try:
            edges = correlate_rooms(snap, int(time.time() * 1000), history, generations)
            if edges:
                emit("audio_edges", edges=edges)
        except Exception as error:
            emit("director_error", message=type(error).__name__)


def high_priority(f):
    return (
        not f.get("hudVisible")
        or f.get("gamePhase") != "live"
        or any(
            f.get(k)
            for k in (
                "shooting",
                "takingDamage",
                "enemyInSight",
                "objective",
                "killBanner",
                "selfKillByFeed",
                "killEmblemPulse",
            )
        )
        or (f.get("minimap") or {}).get("selfImminent")
        or any(
            isinstance(f.get(key), list) and len(f[key]) <= 2 for key in ("aliveEnemies", "aliveAllies")
        )
    )


def analysis_interval(stop, regular, now, protect_to):
    if regular != 300 or now <= protect_to:
        return regular
    return 480 if getattr(stop, "interval_ms", 300) == 480 else regular


def handle_cmd(msg):
    op = msg.get("cmd")
    if op == "clear_all":
        for stop in watchers.values():
            stop.set()
        watchers.clear()
    elif op == "cadence":
        stop = watchers.get(int(msg["roomId"]))
        if (
            stop
            and msg.get("token") == getattr(stop, "token", None)
            and msg.get("intervalMs") in (300, 480)
        ):
            stop.interval_ms = msg["intervalMs"]
    elif op in ("watch", "unwatch"):
        rid = int(msg["roomId"])
        old = watchers.pop(rid, None)
        if old:
            old.set()
        if op == "watch":
            stop = threading.Event()
            stop.token = msg["token"]
            stop.interval_ms = msg.get("intervalMs", 300)
            watchers[rid] = stop
            threading.Thread(target=watch, args=(msg, stop), daemon=True).start()


def update_references():
    # The initial asset fetch has a 120-second deadline. No file I/O in the frame loop.
    for _ in range(32):
        if REFERENCES.complete:
            return
        time.sleep(4)
        try:
            REFERENCES.refresh()
        except (OSError, cv2.error):
            continue


def main():
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    threading.Thread(target=audio_sync_loop, daemon=True).start()
    if not REFERENCES.complete:
        threading.Thread(target=update_references, daemon=True).start()
    emit("director_worker_ready")
    for line in sys.stdin:
        try:
            handle_cmd(json.loads(line))
        except Exception as error:
            emit("director_error", message=type(error).__name__)


if __name__ == "__main__":
    main()
