"""Recognize the spacing of spike beeps in the incoming game mix.

Use the two spectral peaks observed together in the local match footage.
An isolated tone, a loud shot, or a continuing whistle cannot set a pace.
No remaining time is inferred from a cadence.
"""

from collections import deque

import numpy as np


class SpikeAudio:
    def __init__(self):
        self.samples = deque(maxlen=125)

    def observe(self, pts, spectrum):
        if len(spectrum) < 211:
            return

        # Each 50 ms FFT bin spans 20 Hz. Both the 2 and 4 kHz peaks
        # should stand above their local background at the same time.
        def contrast(k):
            if spectrum[k] < 0.000022 or spectrum[k] < max(spectrum[k - 1], spectrum[k + 1]) * 0.91:
                return -1.0
            energy = np.log(spectrum[k - 9 : k + 10] + 1e-7)
            return float(energy[9] - (energy[:7].mean() + energy[-7:].mean()) / 2)

        high = contrast(200)
        low = contrast(100) if high > 1.5 else -1.0
        strong = high > 2.7 and low > 2.1
        self.samples.append((pts, high > 1.5 and low > 0.80 and high + low > 3.25, strong))

    def cadence(self, now):
        bursts = []
        start = end = None
        clear = False
        for t, active, strong in self.samples:
            if t < now - 4800:
                continue
            if t + 50 > now:
                break
            if active and start is not None and t - end <= 108:
                end = t
                clear |= strong
                continue
            if start is not None and (active or t - end > 100):
                if end - start <= 166 and (clear or end - start >= 40):
                    bursts.append((start + end) / 2)
                start = None
            if active:
                start = end = t
                clear = strong
        # Treat only completed, short bursts as observations. Require the
        # latest three to recur regularly and expire after one missed beat.
        if len(bursts) < 3:
            return None
        a, b, c = bursts[-3:]
        for period in (1000, 500, 250):
            if now - c > period + 340:
                continue
            if max(abs(c - b - period), abs(b - a - period)) <= min(95, period * 0.18):
                return period
        return None
