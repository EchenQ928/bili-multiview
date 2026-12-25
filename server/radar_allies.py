"""Secondary matcher for small allied portraits with a teal border.

Local game captures provide quantized zero-mean colour differences for seven
frequent agents. They are only used to confirm or correct an observed ring.
Other agents are still read by the general multi-scale portrait matcher.
"""

import base64
import json
import zlib
from pathlib import Path

import cv2
import numpy as np

from radar_self import chroma_matches


def load():
    result = {}
    for name, records in json.loads(
        Path(__file__).with_suffix(".json").read_text(encoding="utf-8")
    ).items():
        templates = []
        for size, green, blue, payload in records:
            raw = np.frombuffer(zlib.decompress(base64.b64decode(payload)), dtype="int8")
            rgb = raw.reshape(size, size, 3).astype("float32") * 3
            # Channel means are unnecessary for normalized correlation, but
            # mean chroma helps separate the violet and dark blue portraits.
            rgb += [blue, green, 0]
            for radius in (4, 5, 6, 7):
                side = radius * 2 + 1
                tpl = cv2.resize(rgb, (side, side), interpolation=cv2.INTER_LINEAR)
                templates.append((radius, tpl))
        result[name] = templates
    return result


TEMPLATES = load()


def distinct(area, x, y, name):
    p = area[y - 4 : y + 5, x - 4 : x + 5]
    luma = cv2.cvtColor(p, cv2.COLOR_BGR2GRAY)
    if luma.std() < 21 or luma.min() > 116:
        return False
    if name == "幽影":
        b, g, r = cv2.split(p.astype("int16"))
        if (b - r > 30).sum() < 24 or (b - g > 10).sum() < 14 or (r - g > 17).sum() > 16:
            return False
    return chroma_matches(area, x, y, name)


def read(area, x, y, scale, roster, name, confidence):
    # Start with the generic grayscale result. Never accept a similar shape
    # on a wall or ability icon with incompatible colours.
    if name and not distinct(area, x, y, name):
        name = None
    if name and (name not in TEMPLATES or confidence >= 0.81):
        return name, confidence, (x, y)
    crop = area[y - 10 : y + 11, x - 10 : x + 11].astype("float32")
    candidates = []
    for agent in roster:
        if agent not in TEMPLATES:
            continue
        best = None
        for radius, tpl in TEMPLATES[agent]:
            if abs(radius - 4 - scale) > 1:
                continue
            edge = 8 - radius
            zone = crop[edge:-edge, edge:-edge]
            _, peak, _, (i, j) = cv2.minMaxLoc(cv2.matchTemplate(zone, tpl, cv2.TM_CCOEFF_NORMED))
            if peak < 0.56 or best and peak < best[0]:
                continue
            b, g, r = cv2.split(zone[j : j + len(tpl), i : i + len(tpl)] - tpl)
            error = cv2.mean(cv2.absdiff(b, r))[0] + cv2.mean(cv2.absdiff(g, r))[0]
            score = peak - error * 0.002 - 0.012 * (abs(i - 2) + abs(j - 2))
            if not best or score > best[0]:
                best = (score, agent, (x + i - 2, y + j - 2))
        if best and distinct(area, *best[2], agent):
            candidates.append(best)
    candidates.sort(reverse=True)
    if candidates:
        score, other, point = candidates[0]
        gap = score - (candidates[1][0] if len(candidates) > 1 else 0)
        if name == other:
            return name, round(max(confidence, score), 2), point
        if (
            not name
            and score >= 0.58
            and gap > 0.045
            or name
            and score >= 0.72
            and gap > 0.12
            and confidence < 0.69
        ):
            return other, round(score, 2), point
    return name, confidence, (x, y)


class Teammates:
    """Re-find a recently read portrait when its outline is partly covered.

    No interpolation: every added label requires a current colour-template
    match, a teal rim and a unique position. Weak matches cannot refresh the
    template or extend the timeout.
    """

    def __init__(self):
        self.recent = {}

    def recover(self, area, cyan, now, known, local, occupied):
        found = []
        for name, (x, y, pattern, ts) in list(self.recent.items()):
            if now == ts:
                continue
            if not 0 < now - ts < 1260 or name == local or name not in known:
                del self.recent[name]
                continue
            if name in occupied:
                continue
            x0, y0 = max(6, x - 34), max(30, y - 34)
            box = area[y0 : min(y + 35, 310), x0 : min(x + 35, 334)]
            scores = cv2.matchTemplate(box, pattern, cv2.TM_CCOEFF_NORMED)
            _, peak, _, (a, b) = cv2.minMaxLoc(scores)
            if peak < 0.72:
                continue
            px, py = x0 + a + 6, y0 + b + 6
            if px > 252 and py < 60 or not distinct(area, px, py, name):
                continue
            if cyan[py - 7 : py + 8, px - 7 : px + 8].sum() < 11:
                continue
            if any(np.hypot(px - u, py - v) < 8 for u, v in occupied.values()):
                continue
            found.append((float(peak), name, px, py))
        for peak, name, px, py in sorted(found, reverse=True):
            if any(np.hypot(px - u, py - v) < 8 for u, v in occupied.values()):
                continue
            occupied[name] = px, py
            yield name, px, py, round(peak, 2)

    def record(self, area, name, x, y, now):
        self.recent[name] = (x, y, area[y - 6 : y + 7, x - 6 : x + 7].copy(), now)
