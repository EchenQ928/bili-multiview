import json
import sys
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))
from hud_agents import ReferenceCatalog, load_agents
from sync_audio import BANDS, correlate_rooms, match_tracks, signature


class AssetTests(unittest.TestCase):
    def test_one_corrupt_icon_does_not_hide_neighbors(self):
        with tempfile.TemporaryDirectory(prefix="中文 user ") as folder:
            root = Path(folder)
            image = np.random.default_rng(3).integers(0, 255, (34, 34, 3), dtype=np.uint8)
            data = cv2.imencode(".png", image)[1].tobytes()
            (root / "one.png").write_bytes(data)
            (root / "two.png").write_bytes(bytes(360))
            (root / "abilities").mkdir()
            (root / "abilities" / "icon.png").write_bytes(data)
            spec = [
                dict(name=str(i), file=file, abilities={"E": "icon.png", "Q": "missing.png"})
                for i, file in enumerate(["one.png", "two.png", "missing.png", "one.png"])
            ]
            manifest = root / "icons.json"
            manifest.write_text(json.dumps(spec), encoding="utf-8")
            db = load_agents(root, manifest)
            self.assertEqual(set(db), {"0", "3"})
            self.assertEqual(db["0"]["bgr28"].shape, (28, 28, 3))
            self.assertEqual(set(db["3"]["ab24"]), {"E"})
            self.assertAlmostEqual(float(db["3"]["ab30"]["E"].mean()), 0.0, places=5)

    def test_live_asset_refresh_never_mutates_in_flight_frames(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "abilities").mkdir()
            manifest = root / "catalog.json"
            manifest.write_text(
                json.dumps([dict(name="test", file="agent.png", abilities={"C": "ability.png"})]),
                encoding="utf-8",
            )
            source = ReferenceCatalog(root, manifest)
            empty = source.current
            self.assertFalse(source.complete)
            self.assertFalse(source.refresh())
            data = cv2.imencode(".png", np.ones((32, 32, 3), dtype=np.uint8))[1].tobytes()
            (root / "agent.png").write_bytes(data)
            self.assertTrue(source.refresh())
            first = source.current
            self.assertIn("test", first.radar.stamps)
            self.assertIn("test", first.portraits.spectator)
            self.assertEqual(empty.agents, {})
            icon = np.full((32, 32, 4), 255, np.uint8)
            icon[:12, :, 3] = 0
            (root / "abilities" / "ability.png").write_bytes(cv2.imencode(".png", icon)[1].tobytes())
            self.assertTrue(source.refresh())
            self.assertTrue(source.complete)
            self.assertFalse(source.refresh())
            self.assertIs(first.agents["test"]["bgr28"], source.current.agents["test"]["bgr28"])
            self.assertNotIn("C", first.agents["test"]["ab30"])
            self.assertIn("C", source.current.agents["test"]["ab30"])


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.signal = np.random.default_rng(414).random((340, BANDS), dtype=np.float32)

    def snapshot(self, offset, origin=0):
        return origin, [(i * 25 + offset, v) for i, v in enumerate(self.signal)]

    def test_audio_offset_sign_and_range(self):
        first = signature(self.snapshot(0))
        other = signature(self.snapshot(1350))
        self.assertEqual(match_tracks(first, other)[0], 1350)
        self.assertEqual(match_tracks(other, first)[0], -1350)
        self.assertIsNone(match_tracks(first, signature(self.snapshot(25000))))

    def test_teams_and_history(self):
        history = {(0, 0, 1, 1): (5, 0)}
        snapshots = {
            1: ("A", 159, self.snapshot(0)),
            2: ("A", 161, self.snapshot(2000)),
            3: ("B", 162, self.snapshot(2500)),
        }
        edges = correlate_rooms(snapshots, 13000, history)
        self.assertEqual(len(edges), 1)
        self.assertEqual(edges[0]["mediaDeltaMs"], 2000)
        self.assertEqual(set(history), {(1, 159, 2, 161)})

        history.clear()
        result = correlate_rooms(snapshots, 14000, history, {1: 9, 2: 10})
        self.assertEqual((result[0]["relayA"], result[0]["relayB"]), (9, 10))
        correlate_rooms(snapshots, 15000, history, {1: 19, 2: 10})
        self.assertEqual(len(history), 2)
