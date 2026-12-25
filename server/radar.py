"""Read Valorant minimap portraits from an existing 16:9 player feed.

Coordinates are relative to the captured region, so both fixed and rotating
minimaps work. Never project the positions onto a different player's map.
"""

import cv2
import numpy as np

from radar_allies import read as allied_portrait
from radar_self import obstructed

WIDTH, HEIGHT = 340, 316


def crop(frame):
    return frame[:HEIGHT, :WIDTH]


def kernel(radius):
    y, x = np.ogrid[-5:6, -5:6]
    d = np.hypot(y, x)
    ring = np.maximum(0, 1 - np.abs((d - radius) / 0.82))
    mid = np.clip(radius - 0.48 - d, 0, 1)
    outside = (d > radius + 0.5) & (d < radius + 1.65)
    return (ring / ring.sum() - 0.70 * mid / mid.sum() - 0.30 * outside / outside.sum()).astype(
        "float32"
    )


RADII = (2.0, 2.55, 3.1, 3.75)
KERNELS = tuple(kernel(r) for r in RADII)
ANGLE = np.arange(0, 2 * np.pi, np.pi / 8)
CX, CY = np.cos(ANGLE), np.sin(ANGLE)
DIR = np.column_stack((CX, CY))
RING = [(np.rint(CY * radius).astype(int), np.rint(CX * radius).astype(int)) for radius in range(3, 10)]
RAYS = [
    (np.rint(CY * radius).astype(int), np.rint(CX * radius).astype(int)) for radius in range(8, 25, 2)
]


def xy(point):
    return [round(point[0] / WIDTH, 3), round(point[1] / HEIGHT, 3)] if point else None


def compass(white, position):
    x, y = position
    if not 25 <= x < WIDTH - 25 or not 25 <= y < HEIGHT - 25:
        return None
    radial = np.array([white[y + dy, x + dx] for dy, dx in RAYS])
    # The local player's white triangular arrow lies just beyond the rim.
    weight = 0.75 * radial[:2].mean(0) + 0.25 * radial[2:].mean(0)
    vector = weight @ DIR
    norm = np.linalg.norm(vector)
    if norm < 0.42 or weight.max() < 0.30:
        return None
    return (vector / norm).round(3).tolist()


