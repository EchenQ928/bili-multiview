"""Support a visual kill candidate with time-localized spectral evidence.

The feed is mandatory. Speech, a shout or a single shot alone cannot trigger
a kill. Only reduced frequency-band contrast is retained, never PCM samples
beyond a 50 ms analysis window.
"""

from collections import deque

import numpy as np

from spike_audio import SpikeAudio

# Salient bands measured on the supplied historical clips. Different weapon
# cosmetics have different effects. Unfamiliar sounds return "unconfirmed".
CENTERS = (660, 750, 880, 1320, 1770, 1990, 2110)


class CueDetector:
    def __init__(self):
        self.frames = deque(maxlen=48)
        self.spike = SpikeAudio()
        self.rate = 0
        self.used = {}
        self.partial = np.empty(0, dtype=np.float32)

    def accept(self, frame):
        if not frame.sample_rate or frame.pts is None or frame.sample_rate < 8000:
            return
        if self.rate != frame.sample_rate:
            self.__init__()
            self.rate = frame.sample_rate
            self.n = self.rate // 20
            self.window = np.hanning(self.n)
        data = frame.to_ndarray()
        if frame.format.is_planar:
            mono = data.mean(axis=0, dtype=np.float32)
        else:
            mono = data.reshape(-1, len(frame.layout.channels)).mean(axis=1, dtype=np.float32)
        if np.issubdtype(data.dtype, np.integer):
            mono /= np.iinfo(data.dtype).max
        pts = float(frame.pts * frame.time_base) * 1000 - len(self.partial) * 1000 / self.rate
        signal = np.concatenate([self.partial, mono])
        while len(signal) >= self.n:
            chunk, signal = signal[: self.n], signal[self.n :]
            spectrum = np.abs(np.fft.rfft(chunk * self.window)) / self.n
            self.frames.append((pts, self.features(spectrum)))
            self.spike.observe(pts, spectrum)
            pts += 1000 * self.n / self.rate
        self.partial = signal

    @staticmethod
    def features(spectrum):
        # Contrast relative to neighbouring bins rejects broadband explosions.
        power = np.log(spectrum[:125] + 1e-7)
        values = []
        for center in CENTERS:
            mid = round(center / 20)
            peak = max(power[mid - 1 : mid + 2])
            local = (np.mean(power[mid - 8 : mid - 2]) + np.mean(power[mid + 3 : mid + 9])) / 2
            values.append(float(peak - local) if peak > -10.8 else 0.0)
        return values

    def score(self, pts, consume=False):
        # Look for a new narrow-band onset near the first visual change, not
        # a constant tone, a music bed or peaks anywhere inside a long window.
        before = [row for t, row in self.frames if pts - 1150 <= t < pts - 420]
        block = [(t, row) for t, row in self.frames if pts - 375 <= t < pts + 470]
        during = [row for _, row in block]
        if len(before) < 7 or len(during) < 8:
            return 0.0
        baseline = np.mean(before, axis=0)
        windows = np.lib.stride_tricks.sliding_window_view(np.array(during), 8, axis=0)
        peak = windows.mean(axis=2)
        growth = peak - baseline
        # A sudden loud consonant or rifle burst can briefly dominate a
        # band. Constrain both total dispersion and adjacent-frame variation
        # so an arbitrarily loud transient cannot override poor stability.
        roughness = np.abs(np.diff(windows, axis=2)).mean(axis=2)
        steady = np.minimum(0.95 - windows.std(axis=2), 1.12 - roughness)
        support = np.minimum(np.minimum(peak - 1.08, growth - 0.58), steady)
        if consume:
            # A rapid pair of killfeed rows can share 0.5 s of sound.
            # One sustained cue only votes for the first row. A distinct
            # frequency band can still corroborate the next elimination.
            times = np.array([t for t, _ in block[: len(windows)]])
            for band, stamp in self.used.items():
                if pts - stamp > 1750:
                    continue
                # Require the previous tone to decay before another crest.
                quiet = [t for t, row in self.frames if t >= stamp + 360 and row[band] < 0.85]
                reset = quiet[1] if len(quiet) >= 2 else float("inf")
                support[times <= reset, band] = -1.0
        start, band = np.unravel_index(support.argmax(), support.shape)
        score = round(float(np.clip(support[start, band] * 1.8, 0, 1)), 2)
        if consume and score >= 0.60:
            self.used[band] = block[start][0]
        return score
