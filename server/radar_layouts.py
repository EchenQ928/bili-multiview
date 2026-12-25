"""Register the visible minimap against a small set of local floor masks.

Each reference is a 1-bit median occupancy grid from multiple local clips.
It contains neither game frames nor portraits. A, B, C anchor the measured
site letters on that grid. The two keys are layout IDs, not a general map
classifier. An unrecognized map still gets the ordinary per-view detector.
"""

import base64
import json
import math
import zlib
from pathlib import Path

import cv2
import numpy as np

WIDTH, HEIGHT = 170, 158
BORDER = np.ones((9, 9), "uint8")


def detector():
    return cv2.SIFT_create(nfeatures=150, nOctaveLayers=3, contrastThreshold=0.042, sigma=1.45)


def features(sift, image):
    pts, data = sift.detectAndCompute(image, None)
    return np.array([k.pt for k in pts], dtype=np.float32), data


def references():
    sift = detector()
    for entry in json.loads(Path(__file__).with_suffix(".json").read_text(encoding="utf-8")):
        raw = zlib.decompress(base64.b64decode(entry["mask"]))
        bits = np.unpackbits(np.frombuffer(raw, "uint8"), count=WIDTH * HEIGHT)
        template = cv2.GaussianBlur(bits.reshape(HEIGHT, WIDTH) * 255, (5, 5), 0.92)
        yield entry["key"], entry["sites"], template, *features(sift, template)


REFERENCES = tuple(references())


class Registration:
    def __init__(self):
        self.sift = detector()
        self.matcher = cv2.BFMatcher()

    def find(self, floor):
        """Estimate a similarity from reference to screen. Never mirror a map."""
        positions, data = features(self.sift, floor)
        if len(positions) < 8:
            return None
        found = []
        for name, sites, template, points, descriptors in REFERENCES:
            matches = self.matcher.knnMatch(data, descriptors, k=2)
            pairs = [(m.queryIdx, m.trainIdx) for m, alt in matches if m.distance < 0.86 * alt.distance]
            if len(pairs) < 7:
                continue
            left, right = zip(*pairs, strict=True)
            src = points[list(right)]
            matrix, mask = cv2.estimateAffinePartial2D(
                src, positions[list(left)], method=cv2.RANSAC, ransacReprojThreshold=2.4, maxIters=300
            )
            if matrix is None or not np.isfinite(matrix).all() or mask.sum() < 7:
                continue
            scale = math.hypot(*matrix[0, :2])
            if not 0.48 < scale < 1.58:
                continue
            # Reject matches concentrated on one repeating corner or marker.
            stable = src[mask.ravel() > 0]
            if min(stable.std(axis=0)) < 10 or len(np.unique(stable.round(), axis=0)) < 5:
                continue
            # A bright background can fill most of a radar. Require contrast
            # between expected corridors and a band across their outer edges.
            expected = cv2.warpAffine(template, matrix, (WIDTH, HEIGHT)) > 127
            outside = (cv2.dilate(expected.astype("uint8"), BORDER) > 0) & ~expected
            seen = floor > 127
            coverage = (expected & seen).sum() / max(1, expected.sum())
            separation = coverage - (outside & seen).sum() / max(1, outside.sum())
            if coverage < 0.52 or separation < 0.26:
                continue
            found.append((name, sites, matrix, int(mask.sum()), float(separation)))
        return found[0] if len(found) == 1 else None


def export(registration):
    name, sites, matrix, count, separation = registration
    # Full 340 x 316 HUD units. x' = ax - by + u, y' = bx + ay + v.
    a, b = matrix[0, 0], matrix[1, 0]
    u, v = 2 * matrix[:, 2]
    landmarks = {}
    for label, (x, y) in sites.items():
        sx, sy = (a * x - b * y + u) / 340, (b * x + a * y + v) / 316
        if 0.035 <= sx <= 0.965 and 0.095 <= sy <= 0.96:
            landmarks[label] = [round(float(sx), 3), round(float(sy), 3)]
    return dict(
        key=name,
        sites=landmarks,
        inliers=count,
        contrast=round(separation, 2),
        matrix=[round(float(n), 5) for n in (a, b, u, v)],
    )


def between(before, after):
    if not before or not after or before[0] != after[0]:
        return None
    # When a large camera turn breaks optical flow, the two *independently*
    # verified floor registrations can still place both images in one frame.
    inverse = cv2.invertAffineTransform(before[2])
    combined = after[2] @ np.vstack([inverse, [0, 0, 1]])
    scale = math.hypot(*combined[0, :2])
    return combined if abs(scale - 1) < 0.04 else None
