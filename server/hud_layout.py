"""Read the central HUD and compensate for horizontally stretched streams."""

import base64
import json
import zlib
from pathlib import Path

import cv2
import numpy as np


def load_digits():
    doc = json.loads(Path(__file__).with_name("hud_digits.json").read_text(encoding="utf-8"))
    digits = {}
    for key, (shape, source) in doc.items():
        raw = zlib.decompress(base64.b64decode(source))
        digits[key] = np.frombuffer(raw, dtype="int8").reshape(shape).astype("float32")
    return digits


DIGITS = load_digits()
# Compact descriptors on original timer and score glyphs. Use local contrast:
# the white timer lies over translucent and rapidly changing backgrounds.
CLOCK = DIGITS["clock"]
SCORE = DIGITS["score"]


def contrast(image):
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY).astype("float32")
    return gray - cv2.GaussianBlur(gray, (0, 0), 1.55)


def rank(roi, templates):
    ratings = [
        (float(cv2.matchTemplate(roi, tpl, cv2.TM_CCOEFF_NORMED).max()), n)
        for n, tpl in enumerate(templates)
    ]
    ratings.sort(reverse=True)
    best, n = ratings[0]
    second, other = ratings[1]
    if templates is SCORE and {n, other} == {3, 8} and second >= 0.60 and best - second < 0.14:
        # Some score fonts make 3 and 8 almost identical in a 10x18 crop.
        # Anchor at the right-hand curves they share. Only 8 has strokes
        # closing BOTH loops on the left. Leave uncertain cases to the vote.
        fit = cv2.matchTemplate(roi, SCORE[3], cv2.TM_CCOEFF_NORMED)
        x, y = cv2.minMaxLoc(fit)[3]
        digit = roi[y : y + 18, x : x + 10]
        sigma = float(digit.std())
        if sigma > 0:
            upper = digit[6:8, 1:3].mean() / sigma
            lower = digit[10:13, 1:3].mean() / sigma
            closed = min(upper, lower) > 0.5
            if closed or max(upper, lower) < 0:
                value = 8 if closed else 3
                # Template strength measures the shared shape. Once the
                # loops distinguish the pair, compare it to the next class.
                return value, best, best - ratings[2][0]
    return n, best, best - second


def read_clock(hp, middle):
    values = []
    for dx, maximum in [(-15, 2), (2, 6), (14, 10)]:
        x = middle + dx
        values.append(rank(hp[20:42, x - 7 : x + 7], CLOCK[:maximum]))
    total = 60 * values[0][0] + 10 * values[1][0] + values[2][0]
    strength = min(v[1] for v in values)
    if total > 105 or strength < 0.53 or min(v[2] for v in values) < 0.032:
        return None, 0.0
    return total, strength


def read_score(hp, center):
    one, left, right = [rank(hp[22:44, x - 7 : x + 7], SCORE) for x in (center, center - 5, center + 5)]
    if min(left[1], right[1]) > one[1] - 0.055 and left[0] in (1, 2, 3):
        value, score, gap = left[0] * 10 + right[0], min(left[1], right[1]), min(left[2], right[2])
    else:
        value, score, gap = one
    if score < 0.54 or gap < 0.028:
        return None, 0.0
    return value, score


def measure(area, width):
    if width != 1280:
        area = cv2.resize(area, (round(400 * width / 2560) * 2, 56), interpolation=cv2.INTER_AREA)
    hp = contrast(area)
    middle = hp.shape[1] // 2
    clock, confidence = read_clock(hp, middle)
    home, h = read_score(hp, middle - 92)
    away, a = read_score(hp, middle + 92)
    scores = None if home is None or away is None else [home, away]
    return clock, scores, confidence + min(a, h)


class Layout:
    def __init__(self):
        self.width = 1280
        self.next_check = 0
        self.proposed = 0
        self.lost = 0
        self.height = 720
        self.check_height = 0

    def lower_edge(self, frame, now):
        # Some broadcasts scale the entire game above a narrow black
        # announcement strip. Detect its full-width edge and verify the
        # persistent white text. Never crop a single dark scene or fade.
        if now >= self.check_height:
            self.check_height = now + 1900
            strip = cv2.cvtColor(frame[658:, ::2], cv2.COLOR_BGR2GRAY)
            black = (strip < 22).mean(axis=1)
            rows = np.flatnonzero((black > 0.94) & (np.roll(black, 1) < 0.68))
            self.height = 720
            for y in rows:
                if 2 <= y <= 51 and black[y:].mean() > 0.66 and (strip[y:] > 185).mean() > 0.014:
                    self.height = int(y + 658)
                    break
        return self.height

    def fit(self, frame, now):
        height = self.lower_edge(frame, now)
        if height < 720:
            frame = cv2.resize(frame[:height], (1280, 720), interpolation=cv2.INTER_LINEAR)
        region = frame[:56, 440:840]
        clock, scores, strength = measure(region, self.width)
        self.lost = self.lost + 1 if strength < 0.5 else 0
        if now >= self.next_check and strength < 0.95:
            self.next_check = now + (720 if self.lost else 3200)
            best = (strength, self.width, clock, scores)
            for width in (1280, 1048, 960, 1152, 900):
                if width == self.width:
                    continue
                time, points, confidence = measure(region, width)
                if confidence > best[0]:
                    best = (confidence, width, time, points)
            _, width, time, points = best
            # A single score or timer is insufficient to change the layout.
            if (
                width != self.width
                and best[0] > strength + 0.35
                and (best[0] > 1.19 or (self.proposed == width and best[0] > 0.68))
            ):
                self.width = width
                clock, scores = time, points
            self.proposed = width
        if self.width == 1280:
            return frame, frame[:316, :340], clock, scores
        # Centre-anchored: scoreboard, abilities, vitals. Edge-anchored:
        # minimap and killfeed. Never stretch the viewer's actual video.
        resized = cv2.resize(frame, (self.width, 720), interpolation=cv2.INTER_AREA)
        output = np.zeros_like(frame)
        left = (1280 - self.width) // 2
        output[:, left : left + self.width] = resized
        output[60:205, 825:] = resized[60:205, -455:]
        output[520:596, :200] = resized[520:596, :200]
        return output, resized[:316, :340], clock, scores
