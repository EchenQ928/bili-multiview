"""Classify a few visually distinctive silhouettes in a 720p kill feed.

Coarse horizontal occupancy bands, not skins, colour names or a weapon list.
Only the Vandal was also identifiable by its localized equipment-slot label
in this sample. Use a family or no label when a subtype isn't verifiable.
"""

import cv2
import numpy as np


def descriptor(width, stripes):
    mask = np.zeros((18, width), np.float32)
    for y, x1, x2, h in stripes:
        mask[y : y + h, x1:x2] = 1
    return cv2.GaussianBlur(mask, (3, 3), 0.62)


# Upper receiver, barrel, buttstock, grip, and slanted magazine.
RIFLE = descriptor(
    55,
    [
        (1, 23, 44, 2),
        (2, 10, 45, 3),
        (3, 2, 53, 2),
        (5, 2, 11, 2),
        (7, 2, 8, 2),
        (9, 2, 6, 1),
        (5, 15, 30, 1),
        (6, 15, 19, 2),
        (8, 14, 17, 2),
        (10, 13, 16, 2),
        (6, 23, 28, 2),
        (8, 24, 29, 2),
        (10, 26, 31, 2),
        (12, 27, 33, 2),
        (14, 29, 32, 2),
    ],
)
# Long barrel with the raised optic and a tapered stock.
SCOPED = descriptor(
    78,
    [
        (1, 25, 36, 2),
        (3, 25, 36, 1),
        (4, 22, 75, 3),
        (6, 16, 50, 2),
        (7, 8, 26, 2),
        (9, 2, 18, 2),
        (11, 2, 16, 2),
        (13, 2, 10, 1),
        (14, 2, 7, 1),
        (15, 2, 5, 1),
    ],
)


def identify(strip, ally):
    # Maximize contrast between the white icon and the firing team's tint.
    signal = strip[:, :, 2 if ally else 0].astype("float32")
    rifle = float(cv2.matchTemplate(signal, RIFLE, cv2.TM_CCOEFF_NORMED).max())
    scoped = float(cv2.matchTemplate(signal, SCOPED, cv2.TM_CCOEFF_NORMED).max())
    if scoped >= 0.83 and scoped - rifle >= 0.06:
        return "狙击枪"
    if rifle >= 0.77 and rifle - scoped >= 0.06:
        return "狂徒" if rifle >= 0.87 else "步枪"
    return None
