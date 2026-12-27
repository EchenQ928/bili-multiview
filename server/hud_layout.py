"""Read the central HUD and normalize geometry independently per source."""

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


def read_clock(hp, middle, dy=0):
    values = []
    for dx, maximum in [(-15, 2), (2, 6), (14, 10)]:
        x = middle + dx
        values.append(rank(hp[20 + dy : 42 + dy, x - 7 : x + 7], CLOCK[:maximum]))
    total = 60 * values[0][0] + 10 * values[1][0] + values[2][0]
    strength = min(v[1] for v in values)
    if total > 105 or strength < 0.53 or min(v[2] for v in values) < 0.032:
        return None, 0.0
    return total, strength


def decimal_seconds(hp, middle, dy=0):
    """The live clock changes from M:SS to SS.hh late in the round."""
    # Look for the decimal point before matching four more digits.
    dot = hp[37 + dy : 42 + dy, middle - 3 : middle + 2]
    if dot.size == 0 or np.count_nonzero(dot > 22) < 2:
        return None, 0.0
    digits = []
    for dx in (-21, -9, 8, 20):
        x = middle + dx
        glyph = hp[20 + dy : 43 + dy, x - 7 : x + 7]
        value, strength, gap = rank(glyph, CLOCK)
        # Require both fractional digits to be visible. Only the whole
        # seconds enter the clock, so a tie in the hundredths is harmless.
        if strength < 0.63 or (len(digits) < 2 and gap < 0.045):
            return None, 0.0
        if not digits and value > 1:
            return None, 0.0
        digits.append((value, strength))
    return 10 * digits[0][0] + digits[1][0], min(d[1] for d in digits)


def read_score(hp, center, dy=0):
    one, left, right = [
        rank(hp[22 + dy : 44 + dy, x - 7 : x + 7], SCORE) for x in (center, center - 5, center + 5)
    ]
    if min(left[1], right[1]) > one[1] - 0.055 and left[0] in (1, 2, 3):
        value, score, gap = left[0] * 10 + right[0], min(left[1], right[1]), min(left[2], right[2])
    else:
        value, score, gap = one
    if score < 0.54 or gap < 0.028:
        return None, 0.0
    return value, score


def measure(area, width, dy=0):
    if width != 1280:
        area = cv2.resize(area, (round(400 * width / 2560) * 2, 56), interpolation=cv2.INTER_AREA)
    hp = contrast(area)
    middle = hp.shape[1] // 2
    clock, confidence = read_clock(hp, middle, dy)
    home, h = read_score(hp, middle - 92, dy)
    away, a = read_score(hp, middle + 92, dy)
    scores = None if home is None or away is None else [home, away]
    if clock is None and scores is not None:
        clock, confidence = decimal_seconds(hp, middle, dy)
    return clock, scores, confidence + min(a, h)


# A shift is expressed in source pixels after removing announcement strips.
# Positive coordinates mean that the source HUD is right/below its normal position.
WIDTHS = (1280, 1048, 960, 1152, 900)
ORIGIN = (0, 0)
LIMIT = 12


def normalize(frame, offset):
    if offset == ORIGIN:
        return frame
    x, y = offset
    crop = frame[max(y, 0) : 720 + min(y, 0), max(x, 0) : 1280 + min(x, 0)]
    return cv2.copyMakeBorder(crop, max(-y, 0), max(y, 0), max(-x, 0), max(x, 0), cv2.BORDER_CONSTANT)


def score_anchor(hp, center):
    # A two-digit score places the strongest glyph five pixels either side.
    radius = LIMIT + 5
    area = hp[24 - LIMIT : 42 + LIMIT, center - 5 - radius : center + 5 + radius]
    strength, (x, y) = max(
        cv2.minMaxLoc(cv2.matchTemplate(area, digit, cv2.TM_CCOEFF_NORMED))[1::2] for digit in SCORE
    )
    return strength, x - radius, y - LIMIT


def packed_faces(frame, width, x, y, portraits):
    if portraits is None:
        return False
    gray = cv2.cvtColor(frame[18 + y : 49 + y], cv2.COLOR_BGR2GRAY)
    if width != 1280:
        gray = cv2.resize(gray, (width, 31), interpolation=cv2.INTER_AREA)
    # Match only the four innermost portrait slots. Never advance the roster
    # vote on a trial crop. A planted spike can hide the clock indefinitely.
    aligned = np.zeros((49, 1280), np.uint8)
    left = (1280 - width) // 2 - x
    aligned[18:, 260:1020] = gray[:, 260 - left : 1020 - left]
    return (
        sum(
            bool(portraits.portrait(aligned, side, center))
            for side, center in ((0, 486), (1, 794), (0, 442), (1, 838))
        )
        >= 2
    )


