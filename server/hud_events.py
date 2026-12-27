"""Conservative HUD evidence from a normalized 1280×720 player view."""

import cv2
import numpy as np

from hud_returns import PhoenixReturns
from hud_weapon import identify as weapon_name

# Normalized luma of the small local-player '我' in the killfeed. Use
# correlation, never an arbitrary number of green pixels as attribution.
SELF_GLYPH = np.array(
    [
        [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        [0, 0, 0, 0, 0, 1, 2, 2, 2, 0, 0, 0],
        [1, 3, 6, 10, 9, 3, 6, 7, 8, 1, 0, 0],
        [0, 0, 2, 8, 1, 1, 7, 2, 4, 3, 0, 0],
        [0, 4, 7, 9, 7, 5, 10, 8, 4, 5, 0, 0],
        [1, 3, 3, 9, 7, 3, 7, 4, 7, 3, 2, 0],
        [0, 0, 0, 8, 7, 3, 5, 6, 8, 1, 0, 0],
        [0, 5, 9, 9, 6, 2, 3, 10, 6, 0, 0, 0],
        [0, 0, 1, 7, 3, 1, 8, 10, 4, 5, 1, 0],
        [1, 0, 2, 7, 4, 8, 7, 5, 7, 9, 1, 0],
        [0, 0, 6, 6, 2, 2, 3, 2, 2, 2, 1, 0],
        [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    ],
    dtype=np.float32,
)


def local_frame(gold, teal, red, white, y):
    """Full names replace 我 on some clients. Match the shooter's gold
    portrait frame, including both rails, the solid left edge and the
    face-sized opening. Gold assist icons are much smaller."""
    band = slice(y - 8, y + 8)
    if np.count_nonzero(red[band, 356:391]) < 90 or np.count_nonzero(teal[band, 356:391]) >= 140:
        return None
    mid = gold[band, :295]
    if not 65 <= np.count_nonzero(mid) <= 920:
        return None
    columns = mid.sum(axis=0, dtype=np.int32)
    if columns.max() < 10:
        return None
    sums = np.cumsum(columns, dtype=np.int32)
    edges = sums[14:] - sums[:-14]
    x = int(edges.argmax()) + 1
    if x < 12 or x > 268 or edges[x - 1] < 70:
        return None
    if (
        np.count_nonzero(gold[band, x - 12 : x]) > 42
        or np.count_nonzero(gold[band, x + 14 : x + 38]) > 105
        or np.count_nonzero(gold[band, x + 28 : x + 49]) < 5
    ):
        return None
    top = gold[y - 14 : y - 8, x : x + 47].sum(axis=1)
    bottom = gold[y + 7 : y + 13, x : x + 47].sum(axis=1)
    if top.max() < 17 or bottom.max() < 12:
        return None
    if (
        np.count_nonzero(teal[band, x + 45 : x + 124]) < 315
        or np.count_nonzero(white[band, x + 45 : x + 167]) < 90
        or np.count_nonzero(red[band, x + 87 : 421]) < 195
    ):
        return None
    return x


def feed_rows(frame, glare=None):
    strip = frame[60:192, 835:1270]
    hsv = cv2.cvtColor(strip, cv2.COLOR_BGR2HSV)
    h, s, v = cv2.split(hsv)
    teal = (h > 68) & (h < 105) & (s > 48) & (v > 80)
    red = ((h > 168) | (h < 10)) & (s > 75) & (v > 96)
    gold = (h > 14) & (h < 40) & (s > 44) & (v > 174)
    white = (s < 65) & (v > 190)
    gray = cv2.cvtColor(strip, cv2.COLOR_BGR2GRAY).astype(np.float32)
    hits, names = [], []
    for row in range(5):
        y = 16 + row * 26
        if not red[y - 9 : y + 9, -141:].any():
            continue
        border = local_frame(gold, teal, red, white, y)
        if border is not None:
            names.append((row, border))
        # The weapon, local-player glyph and golden frame have fixed relative
        # positions, while the whole row shifts with the opponent's name.
        result = cv2.matchTemplate(gray[y - 8 : y + 9, :321], SELF_GLYPH, cv2.TM_CCOEFF_NORMED)
        score = result.max(axis=0)
        for x0 in np.where(score > 0.61)[0]:
            x = int(x0) + 6
            if x < 56:
                continue
            if (
                np.count_nonzero(gold[y - 10 : y + 10, x - 57 : x - 40]) < 28
                or np.count_nonzero(gold[y - 13 : y - 9, x - 56 : x - 6]) < 9
            ):
                continue
            if np.count_nonzero(teal[y - 9 : y + 9, x + 6 : x + 74]) < 210:
                continue
            if np.count_nonzero(red[y - 9 : y + 9, x + 56 : -15]) < 125:
                continue
            if np.count_nonzero(white[y - 8 : y + 8, x + 12 : x + 74]) < 40:
                continue
            if (
                score[x0] < 0.73
                and np.count_nonzero(gold[y - 8 : y + 8, x - 57 : x - 40]) < 76
                and np.count_nonzero(gold[y - 8 : y + 8, :295]) > 920
            ):
                # A flash can flood both the text and the portrait. A
                # surviving vertical edge is only a request to recheck
                # the two portraits against the previous read.
                if glare is None or gold[y - 8 : y + 8, x - 57 : x - 40].sum(axis=0).max() < 14:
                    continue
                glare.add(row)
            hits.append((row, x, round(float(score[x0]), 3)))
            break
    return hits, names


def emblem(frame):
    # A kill emblem has a thin luminous ring centred around the lower reticle.
    area = frame[519:635, 582:698]
    gray = cv2.cvtColor(area, cv2.COLOR_BGR2GRAY)
    edges = cv2.Canny(gray, 58, 135)
    yy, xx = np.indices(edges.shape)
    radius = np.hypot(xx - 58, yy - 57)
    ring = (edges > 0) & (radius > 44) & (radius < 50)
    angular = np.arctan2(yy[ring] - 57, xx[ring] - 58)
    bins = np.histogram(angular, bins=24, range=(-np.pi, np.pi))[0]
    inside = int(np.count_nonzero((edges > 0) & (radius < 34)))
    return bool(np.count_nonzero(bins >= 3) >= 15 and inside > 150)


# The fragmented ring in the weapon column is distinct from the round emblem
# below the crosshair. Quantized contrast, 18x18, from local player rows.
HEADSHOT = np.array(
    [
        list(line)
        for line in (
            "000000002100000000",
            "000000004411001000",
            "000001204411111000",
            "000125315513531100",
            "000246214512652100",
            "002563104301266210",
            "001221112200023210",
            "022333100001233331",
            "146666300002566651",
            "001121100000111110",
            "000111000100111100",
            "001464214411364100",
            "000256205413552000",
            "000014314413410000",
            "000001115511210000",
            "000000004410000000",
            "000000002210000000",
            "000000000100000000",
        )
    ],
    dtype=np.float32,
)


def headshot(frame, row, x):
    y = 76 + 26 * row
    # Scope the search to the far end of the weapon field. An unadorned
    # rifle or a white name in the red panel cannot supply this feature.
    roi = frame[y - 11 : y + 11, 835 + x + 74 : 835 + x + 120]
    red = roi[:, :, 2].astype(np.float32)
    strength = cv2.matchTemplate(red, HEADSHOT, cv2.TM_CCOEFF_NORMED)
    _, peak, _, (u, v) = cv2.minMaxLoc(strength)
    return peak > 0.69 and bool((roi[v : v + 18, u : u + 18, 1] > 143).mean() > 0.58)


def appended(old, rows):
    # A row may move up as the oldest notification fades. Match from the
    # bottom of the old list to the top of the new one. The horizontal
    # displacement of the local glyph depends on the victim's display name.
    for size in range(min(len(old), len(rows)), 0, -1):
        if all(
            a[0] >= b[0] and abs(a[1] - b[1]) <= 3 for a, b in zip(old[-size:], rows[:size], strict=True)
        ):
            return rows[size:]
    if not old:
        return rows
    return [r for r in rows if r[0] > old[-1][0]]


class RowHistory:
    """Keep short detection gaps separate for glyphs and portrait frames."""

    def __init__(self):
        self.previous = []
        self.blank_since = None

    def update(self, rows, ts):
        if rows:
            self.blank_since = None
            fresh = appended(self.previous, rows)
            self.previous = rows
            return fresh
        if self.blank_since is None:
            self.blank_since = ts
        if ts - self.blank_since >= 700:
            self.previous = []
        return []


class KillEvidence:
    def __init__(self):
        self.glyphs = RowHistory()
        self.borders = RowHistory()
        self.frames = {}
        self.prior = {}
        self.glare = set()
        self.credited = {}
        self.waiting = []
        self.blank_since = None
        self.emblem_time = -10000
        self.last_event = -10000
        self.last_audio = -10000
        self.observed = False
        self.recent = {}

    def verify(self, event, feed, agent, ts, previous=(), *, shooting=False):
        # A second elimination can arrive within one analysis interval.
        # Require distinct victims and both agent portraits for rapid rows.
        verified = []
        rapid = ts - self.last_event < 520 or sum(not d.get("framed") for d in event["killDetails"]) > 1
        for detail in event["killDetails"]:
            hit = next((h for h in feed if h["row"] == detail["row"]), None) or {}
            killer, victim = hit.get("killer"), hit.get("victim")
            if hit.get("ally") is False or killer and agent and killer != agent:
                continue
            framed = detail.pop("framed", False)
            if framed and not hit.get("ally"):
                continue
            if (rapid or framed) and (not agent or killer != agent):
                continue
            # A stream overlay can hide just the right-hand portrait.
            # Keep the POV, never guess the victim. Require a fresh emblem,
            # the local shooter's portrait, gunfire and only one new row.
            if not victim and (
                rapid
                or (
                    framed
                    and not (shooting and self.emblem_time == ts and len(event["killDetails"]) == 1)
                )
            ):
                continue
            # When the victim is obscured a flickering glyph has no name
            # to deduplicate against. A continuously visible gold frame
            # still belongs to the same row, even as it scrolls up.
            row_id = detail["row"]
            if row_id in self.glare and not (
                agent
                and victim
                and hit.get("ally")
                and self.emblem_time == ts
                and any(
                    r.get("ally")
                    and r.get("killer") == agent
                    and r.get("victim") == victim
                    and r["row"] == row_id
                    for r in previous
                )
            ):
                continue
            if row_id in self.frames and row_id in self.credited:
                if not victim or not self.credited[row_id][2]:
                    continue
            if victim:
                # A flash can hide the killer on an existing teammate's
                # row. A newly visible mark does not transfer that kill.
                if not killer and agent:
                    # An emerging portrait can briefly look like another
                    # agent. Only override that first read if the same
                    # local border persisted into the shot and emblem.
                    local = (
                        shooting
                        and self.emblem_time == ts
                        and row_id in self.frames
                        and abs(self.frames[row_id] - self.prior.get(row_id, -100)) <= 3
                    )
                    if not local and any(
                        r.get("ally")
                        and r.get("victim") == victim
                        and r.get("killer")
                        and r["killer"] != agent
                        and r["row"] >= row_id
                        for r in previous
                    ):
                        continue
                last, row = self.recent.get(victim, (-10000, -1))
                # A full name can briefly resemble 我 on a later frame.
                # Do not credit it again when the same row scrolls upwards.
                if ts - last < (5400 if detail["row"] <= row else 4600):
                    continue
                self.recent[victim] = (ts, detail["row"])
            if row_id in self.frames and event.get("killBanner"):
                self.credited[row_id] = self.frames[row_id], ts, victim
            verified.append(
                dict(detail, killer=killer or agent, victim=victim, weapon=hit.get("weapon"))
            )
        if not verified:
            return {"killEmblemPulse": True} if self.emblem_time == ts else {}
        self.last_event = ts
        return {
            **event,
            "killDetails": verified,
            "killRow": verified[-1]["row"],
            "selfConfidence": min(d["confidence"] for d in verified),
        }

    def update(self, frame, ts, active, audio_peak=False):
        self.glare.clear()
        rows, names = feed_rows(frame, self.glare) if active else ([], [])
        if audio_peak:
            self.last_audio = ts
        if (rows or names) and emblem(frame):
            self.emblem_time = ts
        if not active:
            self.waiting = []
        fresh = self.glyphs.update(rows, ts)
        full = self.borders.update(names, ts)
        self.prior, self.frames = self.frames, dict(names)
        if not active or not self.borders.previous:
            self.credited.clear()
        elif names and self.credited:
            self.credited = {
                row: (x, at, target)
                for row, x in names
                for old, (px, at, target) in self.credited.items()
                if row <= old and abs(px - x) <= 3 and 0 < ts - at < 4400
            }
        if not rows and not names:
            if self.blank_since is None:
                self.blank_since = ts
            if ts - self.blank_since >= 700:
                self.observed = True
            return {}
        self.blank_since = None
        if not self.observed:
            self.observed = True
            return {}
        details = [
            dict(row=row, confidence=confidence, headshot=headshot(frame, row, x))
            for row, x, confidence in fresh
        ]
        # A nameplate can appear a frame before the emblem. Keep only its
        # position, briefly, without consuming the glyph or the victim.
        waiting = self.waiting
        self.waiting = []
        for row, x in names:
            if any(r == row for r, _, _ in rows):
                continue
            at = (
                ts
                if (row, x) in full
                else next(
                    (t for t, r, px in waiting if 0 < ts - t <= 700 and row <= r and abs(px - x) <= 3),
                    None,
                )
            )
            if at is None:
                continue
            if ts - self.emblem_time > 680:
                self.waiting.append((at, row, x))
            else:
                details.append(dict(row=row, confidence=0.66, headshot=False, framed=True))
        if not details:
            return {"killEmblemPulse": bool(ts - self.emblem_time < 300)}
        details.sort(key=lambda d: d["row"])
        has_badge = ts - self.emblem_time <= 680
        sound_peak = ts - self.last_audio <= 800
        return dict(
            selfKillByFeed=True,
            killDetails=details,
            killEmblemPulse=has_badge,
            soundPeak=sound_peak,
            killBanner=has_badge,
        )


def read_feed(frame, agents, allies, enemies, *, returns=None, ts=0):
    """Determine the two agents and the team colours on visible feed rows."""
    if returns is None:
        returns = PhoenixReturns()
    returns.start()
    rows = []
    crop = frame[60:192, 825:1275]
    hue, sat, val = cv2.split(cv2.cvtColor(crop, cv2.COLOR_BGR2HSV))
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    green = (hue > 68) & (hue < 105) & (sat > 46) & (val > 92)
    red = ((hue > 168) | (hue < 10)) & (sat > 70) & (val > 100)
    white = (sat < 55) & (val > 196)
    for i in range(5):
        y = 16 + 26 * i
        strip = slice(y - 9, y + 9)
        if white[strip, 75:390].sum() < 55:
            continue
        vgreen = int(green[strip, 372:401].sum())
        vred = int(red[strip, 372:401].sum())
        if max(vgreen, vred) < 105 or abs(vgreen - vred) < 75:
            continue
        ally = vred > vgreen
        foreground = green if ally else red
        if np.count_nonzero(foreground[strip, 65:370].sum(axis=0) > 7) < 23:
            continue
        face = slice(y - 14, y + 7)
        victim, _ = agents.read_face(gray[face, 402:433], enemies if ally else allies, True)
        killer, x = agents.read_face(gray[face, 25:293], allies if ally else enemies, False)
        if killer and foreground[strip, 25 + x + 22 : 25 + x + 85].mean() < 0.22:
            killer = None
        if not killer and not victim:
            continue
        if victim == "不死鸟" and returns.suppress(frame, i, ally, killer, x, ts):
            continue
        weapon = weapon_name(crop[y - 11 : y + 11, 40:380], ally)
        rows.append({"row": i, "ally": ally, "victim": victim, "killer": killer, "weapon": weapon})
    return rows
