"""Camera-local alignment on generated images. No icons or network required."""

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))
from hud_layout import CLOCK, SCORE, Layout, normalize
from hud_match import Portraits, ability_masks


def picture(x=0, y=0, *, timer=True, scores=(7, 5), faces=0):
    frame = np.full((720, 1280, 3), 127, dtype=np.uint8)
    if timer:
        for digit, center in [(1, 625), (1, 642), (8, 654)]:
            frame[21:41, center - 6 : center + 6] = (CLOCK[digit] + 127)[:, :, None]
    for value, center in zip(scores, (548, 732), strict=True):
        if value is None:
            continue
        for i, digit in enumerate(str(value)):
            cx = center if value < 10 else center + i * 10 - 5
            frame[24:42, cx - 5 : cx + 5] = (SCORE[int(digit)] + 127)[:, :, None]
    icons = {}
    for i in range(faces):
        cx = 486 - i * 44
        icon = np.random.default_rng(i).integers(0, 255, (28, 28, 3), dtype=np.uint8)
        icons[str(i)] = {"bgr28": icon, "bgr28_flip": cv2.flip(icon, 1)}
        frame[19:47, cx - 14 : cx + 14] = icon
    frame[320, 640] = [4, 5, 6]
    frame[22, 41] = [1, 2, 3]
    return cv2.warpAffine(frame, np.float32([[1, 0, x], [0, 1, y]]), (1280, 720)), Portraits(icons)