def locate(frame, width, portraits):
    region = frame[:64, 440:840]
    if width != 1280:
        region = cv2.resize(region, (round(400 * width / 2560) * 2, 64), interpolation=cv2.INTER_AREA)
    hp = contrast(region)
    middle = hp.shape[1] // 2
    a, ax, ay = score_anchor(hp, middle - 92)
    if a < 0.61:
        return None
    b, bx, by = score_anchor(hp, middle + 92)
    if b < 0.61 or abs(ay - by) > 2:
        return None
    y = round((ay + by) / 2)
    candidates = set()
    for left in (ax, ax - 5, ax + 5):
        for right in (bx, bx - 5, bx + 5):
            if abs(left - right) <= 2:
                candidates.add(round((left + right) / 2))
    # Reject isolated glyphs and ambiguous single vs double digit alignments.
    valid = []
    for x in sorted(candidates):
        dx = round(x * 1280 / width)
        if abs(dx) > LIMIT:
            continue
        home, h = read_score(hp, middle + x - 92, y)
        away, v = read_score(hp, middle + x + 92, y)
        if home is None or away is None or min(h, v) < 0.58:
            continue
        _, timer = read_clock(hp, middle + x, y)
        if timer < 0.58 and not packed_faces(frame, width, x, y, portraits):
            continue
        valid.append((timer + min(h, v), (dx, y)))
    valid.sort(reverse=True)
    if not valid or (len(valid) > 1 and valid[0][0] - valid[1][0] < 0.10):
        return None
    dx, dy = valid[0][1]
    return (0 if abs(dx) <= 1 else dx, 0 if abs(dy) <= 1 else dy)


class Layout:
    def __init__(self):
        self.reset()

    def reset(self):
        self.width = 1280
        self.clock_y = 0
        self.next_check = 0
        self.proposed = 0
        self.height = 720
        self.check_height = 0
        self.offset = ORIGIN
        self.pending = None
        self.probe_at = 0
        self.last_read = None
        self.last_frame = None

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

    def calibrate(self, frame, now, portraits, scored):
        # A missing score pair is required to start the wider sweep.
        # Keep the two-sample confirmation faster than idle probing.
        self.probe_at = now + (1600 if scored else 1050)
        if np.ptp(frame[:64, 440:840]) < 16:
            self.pending = None
            return False
        # A horizontal shift may expose just one digit of each score (11:11
        # becomes 1:1). Reposition a readable pair only with a valid clock.
        widths = (self.width,) if scored else dict.fromkeys((self.width, *WIDTHS))
        for width in widths:
            offset = locate(frame, width, None if scored else portraits)
            if offset is None:
                continue
            if (
                width == self.width
                and max(abs(a - b) for a, b in zip(self.offset, offset, strict=True)) <= 1
            ):
                break
            if self.pending:
                previous, candidate, at = self.pending
                if (
                    previous == width
                    and 160 <= now - at <= 1800
                    and max(abs(a - b) for a, b in zip(candidate, offset, strict=True)) <= 1
                ):
                    self.width, self.offset = width, offset
                    self.clock_y = self.proposed = 0
                    self.pending = None
                    return True
            self.pending = width, offset, now
            self.probe_at = now + 160
            return False
        self.pending = None
        return False

    def read_center(self, region, now):
        """Keep scale-only changes and small clock drift on their fast path."""
        clock, scores, strength = measure(region, self.width, self.clock_y)
        if (clock is not None and scores is not None) or now < self.next_check:
            return clock, scores
        if np.ptp(region) < 16:
            return clock, scores
        self.next_check = now + (720 if not strength else 3200)
        if scores is not None or self.clock_y:
            for dy in (0, -2, 2):
                if dy == self.clock_y:
                    continue
                time, points, confidence = measure(region, self.width, dy)
                if time is not None and points is not None and confidence > max(1.24, strength + 0.35):
                    self.clock_y = dy
                    return time, points

        # A 4:3 feed may start on a spectator with just one survivor, no
        # timer and no local ability bar. Two centered score pairs still
        # identify its width. This does not move the game's origin.
        if scores is None and not self.pending:
            best = (strength, self.width, clock, scores)
            for width in WIDTHS:
                if width == self.width:
                    continue
                time, points, confidence = measure(region, width)
                if points is not None and confidence > best[0]:
                    best = (confidence, width, time, points)
            confidence, width, time, points = best
            if (
                width != self.width
                and confidence > strength + 0.35
                and (confidence > 1.19 or (self.proposed == width and confidence > 0.68))
            ):
                self.width = width
                self.clock_y = 0
                clock, scores = time, points
            self.proposed = width
        return clock, scores

    def fit(self, frame, now, portraits=None):
        if self.last_frame is not None and (now < self.last_frame or now - self.last_frame > 8000):
            self.reset()
        self.last_frame = now
        height = self.lower_edge(frame, now)
        if height < 720:
            frame = cv2.resize(frame[:height], (1280, 720), interpolation=cv2.INTER_LINEAR)
        source = frame
        frame = normalize(source, self.offset)
        clock, scores = self.read_center(frame[:56, 440:840], now)
        if scores is not None:
            self.last_read = now
        if clock is not None and scores is not None:
            self.pending = None
        elif now >= self.probe_at:
            changed = self.calibrate(source, now, portraits, scores is not None)
            if (
                not changed
                and self.offset != ORIGIN
                and self.last_read is not None
                and now - self.last_read > 8000
            ):
                self.offset = ORIGIN
                self.clock_y = 0
                self.pending = None
                changed = True
            if changed:
                frame = normalize(source, self.offset)
                clock, scores, _ = measure(frame[:56, 440:840], self.width)
                self.last_read = now
                self.next_check = 0
        return self.aligned(frame, clock, scores)

    def aligned(self, frame, clock, scores):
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
