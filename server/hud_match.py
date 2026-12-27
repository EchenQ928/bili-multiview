"""Game-specific fixed HUD slots for a 16:9 Valorant player view."""

from collections import deque

import cv2
import numpy as np

from hud_layout import DIGITS, rank


def ability_masks(icon):
    """Read silhouettes from alpha when RGB is flat. Skip unusable masks."""
    if icon is None or icon.dtype != np.uint8:
        return None
    if icon.ndim == 3:
        if icon.shape[2] == 4 and np.min(icon[:, :, 3]) < 255:
            icon = icon[:, :, 3]
        else:
            icon = cv2.cvtColor(icon, cv2.COLOR_BGR2GRAY)
    # Match the reference scale used by the ability bar. A constant template
    # makes TM_CCOEFF_NORMED report a perfect match on *every* player's bar.
    base = cv2.resize(icon, (28, 28), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
    masks = []
    for size in (24, 30):
        mask = cv2.resize(base, (size, size), interpolation=cv2.INTER_AREA)
        if mask.std() < 0.015:
            return None
        masks.append(mask - float(mask.mean()))
    return tuple(masks)


class Portraits:
    def __init__(self, agents):
        self.facing = [{}, {}]
        self.feed = [{}, {}]
        self.spectator = {}
        for name, entry in agents.items():
            face = cv2.resize(entry["bgr28"], (54, 54), interpolation=cv2.INTER_CUBIC)
            self.spectator[name] = cv2.cvtColor(face[11:43, 12:42], cv2.COLOR_BGR2GRAY)
            for i, key in enumerate(("bgr28", "bgr28_flip")):
                # Ignore the transparent portrait margins and team overlays.
                self.facing[i][name] = cv2.cvtColor(entry[key], cv2.COLOR_BGR2GRAY)[2:-2, 6:-6]
                # In the killfeed the game enlarges and crops the face,
                # and mirrors the eliminated agent independently of side.
                self.feed[i][name] = []
                for size in (41, 45, 49):
                    image = cv2.resize(entry[key], (size, size), interpolation=cv2.INTER_CUBIC)
                    c = size // 2
                    template = cv2.cvtColor(image[c - 7 : c + 7, c - 9 : c + 9], cv2.COLOR_BGR2GRAY)
                    self.feed[i][name].append(template)

    def portrait(self, gray, side, center):
        crop = gray[18:49, center - 13 : center + 14]
        if crop.std() < 19:
            return None
        ranks = []
        for name, template in self.facing[side].items():
            score, loc = cv2.minMaxLoc(cv2.matchTemplate(crop, template, cv2.TM_CCOEFF_NORMED))[1::2]
            if 3 <= loc[0] <= 7 and 0 <= loc[1] <= 5:
                ranks.append((score, name))
        ranks.sort(reverse=True)
        if not ranks or ranks[0][0] < 0.59 or len(ranks) > 1 and ranks[0][0] - ranks[1][0] < 0.035:
            return None
        return ranks[0][1]

    def read_side(self, gray, side):
        result = []
        missing = False
        # Surviving portraits are packed toward the central clock.
        for index in range(5):
            center = (794 + 44 * index) if side else (486 - 44 * index)
            name = self.portrait(gray, side, center)
            if not name or name in result:
                missing = True
                continue
            if missing:
                # A chat overlay can erase two middle portraits. The
                # remaining inner icon is not proof of a 1vN clutch.
                return []
            result.append(name)
        return result

    def observing(self, frame):
        # The "next player" prompt survives changes of camera and background.
        # A webcam, a face or an ability bar alone is not evidence of spectating.
        area = _details(frame[561:588, 72:185])
        score = cv2.matchTemplate(area, DIGITS["spectator"], cv2.TM_CCOEFF_NORMED).max()
        if score < 0.48:
            return False, None
        gray = cv2.cvtColor(frame[537:577, 28:66], cv2.COLOR_BGR2GRAY)
        ranked = sorted(
            (
                (float(cv2.matchTemplate(gray, tpl, cv2.TM_CCOEFF_NORMED).max()), name)
                for name, tpl in self.spectator.items()
            ),
            reverse=True,
        )
        if not ranked or ranked[0][0] < 0.70 or len(ranked) > 1 and ranked[0][0] - ranked[1][0] < 0.05:
            return bool(score > 0.65), None
        return True, ranked[0][1]

    def carrier(self, frame):
        # The triangular spike marker is attached to a shifting portrait.
        # Re-read the exact same frame after a kill or a pass to a teammate.
        gray = cv2.cvtColor(frame[:96, 284:520], cv2.COLOR_BGR2GRAY)
        strip = gray[52:94].astype("float32")
        fine = strip - cv2.GaussianBlur(strip, (0, 0), 1.6)
        scores = cv2.matchTemplate(fine[4:38], DIGITS["carrier"], cv2.TM_CCOEFF_NORMED)
        _, peak, _, (x, y) = cv2.minMaxLoc(scores)
        if peak < 0.63 or abs(y - 3) > 2:
            return None
        center = 486 - 284
        slot = round((center - x - 14) / 44)
        x_slot = center - 44 * slot
        if not 0 <= slot < 5 or abs(x + 14 - x_slot) > 3:
            return None
        return self.portrait(gray, 0, x_slot)

    def read_face(self, gray, candidates, victim):
        # Face centre is 3-5 pixels above the vertical centre of this row.
        db = self.feed[int(victim)]
        names = list(candidates) if len(candidates) == 5 else db
        result = []
        for name in names:
            if name not in db:
                continue
            best = (0.0, 0)
            for tpl in db[name]:
                _, score, _, (x, _) = cv2.minMaxLoc(cv2.matchTemplate(gray, tpl, cv2.TM_CCOEFF_NORMED))
                best = max(best, (score, x + 9))
            result.append((best[0], name, best[1]))
        result.sort(reverse=True)
        if not result:
            return None, 0
        strength, name, x = result[0]
        minimum = 0.76 if victim else 0.80
        if strength < minimum or (len(result) > 1 and strength - result[1][0] < 0.038):
            return None, 0
        return name, x


class Headcount:
    """Do not treat an unrecognized portrait or a flash as a death."""

    def __init__(self, library):
        self.library = library
        self.samples = [deque(maxlen=5), deque(maxlen=5)]
        self.known = [[], []]
        self.current = [None, None]
        self.previous = 0

    def observe(self, frame, now, phase):
        if now - self.previous < 525:
            return
        self.previous = now
        gray = cv2.cvtColor(frame[:60], cv2.COLOR_BGR2GRAY)
        for side in (0, 1):
            names = self.library.read_side(gray, side)
            sample = self.samples[side]
            sample.append(tuple(names))
            if not names:
                if not any(sample):
                    self.current[side] = None
                continue
            if len(names) == 5 and phase == "buy_phase" or sample.count(tuple(names)) >= 2:
                self.current[side] = names
                if len(names) == 5:
                    self.known[side] = names
                elif len(self.known[side]) < 5:
                    for name in names:
                        if name not in self.known[side] and len(self.known[side]) < 5:
                            self.known[side].append(name)


VITALS = DIGITS["vitals"]


def _details(roi):
    gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY).astype("float32")
    return gray - cv2.GaussianBlur(gray, (0, 0), 2.15)