class Minimap:
    def __init__(self, agents):
        self.stamps = {}
        for name, record in agents.items():
            self.stamps[name] = {}
            for size in (9, 11, 13, 15, 17):
                icon = cv2.resize(record["bgr28"], (size, size), interpolation=cv2.INTER_AREA)
                cut = round(size / 5)
                icon = icon[cut:-cut, cut:-cut].copy()
                self.stamps[name][size] = cv2.cvtColor(icon, cv2.COLOR_BGR2GRAY)

    def portrait(self, gray, x, y, names, radius, refine=2):
        scores = []
        sizes = ((9, 11), (9, 11, 13), (11, 13, 15), (13, 15, 17))[radius]
        for name in names:
            best = 0.0
            for size in sizes:
                tpl = self.stamps[name][size]
                p = tpl.shape[0] // 2 + refine
                region = gray[y - p : y + p + 1, x - p : x + p + 1]
                _, score, _, at = cv2.minMaxLoc(cv2.matchTemplate(region, tpl, cv2.TM_CCOEFF_NORMED))
                distance = abs(at[0] - refine) + abs(at[1] - refine)
                best = max(best, score - distance * 0.026 - (0.028 if size == 9 else 0))
            scores.append((best, name))
        if not scores:
            return 0, None
        scores.sort(reverse=True)
        strength, name = scores[0]
        if strength < 0.625 or (len(scores) > 1 and strength - scores[1][0] < 0.045):
            name = None
        return round(float(strength), 2), name

    @staticmethod
    def candidates(signal, nearby, threshold, minimum=0.38):
        small = cv2.resize(signal, (WIDTH // 2, HEIGHT // 2), interpolation=cv2.INTER_AREA)
        if cv2.countNonZero((small > 0.3).astype("uint8")) < 9:
            return []
        maps = [cv2.filter2D(small, -1, mat) for mat in KERNELS]
        peaks = np.maximum.reduce(maps)
        peaks[:18] = peaks[-6:] = 0
        peaks[:, :6] = peaks[:, -6:] = 0
        # Exclude the top frame counter, scoreboard and external chat labels.
        peaks[:30, 126:] = 0
        peaks[nearby < 0.105] = 0
        ys, xs = np.where((peaks >= threshold) & (peaks == cv2.dilate(peaks, np.ones((7, 7), "uint8"))))
        raw = sorted(zip(peaks[ys, xs], xs, ys, strict=True), reverse=True)[:10]
        found = []
        for score, px, py in raw:
            scale = int(np.argmax([m[py, px] for m in maps]))
            x, y = int(px * 2), int(py * 2)
            low = max(0, int(2 * RADII[scale]) - 4)
            # Accept a partial outline (overlapping portraits), not a straight
            # wall segment, background flash, or red zone filling the centre.
            rays = np.maximum.reduce([signal[y + dy, x + dx] for dy, dx in RING[low : low + 4]])
            coverage = float((rays > 0.29).mean())
            if coverage < minimum or np.mean(signal[y - 2 : y + 3, x - 2 : x + 3]) > 0.65:
                continue
            found.append((float(score), x, y, scale, coverage))
        return found

    def scan(
        self,
        area,
        ours,
        theirs,
        agent,
        alive,
        hostile_allowed=True,
        tracker=None,
        now=0,
        surviving=None,
        teammates=None,
        motion=None,
        spike=None,
    ):
        small = cv2.resize(area, (WIDTH // 2, HEIGHT // 2), interpolation=cv2.INTER_AREA)
        h, s, v = cv2.split(cv2.cvtColor(small, cv2.COLOR_BGR2HSV))
        floor = (s < 32) & (v >= 90) & (v <= 155)
        nearby = cv2.blur(floor.astype("float32"), (18, 18))
        # The gray map is translucent. Require both a sizable floor and a
        # non-uniform background to avoid measuring a shop menu or flash.
        valid = 0.035 < float(floor.mean()) < 0.63 and np.count_nonzero(nearby > 0.33) > 400
        walk = (s < 55) & (v >= 86) & (v <= 227) & (nearby > 0.05)
        walk |= (h > 19) & (h < 41) & (s < 106) & (v >= 100) & (nearby > 0.11)
        walk = cv2.morphologyEx(walk.astype("uint8"), cv2.MORPH_CLOSE, np.ones((3, 3), "uint8"))
        result = dict(
            valid=bool(valid),
            selfPt=None,
            allyPts=[],
            enemyPts=[],
            allyDots=[],
            enemyDots=[],
            coneVec=None,
            selfConfidence=None,
        )
        if not valid:
            return result, walk
        if motion is not None:
            motion.before((h, s, v), now, tracker, teammates)
        b, g, r = cv2.split(area.astype("float32"))
        # White rim = local camera. A yellow badge means spike possession.
        white = np.clip((cv2.min(cv2.min(r, g), b) - 145) / 85, 0, 1)
        cyan = np.clip((0.55 * g + 0.45 * b - r - 12) / 60, 0, 1) * np.clip((g - 87) / 95, 0, 1)
        # Enemy highlights follow the player's accessibility setting,
        # including yellow and purple. Only accept a verified opponent face.
        yellow = np.clip((cv2.min(r, g) - b - 10) / 52, 0, 1) * np.clip((r - 82) / 95, 0, 1)
        red = np.clip((r - cv2.max(g, b) - 16) / 62, 0, 1) * np.clip((r - 71) / 85, 0, 1)
        purple = np.clip((cv2.min(r, b) - g - 15) / 55, 0, 1) * np.clip((r - 85) / 95, 0, 1)
        hostile = cv2.max(cv2.max(yellow, red), purple)
        gray = cv2.cvtColor(area, cv2.COLOR_BGR2GRAY)
        anchor = None
        personal = []
        for strength, x, y, scale, coverage in self.candidates(white, nearby, 0.165) if alive else []:
            if obstructed(gray, x, y):
                continue
            patch = gray[y - 8 : y + 9, x - 8 : x + 9]
            if patch.mean() < 83 or np.mean(patch < 40) > 0.33 or coverage < 0.5:
                continue
            certainty, name = self.portrait(gray, x, y, [agent] if agent else ours, scale, 3)
            if not name and (strength < 0.265 or coverage < 0.75 or certainty < 0.52):
                continue
            score = strength + coverage * 0.16 + certainty * 0.42
            personal.append((score, (x, y), name, certainty))
        if tracker is not None and alive:
            anchor, conf = tracker.find(
                area, gray, agent, nearby, max(personal) if personal else None, now
            )
        elif personal:
            score, anchor, name, conf = max(personal)
        if alive and agent and spike and spike["kind"] == "carrier":
            x, y = spike["point"]
            center = (round(x * WIDTH), round(y * HEIGHT))
            if not anchor or np.hypot(anchor[0] - center[0], anchor[1] - center[1]) > 5:
                anchor, conf = center, spike["confidence"]
                if tracker is not None:
                    tracker.point, tracker.observed, tracker.agent = center, now, agent
        if anchor:
            result.update(selfPt=xy(anchor), selfConfidence=conf, coneVec=compass(white, anchor))
            cv2.circle(walk, (anchor[0] // 2, anchor[1] // 2), 4, 1, -1)

        for key, mask, names in [("ally", cyan, ours), ("enemy", hostile, theirs)]:
            if key == "enemy" and (not hostile_allowed or not theirs):
                continue
            assigned = set()
            occupied = {"self": anchor} if anchor else {}
            if key == "ally" and alive and agent:
                assigned.add(agent)
            for strength, x, y, scale, coverage in self.candidates(
                mask, nearby, 0.110 if key == "ally" else 0.10, 0.29 if key == "ally" else 0.18
            ):
                if key == "ally" and anchor and np.hypot(x - anchor[0], y - anchor[1]) < 6:
                    continue
                if key == "enemy":
                    inner = np.s_[y - 6 : y + 7, x - 6 : x + 7]
                    around = np.s_[y - 10 : y + 11, x - 10 : x + 11]
                    if anchor and np.hypot(x - anchor[0], y - anchor[1]) < 8:
                        continue
                    center = gray[y - 3 : y + 4, x - 3 : x + 4]
                    if cyan[around].sum() > 9 or center.std() < 25 or center.min() > 104:
                        continue
                    if any(np.hypot(p[0] * WIDTH - x, p[1] * HEIGHT - y) < 8 for p in result["allyPts"]):
                        continue
                    tone = max([yellow, red, purple], key=lambda layer: layer[inner].sum())
                    if tone[inner].sum() < 11 or tone[inner].max() < 0.88:
                        continue
                    if tone is yellow:
                        delta = cv2.min(r[around], g[around]) - b[around]
                        if np.sum(delta > 93) > 18 or (delta > 65).sum() < 3:
                            continue
                        if delta.max() < 85 and strength < 0.145:
                            continue
                        if (delta[7:14, 7:14] > 55).sum() > 14:
                            continue
                conf, name = self.portrait(gray, x, y, names, scale)
                if key == "enemy":
                    if tone is not yellow and (coverage < 0.60 or conf < 0.72):
                        continue
                    if tone is yellow and name == "幽影" and center.mean() > 124:
                        continue
                    outer = mask[y - 11 : y + 12, x - 11 : x + 12]
                    if not name or conf < 0.645 or outer.mean() > 0.23 or outer.std() < 0.085:
                        continue
                    if np.mean(cyan[y - 4 : y + 5, x - 4 : x + 5]) > 0.32:
                        continue
                else:
                    name, conf, (x, y) = allied_portrait(area, x, y, scale, names, name, conf)
                    if name == agent and alive or name and surviving and name not in surviving:
                        continue
                    if not name and (
                        strength < 0.22
                        or coverage < 0.55
                        or gray[y - 4 : y + 5, x - 4 : x + 5].std() < 21
                    ):
                        continue
                    if name and name in assigned:
                        continue
                    if (
                        name
                        and motion
                        and conf < 0.82
                        and not motion.plausible(("ally", name), x, y, now)
                    ):
                        continue
                point = xy((x, y))
                result[key + "Pts"].append(point)
                cv2.circle(walk, (x // 2, y // 2), 4, 1, -1)
                if name and name not in assigned:
                    assigned.add(name)
                    result[key + "Dots"].append(dict(agent=name, x=point[0], y=point[1], conf=conf))
                    if key == "ally" and teammates is not None:
                        occupied[name] = (x, y)
                        if conf >= 0.71:
                            teammates.record(area, name, x, y, now)
                if len(result[key + "Pts"]) >= (4 if key == "ally" and anchor else 5):
                    break
            if key == "ally" and teammates is not None:
                for name, x, y, conf in teammates.recover(
                    area, cyan, now, surviving or ours, agent if alive else None, occupied
                ):
                    # If an unlabelled ring exists here, use its confirmed
                    # position instead of showing two circles on one target.
                    if motion and not motion.plausible(("ally", name), x, y, now):
                        continue
                    pos = xy((x, y))
                    dots = result["allyPts"]
                    near = next(
                        (
                            i
                            for i, p in enumerate(dots)
                            if np.hypot(p[0] * WIDTH - x, p[1] * HEIGHT - y) < 7
                        ),
                        None,
                    )
                    if near is not None:
                        dots[near] = pos
                    elif len(dots) < (4 if anchor else 5):
                        dots.append(pos)
                    else:
                        continue
                    cv2.circle(walk, (x // 2, y // 2), 4, 1, -1)
                    result["allyDots"].append(
                        dict(agent=name, x=pos[0], y=pos[1], conf=conf, tracked=True)
                    )
        if motion is not None:
            motion.after(result, agent, now)
        return result, walk
