import sys
import threading
import unittest
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))
import live_worker as worker
from embedded_replay import picture_key
from hud_events import KillEvidence
from hud_layout import SCORE, rank
from kill_cue import CueDetector
from live_worker import DecodeBudget
from sync_audio import BANDS, match_tracks, signature
from vision import ValorantHudAnalyzer


class ViewTests(unittest.TestCase):
    def test_score_digit_needs_both_left_strokes_to_resolve_a_close_three(self):
        # A narrowed score glyph matches the right-hand curves of 3.
        # Closing only one of the two loops isn't sufficient evidence.
        glyph = SCORE[3] * 0.8 + SCORE[8] * 0.2
        glyph[6:8, 1:3] = 9
        self.assertEqual(rank(glyph, SCORE)[0], 3)
        glyph[10:13, 1:3] = 9
        self.assertEqual(rank(glyph, SCORE.copy())[0], 3)
        self.assertEqual(rank(glyph, SCORE)[0], 8)
        for digit, exact in enumerate(SCORE):
            self.assertEqual(rank(exact, SCORE)[0], digit)

    def test_center_descriptor(self):
        frame = np.zeros((720, 1280, 3), np.uint8)
        self.assertIsNone(picture_key(frame))
        # A common timer, map or broadcast caption alone cannot merge POVs.
        frame[:100, ::7] = 255
        frame[:, 140:320:17] = 255
        frame[590:, ::7] = 255
        self.assertIsNone(picture_key(frame))
        frame[177:561, 348:1062] = cv2.resize(
            np.random.default_rng(2).integers(0, 255, (14, 18, 3), dtype=np.uint8), (714, 384)
        )
        first = picture_key(frame)
        self.assertEqual(len(first), 128)
        frame[:100, :] = 0
        self.assertEqual(picture_key(frame), first)

    def test_decode_recovers(self):
        """短暂波动不降帧，持续积压降载后自动恢复。"""
        budget = DecodeBudget()
        for at in range(0, 8000, 300):
            self.assertFalse(budget.update(at, at))
        self.assertFalse(budget.update(8100, 5500))
        self.assertFalse(budget.update(8400, 8300))
        for at in range(9000, 12000, 300):
            budget.update(at, at - 2800)
        self.assertTrue(budget.key_only)
        for at in range(12000, 21000, 1000):
            budget.update(at, at - 200)
        self.assertFalse(budget.key_only)

    def test_cue_requires_stable_new_evidence(self):
        """一次频带突变不能为两次击杀投票，断续的高能瞬态不算击杀音效。"""
        c = CueDetector()
        c.frames.extend((t, [1.8 if t >= 850 else 0.12] + [0.0] * 6) for t in range(0, 1700, 50))
        self.assertGreaterEqual(c.score(1000, consume=True), 0.60)
        self.assertLess(c.score(1250, consume=True), 0.60)
        c = CueDetector()
        c.frames.extend(
            (t, [4.5 if t >= 850 and t % 100 == 0 else 0.12] * 7) for t in range(0, 1700, 50)
        )
        self.assertLess(c.score(1000, consume=True), 0.60)

    def test_blank_and_noise(self):
        """无界面和单一声音峰值不应触发击杀、时钟或视野。"""
        analyzer = ValorantHudAnalyzer(33)
        evidence = KillEvidence()
        blank = np.zeros((720, 1280, 3), dtype="uint8")
        for ms in range(9000, 13000, 300):
            analyzer.update_audio_rms(0.7)
            result, _ = analyzer.analyze_frame(blank, ms)
            self.assertEqual(result["gamePhase"], "unknown")
            self.assertFalse(result["hudVisible"] or result["enemyInSight"] or result["combatScore"])
            self.assertFalse(evidence.update(blank, ms, True, True))
        self.assertEqual(CueDetector().score(0), 0)

    def test_silence(self):
        """静音、样本不足或乱序时不声称同步。"""
        values = [(i * 25, np.zeros(BANDS)) for i in range(256)]
        self.assertIsNone(signature((0, values[:20])))
        self.assertIsNone(signature((0, list(reversed(values)))))
        silent = signature((0, values))
        self.assertIsNone(match_tracks(silent, silent))


class LoadPolicy(unittest.TestCase):
    def test_secondary_cadence_never_applies_to_coach_or_fight(self):
        stop = threading.Event()
        stop.token = 9
        worker.watchers[999999] = stop
        self.addCleanup(worker.watchers.pop, 999999)
        job = dict(cmd="cadence", roomId=999999, token=8, intervalMs=480)
        worker.handle_cmd(job)
        self.assertEqual(worker.analysis_interval(stop, 300, 900, 0), 300)
        worker.handle_cmd(dict(job, token=9))
        self.assertEqual(worker.analysis_interval(stop, 300, 900, 0), 480)
        self.assertEqual(worker.analysis_interval(stop, 300, 900, 1100), 300)
        self.assertEqual(worker.analysis_interval(stop, 900, 900, 0), 900)
        base = dict(gamePhase="live", hudVisible=True)
        self.assertFalse(worker.high_priority(base))
        for extra in [
            dict(shooting=True),
            dict(takingDamage=True),
            dict(aliveEnemies=["零"]),
            dict(minimap=dict(selfImminent=True)),
            dict(objective="defuse"),
        ]:
            self.assertTrue(worker.high_priority(dict(base, **extra)))
