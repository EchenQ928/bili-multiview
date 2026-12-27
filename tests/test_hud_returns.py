"""Use generated shapes and fake portraits. No clips or account data."""

import sys
import unittest
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))
from hud_events import KillEvidence, read_feed
from hud_returns import PhoenixReturns, has_return_symbol


def board(rows):
    img = np.zeros((200, 1280, 3), np.uint8)
    for i, (ally, icon) in enumerate(rows):
        y = 76 + i * 26
        green, red = (150, 175, 38), (62, 74, 210)
        img[y - 11 : y + 12, 965:1120] = green if ally else red
        img[y - 11 : y + 12, 1120:1257] = red if ally else green
        img[y - 5 : y, 1060:1101] = 241
        if icon == "plain":
            continue
        canvas = img.copy()
        white = (247, 247, 247)
        cv2.circle(canvas, (1148, y - 1), 13, white, 2, cv2.LINE_AA)
        if icon != "ring":
            for s in (1, -1):
                points = np.array([(1148 + s * 6, y - 5), (1148 + s * 6, y), (1148 + s * 3, y + 4)])
                cv2.polylines(canvas, [points], False, white, 2, cv2.LINE_AA)
            cv2.circle(canvas, (1148, y + 1), 2, white, -1, cv2.LINE_AA)
        img = canvas
    return cv2.GaussianBlur(img, (3, 3), 0.6)


class Faces:
    def __init__(self, victim="不死鸟", shooter="零", x=118):
        self.victim, self.shooter, self.x = victim, shooter, x

    def read_face(self, _image, _candidates, victim):
        return (self.victim, 0) if victim else (self.shooter, self.x)


class ReturnTest(unittest.TestCase):
    def test_return_uses_victim_and_inner_mark_on_either_team(self):
        for ally in (False, True):
            for icon, expected in [("return", 0), ("ring", 1), ("plain", 1)]:
                frame = board([(ally, icon)])
                self.assertEqual(len(read_feed(frame, Faces(), [], [])), expected, (ally, icon))
                for other in ("暮蝶", "雷兹", None):
                    self.assertEqual(len(read_feed(frame, Faces(other), [], [])), 1)
        self.assertFalse(has_return_symbol(np.full((30, 250, 3), 188, np.uint8)))

    def test_real_second_row_survives_and_return_cannot_claim_a_personal_kill(self):
        history = PhoenixReturns()
        frame = board([(True, "return"), (True, "plain")])
        rows = read_feed(frame, Faces(), [], [], returns=history, ts=5000)
        self.assertEqual([r["row"] for r in rows], [1])
        hits = {
            "selfKillByFeed": True,
            "killBanner": True,
            "killDetails": [{"row": i, "headshot": False, "confidence": 0.83} for i in (0, 1)],
        }
        verified = KillEvidence().verify(history.remove(hits), rows, "零", 5000)
        self.assertEqual([d["row"] for d in verified["killDetails"]], [1])
        one = {**hits, "killDetails": hits["killDetails"][:1]}
        self.assertFalse(KillEvidence().verify(history.remove(one), rows, "零", 5000).get("killBanner"))

    def test_short_occlusion_cannot_extend_or_transfer_a_block(self):
        original = board([(True, "return")])
        for dt, ally, faces in [
            (500, False, Faces()),
            (500, True, Faces(shooter="霓虹")),
            (500, True, Faces(x=84)),
            (2201, True, Faces()),
            (-1, True, Faces()),
        ]:
            h = PhoenixReturns()
            read_feed(original, Faces(), [], [], returns=h, ts=5000)
            rows = read_feed(board([(ally, "plain")]), faces, [], [], returns=h, ts=5000 + dt)
            self.assertEqual(len(rows), 1, (dt, ally))
        h = PhoenixReturns()
        read_feed(original, Faces(), [], [], returns=h, ts=5000)
        self.assertEqual(len(read_feed(board([(True, "plain")]), Faces(), [], [])), 1)
        for t in (5700, 6350, 7050):
            self.assertFalse(read_feed(board([(True, "plain")]), Faces(), [], [], returns=h, ts=t))
        self.assertEqual(
            len(read_feed(board([(True, "plain")]), Faces(), [], [], returns=h, ts=7300)),
            1,
        )


if __name__ == "__main__":
    unittest.main()
