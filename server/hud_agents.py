"""Optional agent portraits and ability templates shared by all live sources."""

import json
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np

from hud_match import Portraits
from radar import Minimap

SERVER = Path(__file__).resolve().parent
ICONS = SERVER.parent / ".runtime" / "assets" / "agents"
MANIFEST = SERVER / "agent_icons" / "manifest.json"
ABILITY_SLOTS = [("C", 495, 570), ("Q", 570, 645), ("E", 640, 715), ("X", 710, 790)]


def _image(file, mode):
    # np.fromfile handles Unicode directories on Windows. One truncated
    # optional icon must never disable recognition for every other agent.
    try:
        if not (32 < file.stat().st_size <= 2 * 1024 * 1024):
            return None
        return cv2.imdecode(np.fromfile(file, dtype=np.uint8), mode)
    except (OSError, ValueError, cv2.error):
        return None


def load_agents(root=ICONS, manifest=MANIFEST, previous=None):
    records = {}
    for spec in json.loads(manifest.read_text(encoding="utf-8")):
        existing = (previous or {}).get(spec["name"])
        if existing:
            # A frame may still be reading the previous generation.
            record = {**existing, "ab24": existing["ab24"].copy(), "ab30": existing["ab30"].copy()}
        else:
            image = _image(root / spec["file"], cv2.IMREAD_COLOR)
            if image is None:
                continue
            face = cv2.resize(image, (28, 28), interpolation=cv2.INTER_AREA)
            record = {"bgr28": face, "bgr28_flip": cv2.flip(face, 1), "ab24": {}, "ab30": {}}
        for slot, filename in spec.get("abilities", {}).items():
            if slot in record["ab24"]:
                continue
            icon = _image(root / "abilities" / filename, cv2.IMREAD_GRAYSCALE)
            if icon is None:
                continue
            values = icon.astype(np.float32) / 255.0
            for size in (24, 30):
                scaled = cv2.resize(values, (size, size), interpolation=cv2.INTER_AREA)
                record[f"ab{size}"][slot] = scaled - float(scaled.mean())
        records[spec["name"]] = record
    return records


@dataclass(frozen=True)
class References:
    agents: dict
    portraits: Portraits
    radar: Minimap


class ReferenceCatalog:
    """One writer builds immutable snapshots for all player threads."""

    def __init__(self, root=ICONS, manifest=MANIFEST):
        self.root, self.manifest = root, manifest
        specs = json.loads(manifest.read_text(encoding="utf-8"))
        self.total = sum(1 + len(s.get("abilities", {})) for s in specs)
        self.loaded = -1
        self.current = None
        self.refresh()

    @property
    def complete(self):
        return self.loaded >= self.total

    def refresh(self):
        if self.complete:
            return False
        previous = self.current.agents if self.current else None
        agents = load_agents(self.root, self.manifest, previous)
        count = sum(1 + len(row["ab24"]) for row in agents.values())
        if count <= self.loaded:
            return False
        self.current = References(agents, Portraits(agents), Minimap(agents))
        self.loaded = count
        return True
