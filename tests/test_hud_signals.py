"""Temporal limits for partially occluded icons."""

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

from hud_signals import Notices


class SpikeContinuityTests(unittest.TestCase):
    def setUp(self):
        self.notices = Notices()

    def read(self, at, strength, clock=None, banner=None):
        scores = {"spike": strength, "won": 0.0}
        if banner:
            scores[banner] = 0.7
        with (
            patch("hud_signals.recognition", return_value=scores),
            patch("hud_signals.progress", return_value=None),
        ):
            return self.notices.read(None, at, clock)

    def test_weak_icon_never_starts_or_extends_a_single_reading(self):
        for t in range(0, 2000, 250):
            self.assertFalse(self.read(t, 0.52)["spikePlanted"])
        self.assertTrue(self.read(2000, 0.65)["spikePlanted"])
        for t in (2300, 2600):
            self.assertTrue(self.read(t, 0.51)["spikePlanted"])
        self.assertFalse(self.read(2900, 0.51)["spikePlanted"])

    def test_continuous_weak_evidence_has_a_fixed_deadline(self):
        self.read(0, 0.63)
        self.read(300, 0.65)
        for t in range(600, 2800, 300):
            self.assertEqual(self.read(t, 0.49)["spikeElapsedSec"], t / 1000)
        self.assertFalse(self.read(3000, 0.52)["spikePlanted"])
        self.assertEqual(self.read(3300, 0.63)["spikeElapsedSec"], 0.0)

    def test_timer_blank_or_interrupted_stream_ends_weak_extension(self):
        for ms, strength, clock in ((1200, 0.51, 6), (1200, 0.14, None), (1800, 0.51, None)):
            self.notices = Notices()
            for t in (0, 300):
                self.read(t, 0.65)
            for t in (600, 900):
                self.read(t, 0.49)
            self.assertFalse(self.read(ms, strength, clock)["spikePlanted"])
            self.assertFalse(self.read(ms + 300, 0.51)["spikePlanted"])

    def test_result_and_next_buy_override_the_icon(self):
        for banner in ("clutch", "won", "buy", "shop", "plantAlly", "plantSelf"):
            self.notices = Notices()
            for t in (0, 300):
                self.read(t, 0.65)
            self.assertFalse(self.read(600, 0.67, banner=banner)["spikePlanted"])
            self.assertFalse(self.read(1200, 0.5)["spikePlanted"])
