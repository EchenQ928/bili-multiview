"""Distinguish Phoenix's Run It Back return from a scored elimination."""

import cv2
import numpy as np


def _shape():
    # Approximate the white ring and the two inward sloping marks in the
    # victim-coloured panel. Coordinates are in the normalized 720p HUD.
    y, x = np.mgrid[-11:12, -15:16]
    radius = np.hypot(x, y)
    ring = (radius >= 11.8) & (radius <= 13.55)
    slope = 6 - 0.72 * np.maximum(0, y - 1)
    wings = (np.abs(np.abs(x) - slope) <= 1.4) & (y >= -4) & (y <= 6)
    middle = ((abs(x) <= 2) & (y >= 0) & (y <= 3)) | ((abs(x) <= 1) & (y == -3))
    return cv2.GaussianBlur((ring | wings | middle).astype(np.float32), (3, 3), 0.75)


_SYMBOL = _shape()


def has_return_symbol(strip):
    # Minimum of the blue and red channels isolates white on either tint.
    ink = np.minimum(strip[:, :, 0], strip[:, :, 2]).astype(np.float32)
    scores = cv2.matchTemplate(ink, _SYMBOL, cv2.TM_CCOEFF_NORMED)
    _, best, _, (x, y) = cv2.minMaxLoc(scores)
    if best < 0.64:
        return False
    patch = ink[y : y + 23, x : x + 31]
    # An empty ability ring is insufficient. Test the central shape
    # independently, so the circumference cannot dominate the match.
    center = patch[6:18, 7:24]
    match = cv2.matchTemplate(center, _SYMBOL[6:18, 7:24], cv2.TM_CCOEFF_NORMED)
    return bool(match[0, 0] >= 0.4 and patch.max() - patch.min() >= 55)


class PhoenixReturns:
    """Remember at most one return per side on a single camera."""

    def __init__(self):
        self.hidden = set()
        self.last = {}

    def start(self):
        self.hidden.clear()

    def suppress(self, frame, row, ally, killer, left, now):
        y = 76 + 26 * row
        if has_return_symbol(frame[y - 15 : y + 15, 995:1245]):
            stamp = now
        else:
            # A chat bubble can briefly cover the icon, or the whole row.
            # Never extend the original timestamp on a cached match. A
            # second, lower notification is still a possible real death.
            saved = self.last.get(ally)
            if not saved or not killer:
                return False
            i, name, x, stamp = saved
            if row > i or name != killer or abs(x - left) > 2 or not 0 < now - stamp <= 2200:
                return False
        self.last[ally] = (row, killer, left, stamp)
        self.hidden.add(row)
        return True

    def remove(self, event):
        if not self.hidden:
            return event
        return {
            **event,
            "killDetails": [d for d in event["killDetails"] if d["row"] not in self.hidden],
        }
