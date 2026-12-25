"""A short decoder test signal. All packets go to stdout, no files or network."""

import io
import os
import sys
from fractions import Fraction

import av
import numpy as np


def pattern(width=640, height=360, seconds=6, rate=24):
    target = io.BytesIO()
    samples = 48000 // rate
    rng = np.random.default_rng(301)
    with av.open(target, mode="w", format="flv") as out:
        video = out.add_stream("libx264", rate=rate)
        video.cctx.width = width
        video.cctx.height = height
        video.cctx.pix_fmt = "yuv420p"
        video.cctx.options = {
            "preset": "ultrafast",
            "tune": "zerolatency",
            "g": str(rate),
            "sc_threshold": "0",
        }
        audio = out.add_stream("aac", rate=48000)
        audio.cctx.layout = "stereo"
        for i in range(seconds * rate):
            rgb = np.full((height, width, 3), [27, 42, 59], dtype=np.uint8)
            rgb[::40, :] = [37, 57, 76]
            rgb[:, ::40] = [37, 57, 76]
            x = i * (width - 48) // (seconds * rate)
            rgb[height // 2 - 20 : height // 2 + 20, x : x + 48] = [71, 214, 185]
            frame = av.VideoFrame.from_ndarray(rgb, format="rgb24")
            frame.pts = i
            frame.time_base = Fraction(1, rate)
            for packet in video.encode(frame):
                out.mux(packet)
            # A low-level non-musical test signal exercises both audio channels.
            signal = rng.integers(-320, 320, (1, samples * 2), dtype=np.int16)
            block = av.AudioFrame.from_ndarray(signal, format="s16", layout="stereo")
            block.sample_rate = 48000
            block.pts = i * samples
            block.time_base = Fraction(1, 48000)
            for packet in audio.encode(block):
                out.mux(packet)
        for stream in [video, audio]:
            for packet in stream.encode(None):
                out.mux(packet)
    return target.getvalue()


if __name__ == "__main__":
    presets = {"360": (640, 360, 24), "720": (1280, 720, 30), "1080": (1920, 1080, 30)}
    width, height, rate = presets[os.environ.get("FIXTURE_HEIGHT", "360")]
    sys.stdout.buffer.write(pattern(width, height, rate=rate))
