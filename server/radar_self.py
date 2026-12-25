"""Extra evidence for small, compressed local markers in a rotating HUD.

Quantized descriptors represent median local contrast and two chroma values
from manually checked positions in the supplied recordings. The ordinary
multi-scale ring + portrait detector remains available to the entire roster.
No image or coordinate from a previous observation is returned on its own.
"""

import base64
import json
import zlib
from pathlib import Path

import cv2
import numpy as np


def profiles():
    names = {}
    for name, examples in json.loads(
        Path(__file__).with_suffix(".json").read_text(encoding="utf-8")
    ).items():
        records = []
        for side, green, blue, data in examples:
            raw = np.frombuffer(zlib.decompress(base64.b64decode(data)), dtype="int8")
            records.append((raw.reshape((side, side)).astype("float32"), green, blue))
        names[name] = records
    return names


PROFILES = profiles()


def obstructed(gray, x, y):
    # Exclude bright horizontal streamer notices, especially at the bottom.
    band = gray[y - 7 : y + 7, max(0, x - 45) : x + 45]
    return bool((band > 205).mean() > 0.20)


def chroma_matches(image, x, y, agent):
    # A dark blue hood and a lavender portrait both have poor luma contrast
    # on the gray floor. Require some of their characteristic color even if
    # a neighboring icon covers the centre. A monochrome marker can abstain.
    records = PROFILES.get(agent)
    if not records:
        return True
    p = image[y - 4 : y + 5, x - 4 : x + 5].astype("int16")
    b, g, r = cv2.split(p)
    if min(v for _, _, v in records) > 40:
        return np.count_nonzero((b - r > 22) & (b - g > 9)) >= 10
    if min(u for _, u, _ in records) < -24 and max(v for _, _, v in records) > -16:
        return np.count_nonzero((r - g > 13) & (b - g > 5)) >= 13
    if max(u for _, u, _ in records) < -8 or min(u for _, u, _ in records) < -9:
        return np.count_nonzero(r - g > 7) >= 6
    if all(abs(u) + abs(v) < 8 for _, u, v in records):
        return np.count_nonzero((r - g > 15) | (b - g > 30)) < 24
    return True


class SelfMarker:
    def __init__(self):
        self.point = None
        self.observed = None
        self.agent = None

    def find(self, image, gray, agent, nearby, fallback, time_ms):
        previous = (
            self.point
            if self.observed is not None
            and self.agent == agent
            and (0 <= time_ms - self.observed <= 1050)
            else None
        )

        def distance(x, y):
            return np.hypot(previous[0] - x, previous[1] - y) if previous else None

        winner = None
        reference = gray[26:301, :322].astype("float32")
        for template, green, blue in PROFILES.get(agent, ()):
            scores = cv2.matchTemplate(reference, template, cv2.TM_CCOEFF_NORMED)
            radius = len(template) // 2
            for _ in range(5):
                _, peak, _, (px, py) = cv2.minMaxLoc(scores)
                if peak < 0.485:
                    break
                scores[max(0, py - 6) : py + 7, max(0, px - 6) : px + 7] = 0
                x, y = px + radius, py + radius + 26
                if x < 13 or (y < 59 and x > 252) or nearby[y // 2, x // 2] < 0.09:
                    continue
                d = distance(x, y)
                close = d is not None and d <= 16
                if obstructed(gray, x, y):
                    continue
                b, g, r = image[y - 2 : y + 3, x - 2 : x + 3].mean(axis=(0, 1))
                chroma = abs(g - r - green) + abs(b - r - blue)
                if chroma > 67 or blue > 42 and b - r < 22 or green < -26 and g - r > -10:
                    continue
                rim = image[y - radius : y + radius + 1, x - radius : x + radius + 1]
                if np.count_nonzero(rim.min(axis=2) > 176) < (1 if close else 3):
                    continue
                support = peak - chroma * 0.0021
                combined = support + (0.105 if close else 0)
                if d is not None and d > 33:
                    combined -= 0.12
                if combined >= 0.625 and (not winner or combined > winner[0]):
                    winner = combined, (x, y), round(float(support), 2)
        if winner:
            _, point, confidence = winner
        elif fallback:
            _, point, name, confidence = fallback
            d = distance(*point)
            if not agent and confidence < 0.8:
                return None, None
            if not chroma_matches(image, *point, agent):
                return None, None
            if (d is not None and d > 25 and confidence < 0.845) or (
                not name and d is None and confidence < 0.60
            ):
                return None, None
        else:
            return None, None
        self.point, self.observed, self.agent = point, time_ms, agent
        return point, confidence
