"""Synthetic tests for persistent relays, without any game or account assets."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

from hud_identity import AgentIdentity, MapOpening


class IdentityTests(unittest.TestCase):
    def test_new_map_same_lineup_resets_only_once_on_fresh_frames(self):
        first, second = MapOpening(), MapOpening()
        for t in (0, 300, 600):
            self.assertFalse(first.observe(t, [7, 12], 52, "live"))
        for t in (41000, 41000, 41100, 41300):
            self.assertFalse(first.observe(t, [0, 0], 43, "buy_phase"))
            self.assertFalse(second.observe(t, [0, 0], 43, "buy_phase"))
        self.assertEqual(first.observe(41600, [0, 0], 42, "buy_phase"), "opening")
        for t in (41900, 42200, 42500):
            self.assertFalse(first.observe(t, [0, 0], 42, "buy_phase"))
            self.assertFalse(second.observe(t, [0, 0], 42, "buy_phase"))

    def test_cache_score_flash_half_time_and_post_round_are_not_map_changes(self):
        m = MapOpening()
        for i, (score, clock, phase) in enumerate(
            [
                ([8, 4], 35, "buy_phase"),
                ([8, 4], 34, "buy_phase"),
                ([0, 0], 34, "buy_phase"),
                (None, 33, "buy_phase"),
                (None, 33, "buy_phase"),
                ([4, 8], 32, "buy_phase"),
                ([4, 8], 32, "buy_phase"),
                *[([0, 0], 12, "live")] * 5,
                *[([0, 0], 92, "post_round")] * 5,
                *[([0, 0], None, "buy_phase")] * 5,
                *[([0, 0], 4, "buy_phase")] * 5,
            ]
        ):
            self.assertFalse(m.observe(300 * i, score, clock, phase))
        self.assertTrue(m.late)

    def test_rejoin_without_opening_requires_new_evidence_and_a_real_gap(self):
        m = MapOpening()
        for t in range(0, 200000, 1000):
            self.assertFalse(m.observe(t, [1, 1], None, "live"))
        for t in (201000, 201300, 201600, 201900):
            self.assertFalse(m.observe(t, [2, 1], 55, "live"))
        self.assertFalse(m.observe(503000, [2, 1], 52, "live"))
        self.assertFalse(m.observe(505000, [2, 1], 50, "live"))
        self.assertFalse(m.observe(505300, [2, 1], 50, "live"))
        self.assertEqual(m.observe(505600, [2, 1], 49, "live"), "recheck")
        self.assertFalse(m.observe(505900, [2, 1], 49, "live"))

    def test_long_break_preserves_identity_until_two_strong_fresh_readings(self):
        p = AgentIdentity()
        for i in range(6):
            p.accept(20000 * i, "A", 0.59, 0.30, {"A": 0.59})
        p.recheck(400000)
        for i, score in enumerate([0.62, 0.45, 0.55]):
            t = 400000 + 600 * i
            self.assertTrue(p.due(t))
            p.accept(t, "B", score, 0.35, {"B": score})
            self.assertEqual((p.name, p.confidence), ("A", 0.59))
        self.assertFalse(p.due(401400))
        self.assertTrue(p.due(401800))
        p.accept(401800, "B", 0.54, 0.35, {"B": 0.54})
        self.assertEqual((p.name, p.confidence), ("B", 0.54))
        self.assertFalse(p.checking(401900))
        p.recheck(700000)
        self.assertTrue(p.due(700000))
        self.assertFalse(p.checking(705100))
        self.assertEqual(p.name, "B")

    def test_confidence_belongs_to_the_winner_and_a_conflict_rechecks_earlier(self):
        p = AgentIdentity()
        for n in range(24):
            p.accept(n * 20000, "A", 0.52, 0.30, {"A": 0.52})
        self.assertFalse(p.due(479999))
        self.assertTrue(p.due(480000))
        p.accept(480000, "B", 0.71, 0.30, {"B": 0.71})
        self.assertEqual((p.name, p.confidence), ("A", 0.52))
        self.assertFalse(p.due(483499))
        self.assertTrue(p.due(483500))
        p.accept(483500, "B", 0.67, 0.35, {"B": 0.67})
        self.assertEqual((p.name, p.confidence), ("A", 0.52))
        self.assertTrue(p.due(487000))
        p.accept(487000, "B", 0.63, 0.25, {"B": 0.63})
        self.assertEqual((p.name, p.confidence), ("B", 0.63))
        self.assertFalse(p.due(490500))
        p.clear()
        self.assertEqual((p.name, p.confidence, p.candidates), (None, 0.0, {}))
        self.assertTrue(p.due(490500))

    def test_weak_skill_icons_do_not_force_a_twenty_second_wait(self):
        p = AgentIdentity()
        for t in (10000, 13500, 17000, 20500):
            self.assertTrue(p.due(t))
            p.accept(t, "A", 0.39, 0.25, {"A": 0.39})
        self.assertTrue(p.due(24000))
        self.assertEqual(p.confidence, 0.39)
