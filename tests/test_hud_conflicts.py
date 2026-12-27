"""Generated HUD geometry, no game footage or user identities."""

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

from hud_events import KillEvidence, RowHistory, local_frame
from hud_layout import CLOCK, SCORE, decimal_seconds, measure


def clock_image(seconds, fraction=41):
    image = np.zeros((56, 400), dtype="float32")
    for x, n in zip((-21, -9, 8, 20), f"{seconds:02}{fraction:02}", strict=True):
        image[21:41, 194 + x : 206 + x] = CLOCK[int(n)]
    image[38:40, 198:200] = 84
    return image


class EndClockTests(unittest.TestCase):
    def test_seconds_and_fast_fractions_share_the_same_clock(self):
        for seconds in (0, 1, 2, 7, 9, 10, 12, 15):
            for fraction in (0, 12, 30, 53, 94, 99):
                hp = clock_image(seconds, fraction)
                self.assertEqual(decimal_seconds(hp, 200)[0], seconds)

    def test_missing_dot_or_incomplete_digit_is_not_a_timer(self):
        for start, stop in [(197, 202), (203, 213), (215, 226), (184, 197)]:
            hp = clock_image(8)
            hp[:, start:stop] = 0
            self.assertIsNone(decimal_seconds(hp, 200)[0])
        self.assertIsNone(decimal_seconds(clock_image(40), 200)[0])

    def test_decimal_timer_needs_both_scores(self):
        frame = clock_image(2)
        with patch("hud_layout.contrast", return_value=frame):
            self.assertIsNone(measure(frame, 1280)[0])
            frame[24:42, 103:113] = SCORE[3]
            self.assertIsNone(measure(frame, 1280)[0])
            frame[24:42, 287:297] = SCORE[5]
            self.assertEqual(measure(frame, 1280)[:2], (2, [3, 5]))


