"""Decode an existing coach AAC track for the local Web Audio output.

Frames keep their relay PTS. There is no video renderer, model or disk writer
in this process. The stdout protocol is length (u32), PTS + relay origin in ms (2 f64), s16le
48 kHz stereo, grouped in ~100 ms blocks.
"""

import struct
import sys

import av

if __package__:
    from .audio_convert import StreamingResampler, at_48k
else:
    from audio_convert import StreamingResampler, at_48k


def write_block(output, pts, payload):
    output.write(struct.pack("<Idd", len(payload), pts, 0.0))
    output.write(payload)
    output.flush()
    payload.clear()


def audio_blocks(container):
    stream = container.streams.audio[0]
    resampler = StreamingResampler(format="s16", layout="stereo", rate=48000)
    for packet in container.demux(stream):
        for frame in packet.decode():
            yield from resampler.resample(frame)
    yield from resampler.resample(None)


def decode(source, output):
    with av.open(
        source, timeout=(12, 10), options={"analyzeduration": "250000", "probesize": "65536"}
    ) as container:
        payload = bytearray()
        pts = None
        end = None
        for block in audio_blocks(container):
            if block.pts is None:
                continue
            # Count complete samples before coalescing. A late duplicate
            # must neither be played twice nor move the clock backwards.
            at = at_48k(round(block.pts * block.time_base * 48000), end)
            skip = max(0, end - at) if end is not None else 0
            if skip >= block.samples:
                continue
            end = at + block.samples
            t = (at + skip) / 48
            if pts is not None and abs(t - pts - len(payload) / 192) > 70:
                write_block(output, pts, payload)
                pts = None
            if pts is None:
                pts = t
            payload.extend(memoryview(block.planes[0])[skip * 4 : block.samples * 4])
            if len(payload) >= 19200:
                write_block(output, pts, payload)
                pts = None
        if payload:
            write_block(output, pts, payload)


if __name__ == "__main__":
    decode(sys.argv[1], sys.stdout.buffer)
