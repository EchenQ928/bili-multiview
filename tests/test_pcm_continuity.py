"""Local coach transport. Exercise the wire bytes without accessing a device."""
import io
import struct
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))
from media import pcm


class CoachTransportTest(unittest.TestCase):
    def render(self, stamps):
        blocks = [
            SimpleNamespace(pts=p, time_base=.001, samples=960,
                            planes=[struct.pack('<hh', i, -i) * 960])
            for i, p in enumerate(stamps)
        ]
        out = io.BytesIO()
        with patch.object(pcm.av, 'open') as source, patch.object(pcm.av, 'AudioResampler') as resample:
            media = source.return_value.__enter__.return_value
            packet = MagicMock()
            packet.decode.return_value = [SimpleNamespace(
                sample_rate=48000, layout=SimpleNamespace(name='stereo'),
                format=SimpleNamespace(name='fltp'), time_base=.001)]
            media.demux.return_value = [packet]
            resample.return_value.resample.side_effect = lambda frame: blocks if frame else []
            pcm.decode(None, out)
        wire = io.BytesIO(out.getvalue())
        rows = []
        while head := wire.read(20):
            size, pts, _ = struct.unpack('<Idd', head)
            payload = wire.read(size)
            self.assertEqual(len(payload), size)
            rows.append((round(pts, 3), list(struct.iter_unpack('<hh', payload))))
        return rows

    def test_repeated_aac_inside_a_coalesced_block(self):
        frames = self.render([0, 20, 20, 40, 60, 80, 90, 110, 130, 150, 170, 190])
        self.assertEqual([x[0] for x in frames], [0, 100])
        self.assertEqual(frames[0][1][1920], (3, -3))
        self.assertEqual(frames[1][1].count((6, -6)), 480)
        self.assertEqual(len(frames[1][1]), 5280)

    def test_small_timestamp_rounding_and_flushing_before_a_hole(self):
        rows = self.render([0, 19, 40, 240, 260, 280, 300, 320])
        self.assertEqual([(p, len(f)) for p, f in rows], [(0, 2880), (240, 4800)])


def audio_sequence():
    """A single FLV in which the broadcaster switches capture devices twice."""
    from fractions import Fraction

    import numpy as np

    pieces = []
    start = 0
    for rate, layout, packets in [(48000, 'stereo', 47), (44100, 'mono', 42), (48000, 'stereo', 47)]:
        raw = io.BytesIO()
        with pcm.av.open(raw, 'w', format='flv') as container:
            stream = container.add_stream('aac', rate=rate)
            stream.codec_context.layout = layout
            for i in range(packets):
                values = np.full((1 if layout == 'mono' else 2, 1024), .066 * (-1)**i, dtype='float32')
                frame = pcm.av.AudioFrame.from_ndarray(values, format='fltp', layout=layout)
                frame.sample_rate = rate
                frame.pts = i * 1024
                frame.time_base = Fraction(1, rate)
                container.mux(stream.encode(frame))
            container.mux(stream.encode())
        data = raw.getvalue()
        if not pieces:
            pieces.append(data[:13])
        pos = 13
        while pos < len(data):
            size = int.from_bytes(data[pos + 1:pos + 4], 'big') + 15
            if data[pos] == 8:
                tag = bytearray(data[pos:pos + size])
                stamp = start + int.from_bytes(tag[4:7], 'big')
                tag[4:7] = stamp.to_bytes(3, 'big')
                pieces.append(tag)
            pos += size
        start = stamp + round(1024000 / rate)
    return b''.join(pieces), start


class CoachSourceChangeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source, cls.duration = audio_sequence()

    def test_stereo_mono_stereo_uses_one_continuous_media_clock(self):
        import numpy as np

        wire = io.BytesIO()
        pcm.decode(io.BytesIO(self.source), wire)
        wire.seek(0)
        cursor, total = 0, 0
        while head := wire.read(20):
            size, pts, _ = struct.unpack('<Idd', head)
            self.assertAlmostEqual(pts, cursor, delta=2)
            chunk = np.frombuffer(wire.read(size), dtype='<i2').reshape(-1, 2)
            self.assertGreater(np.abs(chunk).max(), 100)
            total += len(chunk) / 48
            cursor = pts + len(chunk) / 48
        self.assertAlmostEqual(total, self.duration, delta=2)
        self.assertAlmostEqual(cursor, self.duration, delta=2)

    def test_shared_speech_clock_survives_a_source_change(self):
        from sync_audio import AudioEnvelope

        env = AudioEnvelope()
        with pcm.av.open(io.BytesIO(self.source)) as src:
            for frame in src.decode(audio=0):
                env.push(frame, 100000 + frame.time * 1000)
        origin, rows = env.snapshot()
        self.assertAlmostEqual(origin, 100000, delta=1)
        self.assertGreater(len(rows), 115)
        self.assertTrue(all(22 < b[0] - a[0] < 28 for a, b in zip(rows, rows[1:])))
