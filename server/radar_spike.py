"""Minimap spike glyphs. The clock, banner or carrier portrait must agree.

Visual descriptors use yellow, luminance, blue and green residuals. For two
observed carrier portraits the reference includes both the white rim and
the tiny glyph that covers the lower-left part of the face.
"""

import base64
import json
import math
import zlib
from pathlib import Path

import cv2
import numpy as np


def patterns():
    table = {}
    data = json.loads(Path(__file__).with_suffix(".json").read_text(encoding="utf-8"))
    for key, records in data.items():
        for radius, shift, encoded in records:
            size = radius * 2 + 1
            raw = zlib.decompress(base64.b64decode(encoded))
            tile = np.frombuffer(raw, "int8").reshape((size, size, 4)).astype("float32")
            table.setdefault(key, []).append((radius, shift, tile))
    return table


TABLE = patterns()


def features(image):
    b, g, r = cv2.split(image.astype("float32"))
    gray = (r + g + b) / 3
    return cv2.merge(
        (
            np.clip(cv2.min(r, g) - b - 12, 0, 170),
            np.clip(gray - 130, -75, 75) * 0.54,
            np.clip(b - r, -40, 96) * 0.68,
            np.clip(g - r, -50, 90) * 0.72,
        )
    )


def yellow_marks(image):
    b, g, r = cv2.split(image.astype("int16"))
    yellow = cv2.min(r, g) - b
    hard = ((yellow > 40) & (r >= 81) & (g >= 85)).astype("uint8")
    hard[:31] = 0
    _, labels, stats, centers = cv2.connectedComponentsWithStats(hard, connectivity=8)
    marks = []
    for i in np.flatnonzero((stats[:, 4] >= 12) & (stats[:, 4] <= 110)):
        x, y, w, h, _ = stats[i]
        if min(w, h) < 3 or max(w, h) > 13 or abs(w - h) > 4 or x < 17 or y < 37 or y > 287 or x > 318:
            continue
        values = yellow[y : y + h, x : x + w][labels[y : y + h, x : x + w] == i]
        if values.max() < 57 or values.sum() < 729:
            continue
        u, v = centers[i]
        if u < 15 or u >= image.shape[1] - 16:
            continue
        marks.append((int(values.sum()), round(u), round(v)))
    return sorted(marks, reverse=True)[:6]


def attached(image, key):
    if key not in TABLE:
        return None
    winners = []
    for _, u, v in yellow_marks(image):
        for radius, shift, template in TABLE[key]:
            x, y = u + shift // 2, v - shift // 2
            tile = features(image[y - radius - 2 : y + radius + 3, x - radius - 2 : x + radius + 3])
            _, score, _, (left, top) = cv2.minMaxLoc(
                cv2.matchTemplate(tile, template, cv2.TM_CCOEFF_NORMED)
            )
            if score < (0.57 if key == "dropped" else 0.54):
                continue
            winners.append((score, u + left - 2 + shift, v + top - 2 - shift))
    winners.sort(reverse=True)
    if not winners or len(winners) > 1 and winners[0][0] - winners[1][0] < 0.08:
        return None
    return winners[0]


def deployed(image, layout):
    if not layout:
        return None
    a, b, *_ = layout["matrix"]
    radius = round(41 * math.hypot(a, b))
    candidates = []
    for site, (x, y) in layout["sites"].items():
        ax, ay = round(x * 340), round(y * 316)
        left, top = max(0, ax - radius - 7), max(0, ay - radius - 7)
        crop = features(image[top : ay + radius + 8, left : ax + radius + 8])
        best = None
        for r, _, template in TABLE["planted"]:
            _, score, _, (u, v) = cv2.minMaxLoc(cv2.matchTemplate(crop, template, cv2.TM_CCOEFF_NORMED))
            if score < 0.61:
                continue
            u, v = left + u + r, top + v + r
            if math.hypot(u - ax, v - ay) > radius:
                continue
            b, g, red = cv2.split(image[v - 5 : v + 6, u - 5 : u + 6].astype("int16"))
            amber = (cv2.min(red, g) - b > 36) & (red - b > 51)
            if amber.sum() < 23 or np.median((red - g)[amber]) < 0:
                continue
            if not best or best[0] < score:
                best = (score, u, v, site)
        if best:
            candidates.append(best)
    return candidates[0] if len(candidates) == 1 else None


def marker(kind, xy, confidence, site=None):
    return dict(
        kind=kind,
        point=[round(xy[0] / 340, 3), round(xy[1] / 316, 3)],
        confidence=round(confidence, 2),
        site=site,
    )


class SpikeMarker:
    def __init__(self):
        self.previous = None

    def read(self, image, situation, now, layout=None):
        observation = deployed(image, layout) if situation == "planted" else attached(image, situation)
        if not observation:
            self.previous = None
            return None
        score, x, y, *sites = observation
        site = sites[0] if sites else None
        prior = self.previous
        self.previous = (now, situation, x, y, site)
        if situation not in ("planted", "dropped"):
            # The HUD already confirmed possession independently.
            return marker("carrier", (x, y), score)
        # A yellow enemy circle and the spike share a hue. Confirm a stable
        # glyph in a second frame and never output the older position alone.
        if not prior or not 0 < now - prior[0] < 850 or prior[1] != situation or site != prior[4]:
            return None
        if math.hypot(x - prior[2], y - prior[3]) > 5:
            return None
        return marker(situation, (x, y), score, site)