def _digit(area, u):
    return rank(area[5:35, u - 10 : u + 10], VITALS)


def _health(frame):
    # HP is centred, ammo is right-aligned. A flash through the glyphs
    # should lead to a missing observation rather than a spurious HP of 1.
    area = _details(frame[664:704, 370:449])
    if all(
        cv2.matchTemplate(area[5:35, x - 10 : x + 10], VITALS[d], cv2.TM_CCOEFF_NORMED).max() >= 0.58
        for x, d in ((22, 1), (38, 0), (54, 0))
    ):
        return 100
    a, b = _digit(area, 32), _digit(area, 48)
    if a[0] and min(a[1], b[1]) > 0.62 and min(a[2], b[2]) > 0.052:
        return a[0] * 10 + b[0]
    d, strength, gap = _digit(area, 40)
    return d if d and strength > 0.78 and gap > 0.09 else None


def _ammo(frame):
    area = _details(frame[664:704, 828:893])
    ones, s1, g1 = _digit(area, 49)
    if s1 < 0.59 or g1 < 0.045:
        return None
    tens, s2, g2 = _digit(area, 33)
    if s2 < 0.47:
        return ones
    if s2 < 0.52 or g2 < 0.045:
        return None
    hundreds, s3, g3 = _digit(area, 17)
    n = tens * 10 + ones
    if hundreds == 1 and s3 > 0.69 and g3 > 0.07:
        n += 100
    return n if n <= 150 else None


def vitals(frame):
    hp = _health(frame)
    ammo = _ammo(frame)
    skill_hsv = cv2.cvtColor(frame[692:705, 493:792], cv2.COLOR_BGR2HSV)
    h, s, v = cv2.split(skill_hsv)
    available = (h >= 64) & (h < 103) & (s >= 65) & (v > 152)
    ability = [bool(available[:, i * 75 : i * 75 + 68].mean() > 0.10) for i in range(4)]
    return hp, ability, ammo
