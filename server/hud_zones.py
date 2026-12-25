"""Conservative place labels from the Chinese minimap header."""

import base64
import json
import zlib
from pathlib import Path

import cv2
import numpy as np


def _templates():
    records = json.loads(Path(__file__).with_suffix(".json").read_text(encoding="utf-8"))
    result = []
    for title, center, left, right, source in records:
        values = np.frombuffer(zlib.decompress(base64.b64decode(source)), "int8")
        data = values.reshape(16, right - left).astype("float32")
        result.append((title, center, left, right, data))
    return result


PLACES = _templates()


def locate(minimap):
    g = cv2.cvtColor(minimap[:33, :210], cv2.COLOR_BGR2GRAY).astype("float32")
    contrast = g - cv2.GaussianBlur(g, (0, 0), 1.25)
    if (contrast[11:27, 75:196] > 40).sum() < 20:
        return None, 0.0
    scores = {}
    for title, _, x, end, data in PLACES:
        area = contrast[7:29, x - 3 : end + 3]
        confidence = float(cv2.matchTemplate(area, data, cv2.TM_CCOEFF_NORMED).max())
        scores[title] = max(confidence, scores.get(title, 0.0))
    first, other = sorted(scores.items(), key=lambda item: -item[1])[:2]
    if first[1] < 0.62 or first[1] - other[1] < 0.055:
        return None, 0.0
    return first[0], round(first[1], 2)


class Location:
    def __init__(self):
        self.last = None
        self.previous = None
        self.at = 0

    def read(self, minimap, now):
        name, conf = locate(minimap)
        if name and (conf >= 0.82 or self.previous == name):
            self.last, self.at = name, now
        self.previous = name
        if now - self.at > 600:
            self.last = None
        return self.last