class AdaptiveLayout(unittest.TestCase):
    def test_two_reads_restore_coordinates_without_touching_decoder(self):
        for x, y in [(0, -7), (-8, 9), (7, -12), (12, 12), (0, 6), (-9, 0)]:
            with self.subTest(shift=(x, y)):
                data, lib = picture(x, y)
                before = data.copy()
                layout = Layout()
                for ts in (1000, 1000, 1120):
                    layout.fit(data, ts, lib)
                    self.assertEqual(layout.offset, (0, 0))
                game, radar, time, score = layout.fit(data, 1300, lib)
                self.assertEqual(layout.offset, (x, y))
                self.assertEqual((time, score), (78, [7, 5]))
                self.assertEqual(tuple(game[320, 640]), (4, 5, 6))
                self.assertEqual(tuple(radar[22, 41]), (1, 2, 3))
                self.assertTrue(np.array_equal(data, before))
                self.assertFalse(np.shares_memory(game, data))

    def test_stretched_streams_can_also_be_shifted(self):
        for width in (900, 960, 1048, 1152):
            with self.subTest(width=width):
                game, lib = picture(0, -7, scores=(5, 7))
                left = (1280 - width) // 2
                wide = cv2.resize(game[:, left : 1280 - left], (1280, 720))
                data = cv2.warpAffine(wide, np.float32([[1, 0, 5], [0, 1, 0]]), (1280, 720))
                layout = Layout()
                for ts in (0, 300, 600):
                    result = layout.fit(data, ts, lib)
                self.assertEqual(result[2:], (78, [5, 7]))
                self.assertEqual(layout.width, width)
                self.assertLessEqual(abs(layout.offset[0] - 5), 1)
                self.assertEqual(layout.offset[1], -7)

    def test_centered_wide_spectator_can_start_on_a_single_survivor(self):
        for timer in (True, False):
            with self.subTest(timer=timer):
                game, lib = picture(timer=timer, scores=(11, 11), faces=1)
                stretched = cv2.resize(game[:, 116:1164], (1280, 720))
                layout = Layout()
                first = layout.fit(stretched, 0, lib)
                if timer:
                    self.assertEqual(first[2:], (78, [11, 11]))
                else:
                    self.assertEqual(layout.width, 1280)
                    result = layout.fit(stretched, 900, lib)
                    self.assertEqual(result[2:], (None, [11, 11]))
                self.assertEqual(layout.width, 1048)
                self.assertEqual(layout.offset, (0, 0))

    def test_visible_but_clipped_tens_need_the_clock_to_resolve_alignment(self):
        for x in (-7, -5, 5, 7):
            with self.subTest(x=x):
                game, lib = picture(x, 0, scores=(11, 11))
                layout = Layout()
                layout.fit(game, 0, lib)
                self.assertEqual(layout.offset, (0, 0))
                result = layout.fit(game, 300, lib)
                self.assertEqual(result[2:], (78, [11, 11]))
                self.assertEqual(layout.offset, (x, 0))

    def test_two_digit_scores(self):
        for scores in [(11, 7), (8, 12), (12, 13)]:
            with self.subTest(points=scores):
                game, lib = picture(6, -8, scores=scores)
                layout = Layout()
                for ts in range(0, 1600, 300):
                    _, _, time, points = layout.fit(game, ts, lib)
                self.assertEqual((time, points), (78, list(scores)))
                self.assertEqual(layout.offset, (6, -8))

    def test_no_timer_requires_two_visible_portraits(self):
        for count in (0, 1, 2):
            game, lib = picture(2, -7, timer=False, faces=count)
            layout = Layout()
            for ts in range(0, 2100, 300):
                _, _, time, points = layout.fit(game, ts, lib)
            self.assertIsNone(time)
            self.assertEqual(layout.offset, (2, -7) if count == 2 else (0, 0))
            if count == 2:
                self.assertEqual(points, [7, 5])

    def test_one_score_dark_borders_noise_and_out_of_range_never_lock(self):
        random = np.random.default_rng(983)
        layout = Layout()
        for img in [
            picture(0, -7, scores=(None, 5))[0],
            picture(0, -22)[0],
            picture(24, 0)[0],
            np.zeros((720, 1280, 3), np.uint8),
            random.integers(0, 255, (720, 1280, 3), dtype=np.uint8),
        ]:
            for ts in range(0, 3300, 300):
                layout.fit(img, ts)
                self.assertEqual(layout.offset, (0, 0))

    def test_sudden_reframe_recovery_and_independent_cameras(self):
        other, layout = Layout(), Layout()
        shifted, _ = picture(5, -6)
        native, _ = picture()
        moved, _ = picture(-6, 8)
        for game, start, expected in [
            (shifted, 0, (5, -6)),
            (moved, 1800, (-6, 8)),
            (native, 3600, (0, 0)),
        ]:
            for ts in range(start, start + 1700, 300):
                out = layout.fit(game, ts)
                self.assertIs(other.fit(native, ts)[0], native)
                self.assertEqual(other.offset, (0, 0))
            self.assertEqual(layout.offset, expected)
            self.assertEqual(out[2:], (78, [7, 5]))

    def test_disagreement_and_timestamp_discontinuity_invalidate_votes(self):
        layout = Layout()
        a, _ = picture(0, -8)
        b, _ = picture(0, 8)
        for ts, img in [(0, a), (300, b), (600, a), (2700, a), (2700, a)]:
            layout.fit(img, ts)
            self.assertEqual(layout.offset, (0, 0))
        layout.fit(a, 3000)
        self.assertEqual(layout.offset, (0, -8))
        layout.fit(a, 5)
        self.assertEqual(layout.offset, (0, 0))
        layout.fit(a, 305)
        self.assertEqual(layout.offset, (0, -8))
        for ts in range(605, 11000, 300):
            layout.fit(np.zeros_like(a), ts)
        self.assertEqual(layout.offset, (0, 0))

    def test_normal_feed_has_no_extra_search_and_fades_are_throttled(self):
        layout = Layout()
        native, _ = picture()
        with patch("hud_layout.locate", return_value=None) as find:
            for ts in range(0, 9500, 250):
                self.assertIs(layout.fit(native, ts)[0], native)
            find.assert_not_called()
            faded = np.zeros_like(native)
            for ts in range(9500, 10500, 100):
                layout.fit(faded, ts)
            self.assertLessEqual(find.call_count, 5)

    def test_border_does_not_wrap(self):
        img = np.full((720, 1280, 3), 255, dtype=np.uint8)
        for x, y in [(-7, -8), (4, -8), (-7, 8), (8, 5)]:
            out = normalize(img, (x, y))
            self.assertEqual(out.shape, img.shape)
            self.assertFalse(out[0 if y < 0 else -1].any())
            self.assertFalse(out[:, 0 if x < 0 else -1].any())

    def test_transparent_silhouettes_cannot_become_perfect_matches(self):
        rgba = np.full((128, 128, 4), 255, dtype=np.uint8)
        self.assertIsNone(ability_masks(rgba))
        rgba[:, :, :3] = 0
        self.assertIsNone(ability_masks(rgba))
        rgba[:, :, 3] = 0
        self.assertIsNone(ability_masks(rgba))
        rgba[30:80, 45:90, 3] = 255
        masks = ability_masks(rgba)
        self.assertEqual([m.shape for m in masks], [(24, 24), (30, 30)])
        for m, expected in zip(masks, ability_masks(rgba[:, :, 3]), strict=True):
            self.assertGreater(m.std(), 0.1)
            self.assertTrue(np.array_equal(m, expected))
