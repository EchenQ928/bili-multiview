"""Chinese HUD notices and spike cues from the supplied match recordings.

The feature table stores small, zero-mean quantized high-pass descriptors.
Input is a 1280x720 normalized frame. Match position is constrained so e.g.
chat text or bullet tracers cannot be read as an objective.
"""

import base64
import json
import zlib
from pathlib import Path

import cv2
import numpy as np


def load():
    result = {}
    doc = json.loads(Path(__file__).with_suffix(".json").read_text(encoding="utf-8"))
    for key, (box, data) in doc.items():
        x, y, right, bottom, k = box
        values = np.frombuffer(zlib.decompress(base64.b64decode(data)), dtype="int8")
        result[key] = (box, values.reshape((bottom - y) // k, (right - x) // k).astype("float32"))
    return result


TABLE = load()
# Reflect only messages which were actually visible. No inference about
# the player who took an objective from a teammate's progress bar.
MESSAGES = {
    "plantAlly": "队友正在部署",
    "plantSelf": "爆能器启动中",
    "planted": "爆能器已部署",
    "carrierDown": "击败爆能器携带者",
    "carrying": "你拥有爆能器",
    "plantPrompt": "可以部署爆能器",
    "recharged": "招牌技能充能完毕",
    "clutch": "力克千钧",
    "buy": "购买阶段",
    "won": "获胜",
    "shop": "购买菜单",
    "defuse": "正在拆除爆能器",
}


def recognition(frame):
    gray = cv2.cvtColor(frame[:190, 500:780], cv2.COLOR_BGR2GRAY).astype("float32")
    fine = gray - cv2.GaussianBlur(gray, (0, 0), 1.35)
    coarse = gray - cv2.GaussianBlur(gray, (0, 0), 3.7)
    scores = {}
    for key, ((x, y, r, b, k), template) in TABLE.items():
        margin = k * 2
        left, top = x - margin - 500, y - margin
        if key == "spike":
            h, s, v = cv2.split(
                cv2.cvtColor(frame[top : b + margin, x - margin : r + margin], cv2.COLOR_BGR2HSV)
            )
            candidate = (((h <= 10) | (h >= 168)) & (s > 90) & (v >= 80)).astype("float32")
        else:
            candidate = (fine if k == 1 else coarse)[top : b + margin, left : r + margin - 500]
        if k > 1:
            candidate = cv2.resize(
                candidate, (template.shape[1] + 4, template.shape[0] + 4), interpolation=cv2.INTER_AREA
            )
        scores[key] = float(cv2.matchTemplate(candidate, template, cv2.TM_CCOEFF_NORMED).max())
    scores["won"] = max(scores.pop("wonSmall"), scores["won"])
    return scores


def progress(frame):
    """Normalized fill of the yellow objective bar, or None on weak evidence."""
    area = frame[122:135, 554:726]
    h, s, v = cv2.split(cv2.cvtColor(area, cv2.COLOR_BGR2HSV))
    yellow = (h >= 18) & (h <= 41) & (s >= 13) & (s <= 133) & (v >= 176)
    line = yellow.mean(axis=0) > 0.58
    n = int(line.sum())
    if n < 5 or line[:n].mean() < 0.84:
        return None
    if n < 163 and np.mean(v[:, n:]) > np.mean(v[:, :n]) - 27:
        return None
    return round(n / 172, 2)


class Notices:
    def __init__(self):
        self.key = None
        self.matches = 0
        self.last_stamp = 0
        self.last_progress = None
        self.advances = 0
        self.last_spike = 0
        self.spike_since = None
        self.last_icon = 0

    def _planted(self, now, spike, key, clock):
        # A weak icon during a flash can only sustain an established plant.
        # It never starts a new plant or advances the strong evidence deadline.
        if key in ("clutch", "won", "buy", "shop", "plantSelf", "plantAlly"):
            self.spike_since = None
            return False
        if not 0 <= now - self.last_icon <= 700:
            self.spike_since = None
        if spike > 0.54 or key == "planted":
            if self.spike_since is None:
                self.spike_since = now
            self.last_spike = self.last_icon = now
        elif self.spike_since is not None:
            if (
                clock is None
                and spike >= 0.38
                and self.last_spike - self.spike_since >= 220
                and now - self.last_spike <= 2600
            ):
                self.last_icon = now
            elif now - self.last_spike > 700:
                self.spike_since = None
        return self.spike_since is not None

    def read(self, frame, now, clock=None):
        scores = recognition(frame)
        spike = scores.pop("spike")
        name = max(scores, key=scores.get)
        cutoff = {
            "plantPrompt": 0.54,
            "shop": 0.39,
            "plantAlly": 0.38,
            "planted": 0.33 if spike > 0.55 else 0.52,
        }.get(name, 0.46)
        match = scores[name] >= cutoff
        if match:
            self.matches = self.matches + 1 if self.key == name and now - self.last_stamp < 1200 else 1
            self.key = name
            self.last_stamp = now
        elif now - self.last_stamp > 500:
            self.key = None
        if spike > 0.54 and not match and self.key in ("plantSelf", "plantAlly"):
            self.key = None
        key = self.key
        is_planted = self._planted(now, spike, key, clock)
        bar = progress(frame) if is_planted or key in ("plantSelf", "plantAlly") else None
        # A defuse requires the spike and a rising, correctly colored bar.
        if bar is None:
            self.advances = 0
        elif self.last_progress is not None and 0.01 <= bar - self.last_progress < 0.32:
            self.advances += 1
        else:
            self.advances = 0
        self.last_progress = bar
        if is_planted and self.advances >= 2 and not key:
            key = "defuse"
        return {
            "objectiveConfirmed": key == "defuse" or bool(key == "plantSelf" and self.matches >= 2),
            "notice": key,
            "noticeText": MESSAGES.get(key),
            "spikePlanted": is_planted,
            "spikeElapsedSec": round((now - self.spike_since) / 1000, 1) if is_planted else None,
            "objectiveProgress": bar if key in ("plantSelf", "plantAlly", "defuse") else None,
        }
