"""Match shared team speech on the media clock.

A 50 ms Hann window slides by 25 ms. Only spectral changes in the speech
bands survive. This keeps local gunshots or microphone gain from dominating
the match as they can when correlating overall loudness.
"""

from collections import deque

import numpy as np

from media.audio_convert import StreamingResampler

STEP_MS = 25
SAMPLE_RATE = 8000
HOP = SAMPLE_RATE * STEP_MS // 1000
WIDTH = HOP * 2
SIZE = 960  # 24 seconds
FFT_SIZE = 2048  # >= 2*SIZE-1
BANDS = 65
WINDOW = np.hanning(WIDTH).astype("float32")
SMOOTH = np.hanning(11).astype("float32")
SMOOTH /= SMOOTH.sum()


class AudioEnvelope:
    def __init__(self):
        self.buckets = deque(maxlen=SIZE)
        self.origin = None
        self.anchors = deque()
        self.resampler = StreamingResampler(format="fltp", layout="mono", rate=SAMPLE_RATE)
        self.tail = np.empty(0, dtype="float32")
        self.next_pts = None

    def push(self, frame, now):
        if frame.pts is None or not frame.sample_rate:
            return None
        pts = frame.pts * float(frame.time_base) * 1000
        if self.next_pts is not None:
            gap = pts - self.next_pts
            if abs(gap) > 2000:
                self.__init__()
            elif abs(gap) > 30:
                self.tail = np.empty(0, dtype="float32")
        self.next_pts = pts + frame.samples * 1000 / frame.sample_rate
        anchor = now - pts
        while self.anchors and self.anchors[-1][1] >= anchor:
            self.anchors.pop()
        self.anchors.append((now, anchor))
        while now - self.anchors[0][0] > 20000:
            self.anchors.popleft()
        self.origin = self.anchors[0][1]
        rms = None
        for block in self.resampler.resample(frame):
            samples = block.to_ndarray()[0]
            if not len(samples):
                continue
            rms = float(np.sqrt(np.mean(samples * samples)))
            at = block.pts * float(block.time_base) * 1000 if block.pts is not None else pts
            at -= len(self.tail) * 1000 / SAMPLE_RATE
            signal = np.concatenate([self.tail, samples])
            while len(signal) >= WIDTH:
                spectrum = np.abs(np.fft.rfft(signal[:WIDTH] * WINDOW))[5:200] / WIDTH
                power = np.sqrt(np.sum(spectrum.reshape(BANDS, 3) ** 2, axis=1))
                self.buckets.append((at, np.log(power + 1e-5)))
                at += STEP_MS
                signal = signal[HOP:]
            self.tail = signal
        return rms

    def snapshot(self):
        return self.origin, list(self.buckets)


class Signature:
    """Precompute per stream once, irrespective of the number of pairs."""

    def __init__(self, origin, times, samples):
        self.origin = origin
        self.start = times[0]
        indices = np.rint((times - times[0]) / STEP_MS).astype(int)
        smooth = np.zeros_like(samples)
        padded = np.pad(samples, [(5, 5), (0, 0)], mode="edge")
        for i, k in enumerate(SMOOTH):
            smooth += k * padded[i : i + len(samples)]
        residual = samples - smooth
        residual -= 0.65 * residual.mean(axis=1, keepdims=True)
        n = int(indices[-1]) + 1
        rows = np.zeros((n, BANDS), dtype="float32")
        rows[indices] = residual
        self.power = np.sum(rows * rows, axis=1, dtype="float64")
        self.mask = (self.power > 0.05).astype("float64")
        self.fft = np.fft.rfft(rows, FFT_SIZE, axis=0)


def signature(snapshot):
    origin, buckets = snapshot
    if origin is None or len(buckets) < 84:
        return None
    until = buckets[-1][0]
    window = [(ts, row) for ts, row in buckets if 0 <= until - ts < (SIZE - 1) * STEP_MS]
    if len(window) < 84:
        return None
    times = np.array([ts for ts, _ in window])
    if np.any(np.diff(times) < 0):
        return None
    return Signature(origin, times, np.array([row for _, row in window]))


def match_tracks(ref, target, prior=None):
    """Return target minus reference in *media* milliseconds and confidence."""
    if ref is None or target is None:
        return None
    n, m = len(ref.mask), len(target.mask)
    cross = np.fft.irfft(np.sum(target.fft * np.conj(ref.fft), axis=1), n=FFT_SIZE)
    lags = np.arange(1 - n, m)
    dt = lags * STEP_MS + target.start - ref.start
    delta = dt + target.origin - ref.origin
    overlap = np.correlate(target.mask, ref.mask, "full")
    power_a = np.correlate(target.mask, ref.power, "full")
    power_b = np.correlate(target.power, ref.mask, "full")
    denom = np.sqrt(np.maximum(0, power_a * power_b))
    scores = cross[lags] / np.maximum(denom, 0.001)
    scores[(np.abs(delta) > 15500) | (overlap < 84) | (denom < 5)] = -1
    ranked = scores * np.minimum(1, np.sqrt(overlap / 160))
    best = int(np.argmax(ranked))
    other = float(ranked[np.abs(lags - lags[best]) > 5].max(initial=0.0))
    if ranked[best] - other < 0.042:
        # A repeated sound may produce equally strong peaks. Only follow an
        # existing recent lock if one of the peaks still supports it.
        if prior is None:
            return None
        near = np.abs(dt - prior) <= 200
        idx = int(np.argmax(np.where(near, ranked, -1)))
        if not near[idx] or ranked[idx] < 0.17 or ranked[best] - ranked[idx] > 0.042:
            return None
        best = idx
    if scores[best] < 0.135 or ranked[best] < 0.12:
        return None
    return round(float(dt[best])), round(min(1.0, float(scores[best]) * 2.9), 3)


def correlate_rooms(snapshots, now, history=None, generations=None):
    generations = generations or {}
    if history is None:
        history = {}
    for key, (_, stamp) in list(history.items()):
        if now - stamp > 10000:
            history.pop(key, None)
    available, edges = [], []
    for room, (team, token, snapshot) in sorted(snapshots.items()):
        current = signature(snapshot)
        if current is None:
            continue
        for other, other_team, other_token, reference in available:
            if team != other_team:
                continue
            a, b = generations.get(other), generations.get(room)
            key = (other, other_token, room, token)
            if a is not None or b is not None:
                key += (a, b)
            prior = history.get(key)
            match = match_tracks(reference, current, prior[0] if prior else None)
            if match:
                delta, confidence = match
                if confidence >= 0.52:
                    history[key] = (delta, now)
                edge = dict(
                    a=other,
                    b=room,
                    tokenA=other_token,
                    tokenB=token,
                    mediaDeltaMs=delta,
                    confidence=confidence,
                )
                if a is not None or b is not None:
                    edge.update(relayA=a, relayB=b)
                edges.append(edge)
        available.append((room, team, token, current))
    return edges