class LocalEliminationTests(unittest.TestCase):
    def test_gold_assist_hit_and_background_flash_are_not_portrait_borders(self):
        gold, teal, red, white = np.zeros((4, 32, 435), dtype=bool)
        teal[8:24, 194:279] = True
        white[10:21, 240:265] = True
        red[8:24, 313:410] = True
        gold[6:28, 151:158] = True
        gold[8:24, 184:186] = True
        self.assertIsNone(local_frame(gold, teal, red, white, 16))
        gold[5, 151:191] = True
        gold[26, 151:187] = True
        self.assertIsNotNone(local_frame(gold, teal, red, white, 16))
        self.assertIsNone(local_frame(gold, red, teal, white, 16))
        gold[:, :295] = True
        self.assertIsNone(local_frame(gold, teal, red, white, 16))

    def test_one_frame_gap_cannot_reintroduce_an_older_row(self):
        rows = RowHistory()
        self.assertTrue(rows.update([(2, 172)], 1000))
        rows.update([], 1300)
        rows.update([], 1600)
        self.assertEqual(rows.update([(1, 172)], 1900), [])
        self.assertEqual(rows.update([(0, 171), (1, 205)], 2100), [(1, 205)])

    def test_border_waits_for_emblem_and_matching_portraits(self):
        def run(victim="B", killer="A", ally=True, gap=300, active=True):
            e = KillEvidence()
            e.observed = True
            with (
                patch("hud_events.feed_rows", return_value=([], [(0, 130)])),
                patch("hud_events.emblem", side_effect=(False, True)),
            ):
                self.assertFalse(e.update(None, 1000, True).get("selfKillByFeed"))
                packet = e.update(None, 1000 + gap, active)
            if not packet.get("selfKillByFeed"):
                return {}
            feed = [dict(row=0, killer=killer, victim=victim, ally=ally)]
            return e.verify(packet, feed, "A", 1000 + gap)

        good = run()
        self.assertTrue(good["killBanner"])
        self.assertEqual(good["killDetails"][0]["victim"], "B")
        self.assertFalse(good["killDetails"][0]["headshot"])
        for patching in (
            dict(victim=None),
            dict(killer="C"),
            dict(ally=False),
            dict(gap=1200),
            dict(active=False),
        ):
            self.assertFalse(run(**patching).get("selfKillByFeed"))

    def test_a_teammate_row_does_not_become_ours_when_a_flash_hides_the_killer(self):
        e = KillEvidence()
        detail = dict(row=1, confidence=0.67, headshot=False)
        event = dict(selfKillByFeed=True, killDetails=[detail], killBanner=True)
        row = dict(row=1, victim="B", killer=None, ally=True)
        previous = [{**row, "row": 2, "killer": "C"}]
        self.assertFalse(e.verify(event, [row], "A", 2000, previous).get("selfKillByFeed"))
        self.assertTrue(e.verify(event, [row], "A", 2100, []).get("selfKillByFeed"))
        self.assertFalse(e.verify(event, [row], "A", 6950).get("selfKillByFeed"))
        self.assertTrue(e.verify(event, [row], "A", 7700).get("selfKillByFeed"))

    def test_covered_target_requires_gunfire_an_immediate_emblem_and_the_same_shooter(self):
        def attempt(shooting=True, shooter="A", age=0, another=False):
            e = KillEvidence()
            e.observed = True
            names = [(0, 130), (1, 190)] if another else [(0, 130)]
            e.emblem_time = 1000 - age
            with (
                patch("hud_events.feed_rows", return_value=([], names)),
                patch("hud_events.emblem", return_value=not age),
            ):
                packet = e.update(None, 1000, True)
            feed = [dict(row=r, killer=shooter, victim=None, ally=True) for r, _ in names]
            return e.verify(packet, feed, "A", 1000, shooting=shooting)

        self.assertIsNone(attempt()["killDetails"][0]["victim"])
        for config in (dict(shooting=False), dict(age=300), dict(shooter="B"), dict(another=True)):
            self.assertFalse(attempt(**config).get("selfKillByFeed"))

    def test_flickering_name_does_not_count_the_same_covered_target_twice(self):
        e = KillEvidence()
        e.observed = True

        def frame(ms, glyphs, names, target=None):
            with (
                patch("hud_events.feed_rows", return_value=(glyphs, names)),
                patch("hud_events.headshot", return_value=False),
                patch("hud_events.emblem", return_value=True),
            ):
                packet = e.update(None, ms, True)
            if not packet.get("selfKillByFeed"):
                return False
            feed = [dict(row=r, killer="A", victim=target, ally=True) for r, _ in names]
            return bool(e.verify(packet, feed, "A", ms, shooting=True).get("killBanner"))

        self.assertTrue(frame(1000, [(1, 195, 0.72)], [(1, 130)]))
        self.assertFalse(frame(1300, [], []))
        for ms in (1600, 1900, 2200):
            self.assertFalse(frame(ms, [], [(0, 130)]))
        self.assertFalse(frame(2500, [(0, 196, 0.72)], [(0, 131)]))
        self.assertTrue(frame(2800, [(1, 196, 0.72)], [(0, 131), (1, 131)], "B"))

    def test_glare_only_recovers_an_exact_previously_read_pair(self):
        def validate(age=0, **patches):
            e = KillEvidence()
            e.glare.add(1)
            e.emblem_time = 3000 - age
            current = dict(row=1, ally=True, killer=None, victim="B")
            prior = {**current, "killer": "A", **patches}
            packet = dict(
                killDetails=[dict(row=1, confidence=0.63)], killBanner=True, selfKillByFeed=True
            )
            return bool(e.verify(packet, [current], "A", 3000, [prior]).get("killBanner"))

        self.assertTrue(validate())
        for config in (dict(age=300), dict(killer="C"), dict(row=2), dict(victim="D"), dict(ally=False)):
            self.assertFalse(validate(**config))

    def test_conflicting_prior_read_requires_two_locally_framed_samples(self):
        def attempt(old=120, gunfire=True, age=0):
            e = KillEvidence()
            e.prior = {1: old}
            e.frames = {1: 122}
            e.emblem_time = 2000 - age
            current = dict(row=1, ally=True, killer=None, victim="B")
            packet = dict(
                killDetails=[dict(row=1, confidence=0.64)], killBanner=True, selfKillByFeed=True
            )
            return e.verify(packet, [current], "A", 2000, [{**current, "killer": "C"}], shooting=gunfire)

        self.assertTrue(attempt()["killBanner"])
        for config in (dict(old=140), dict(gunfire=False), dict(age=300)):
            self.assertFalse(attempt(**config).get("selfKillByFeed"))
