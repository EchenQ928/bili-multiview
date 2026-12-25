"""Conservative crosshair-contact evidence for Valorant's outline colours."""

import cv2
import numpy as np

CLOSE = np.ones((9, 5), dtype="uint8")


def outline(frame, supported=False):
    # Keep the weapon model and most of the ability effects outside this ROI.
    b, g, r = cv2.split(frame[251:454, 529:751].astype("float32"))
    yellow = cv2.min(r, g)
    violet = cv2.min(r, b)
    masks = [
        ((yellow - b > 43) & (yellow > 147), yellow - b),
        ((violet - g > 75) & (violet > 133), violet - g),
        ((r - cv2.max(b, g) > 96) & (r > 181), r - cv2.max(b, g)),
    ]
    if sum(np.count_nonzero(m) for m, _ in masks) > b.size * 0.145:
        return None  # broad ability effects and impact flashes
    best = None
    for tone, (binary, saturation) in enumerate(masks):
        count = int(binary.sum())
        if count < 10 or count > binary.size * (0.055 if tone else 0.125):
            continue
        mask = binary.astype("uint8")
        # Bridge narrow gaps where a weapon obscures the silhouette, while
        # rejecting horizontal tracers and solid-colour barriers.
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, CLOSE)
        for x, y, w, h, _ in cv2.connectedComponentsWithStats(mask)[2][1:]:
            sub = binary[y : y + h, x : x + w]
            cx, cy = x + w / 2 - 111, y + h / 2 - 109
            if (
                abs(cx) > 93
                or abs(cy) > 72
                or cy > 53
                and abs(cx) > 30
                or h < (8 if supported else 15)
                or h > 170
                or w < 4
                or w > min(85, h * 1.25)
            ):
                continue
            if w > h * 0.85 and (abs(cx) > 48 or h > 45 or tone != 0):
                continue
            if tone and (h < 13 or w > 0.74 * h or w > 45 and not supported):
                continue
            around = np.s_[max(0, y - 9) : y + h + 9, max(0, x - 10) : x + w + 10]
            if tone == 0 and np.mean(b[around] - r[around] > 48) > 0.24:
                continue  # yellow streaks along a blue ability wall
            if (
                np.mean(g[around]) > 202
                or np.mean(cv2.min(r[around], g[around]) - b[around] > 60) > 0.43
            ):
                continue
            density = sub.mean()
            if density > 0.64 or density < 0.045 or np.sum(sub.any(axis=1)) < h * 0.58:
                continue
            peak = saturation[y : y + h, x : x + w].max()
            if peak < (68 if supported else 85):
                continue
            if not supported and (h < w or sub.sum() < 38):
                continue
            distance = abs(cx) + 0.7 * abs(cy)
            score = min(h / 34.0, 1) + min(1, sub.sum() / 110) - distance / 120
            if best is None or score > best[0]:
                best = (score, [int(x + 529), int(y + 251), int(w), int(h)])
    return best[1] if best else None


class Crosshair:
    def __init__(self):
        self.last = None
        self.at = -10000

    def read(self, frame, now, active, shooting, damage, radar):
        if not active:
            self.last = None
            return False, None
        supported = shooting or damage or radar
        box = outline(frame, supported) if active else None
        if not box:
            return False, None
        repeated = self.last and now - self.at <= 700 and abs(box[0] - self.last[0]) < 86
        self.at = now
        self.last = box
        return bool(supported or repeated), box
