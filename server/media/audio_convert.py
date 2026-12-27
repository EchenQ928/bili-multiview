"""Normalize one media timeline even if its encoder changes input format."""

import av


def at_48k(measured, cursor):
    """Follow the decoded samples through integer-ms FLV rounding (48 samples + 2)."""
    if cursor is not None and abs(measured - cursor) <= 50:
        return cursor
    return measured


class StreamingResampler:
    """Drain the previous filter before accepting audio with a new input format."""

    def __init__(self, *, format, layout, rate):
        self.target = dict(format=format, layout=layout, rate=rate)
        self.input = None
        self.converter = None

    def resample(self, frame):
        if frame is None:
            if self.converter is None:
                return []
            tail = self.converter.resample(None)
            self.converter = self.input = None
            return tail

        key = (frame.sample_rate, frame.layout.name, frame.format.name, frame.time_base)
        if self.input == key:
            return self.converter.resample(frame)
        tail = self.resample(None)
        self.converter = av.AudioResampler(**self.target)
        self.input = key
        return tail + self.converter.resample(frame)
