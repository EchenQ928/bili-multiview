"""Decode an existing coach AAC track for the local Web Audio output.

Frames keep their relay PTS. There is no video renderer, model or disk writer
in this process. The stdout protocol is length (u32), PTS + relay origin in ms (2 f64), s16le
48 kHz stereo, grouped in ~100 ms blocks.
"""

import struct
import sys

import av


def decode(source, output):
    with av.open(
        source, timeout=(12, 10), options={"analyzeduration": "250000", "probesize": "65536"}
    ) as container:
        stream = container.streams.audio[0]
        resampler = av.AudioResampler(format="s16", layout="stereo", rate=48000)
        payload = bytearray()
        pts = None
        for packet in container.demux(stream):
            for frame in packet.decode():
                for block in resampler.resample(frame):
                    if block.pts is None:
                        continue
                    t = float(block.pts * block.time_base) * 1000
                    if pts is not None and abs(t - pts - len(payload) / 192) > 70:
                        payload.clear()
                        pts = None
                    if pts is None:
                        pts = t
                    payload.extend(bytes(block.planes[0])[: block.samples * 4])
                    if len(payload) >= 19200:
                        output.write(struct.pack("<Idd", len(payload), pts, 0.0))
                        output.write(payload)
                        output.flush()
                        payload.clear()
                        pts = None


if __name__ == "__main__":
    decode(sys.argv[1], sys.stdout.buffer)
