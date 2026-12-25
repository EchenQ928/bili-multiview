"""Short trails in the *current* player's minimap coordinates.

Estimate motion of the floor separately from motion of the live portraits.
A player-centred rotating view can translate and rotate in a single frame.
Drop history whenever the floor cannot be aligned reliably. Never project
a contact across rooms, through a gap, or after the marker has gone away.
"""

import math

import cv2
import numpy as np

from radar_layouts import Registration, between, export

KERNEL = np.ones((2, 2), "uint8")
W, H = 170, 158


def surface(h, s, v):
    gray = (s < 31) & (v >= 89) & (v <= 158)
    sites = (h > 17) & (h < 40) & (s < 125) & (v > 90) & (v < 164)
    floor = (gray | sites).astype("uint8")
    floor[:15] = 0
    floor[:29, 131:] = 0
    floor = cv2.morphologyEx(floor, cv2.MORPH_OPEN, KERNEL, anchor=(0, 1))
    floor = cv2.morphologyEx(floor, cv2.MORPH_CLOSE, KERNEL, anchor=(1, 0))
    return cv2.GaussianBlur(floor * 255, (3, 3), 0.8)


def register(previous, current):
    corners = cv2.goodFeaturesToTrack(
        previous, maxCorners=108, qualityLevel=0.04, minDistance=6, blockSize=4
    )
    if corners is None or len(corners) < 12:
        return None
    dst, status, error = cv2.calcOpticalFlowPyrLK(
        previous,
        current,
        corners,
        None,
        winSize=(11, 11),
        maxLevel=2,
        criteria=(cv2.TERM_CRITERIA_COUNT | cv2.TERM_CRITERIA_EPS, 11, 0.05),
    )
    keep = (status.ravel() > 0) & (error.ravel() < 39)
    if keep.sum() < 12:
        return None
    matrix, good = cv2.estimateAffinePartial2D(
        corners[keep], dst[keep], method=cv2.RANSAC, ransacReprojThreshold=1.4, maxIters=80
    )
    if matrix is None or good.sum() < 12 or not np.isfinite(matrix).all():
        return None
    # Inliers clustered on one marker or one announcement are insufficient.
    inliers = corners[keep][good.ravel() > 0].reshape(-1, 2)
    if min(inliers.std(axis=0)) < 12 or abs(math.hypot(*matrix[0, :2]) - 1) > 0.035:
        return None
    mapped = cv2.warpAffine(previous, matrix, (W, H), flags=cv2.INTER_NEAREST) > 128
    target = current > 128
    if (mapped & target).sum() < 0.45 * max(1, (mapped | target).sum()):
        return None
    return matrix


def projected(m, x, y):
    return (float(m[0, 0] * x + m[0, 1] * y + m[0, 2]), float(m[1, 0] * x + m[1, 1] * y + m[1, 2]))


class Motion:
    def __init__(self):
        self.previous = None
        self.at = 0
        self.paths = {}
        self.matcher = Registration()
        self.registration = None

    def before(self, hsv, now, tracker, teammates):
        current = surface(*hsv)
        matrix = None
        geometry = self.matcher.find(current)
        if self.previous is not None and 0 < now - self.at < 760:
            matrix = register(self.previous, current)
            if matrix is None:
                matrix = between(self.registration, geometry)
        self.registration = geometry
        self.previous, self.at = current, now
        if matrix is None:
            self.paths.clear()
            return
        # Use only the last 2.4 s and only when each intervening floor aligns.
        for name in list(self.paths):
            path = self.paths[name]
            if now - path[-1][0] > 740:
                del self.paths[name]
                continue
            self.paths[name] = [(t, *projected(matrix, x, y)) for t, x, y in path if now - t <= 2400]

        def point(x, y):
            a, b = projected(matrix, x / 2, y / 2)
            return round(a * 2), round(b * 2)

        # Correct the *search centres*. The detector must still find the
        # portrait, outline and colour in this frame to publish a position.
        if tracker and tracker.point:
            tracker.point = point(*tracker.point)
        if teammates:
            for name, (x, y, crop, ts) in list(teammates.recent.items()):
                x, y = point(x, y)
                if 0 <= x < 340 and 0 <= y < 316:
                    teammates.recent[name] = (x, y, crop, ts)
                else:
                    del teammates.recent[name]

    def plausible(self, key, x, y, now):
        path = self.paths.get(key)
        if not path:
            return True
        t, u, v = path[-1]
        return math.hypot(x - 2 * u, y - 2 * v) < 12 + (now - t) * 0.045

    def after(self, result, agent, now):
        if self.registration:
            result["layout"] = export(self.registration)
        trails = []
        for side in ("self", "ally", "enemy"):
            if side == "self":
                own = result["selfPt"]
                points = [(agent, *own)] if agent and own else []
            else:
                points = [(d["agent"], d["x"], d["y"]) for d in result[side + "Dots"]]
            for name, x, y in points:
                key = (side, name)
                path = self.paths.setdefault(key, [])
                if not self.plausible(key, x * W * 2, y * H * 2, now):
                    path.clear()
                path.append((now, x * W, y * H))
                visible = [(t, a, b) for t, a, b in path if 0 <= a <= W and 0 <= b <= H]
                if len(visible) < 3 or now - visible[0][0] < 560:
                    continue
                distance = math.hypot(x * W - visible[0][1], y * H - visible[0][2])
                if distance < 3.2:
                    continue
                coords = [[round(a / W, 3), round(b / H, 3)] for _, a, b in visible]
                trails.append(dict(side=side, agent=name, points=coords, spanMs=now - visible[0][0]))
        result["trails"] = trails
