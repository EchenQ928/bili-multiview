"""Suppress an in-stream VOD player, even when its content looks like a match."""

import base64

import cv2
import numpy as np


def picture_key(screen):
    """A compact, transient center-view descriptor. Ignore the outer HUD."""
    patch = screen[177:561, 348:1062]
    grid = cv2.cvtColor(
        cv2.resize(patch, (17, 13), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY
    ).astype("int16")
    origin = grid[:-1, :-1]
    gradients = np.stack((grid[:-1, 1:] - origin, grid[1:, :-1] - origin))
    mask = np.abs(gradients) >= 7
    if mask.sum() < 64 or np.count_nonzero(mask.sum(axis=(0, 2)) >= 4) < 7:
        return None
    packed = np.packbits(np.stack((mask, gradients > 0)))
    return base64.b64encode(packed).decode("ascii")


def controls(screen):
    # Inspect the unwarped picture. Some streams reserve bottom rows for an
    # announcement, moving the whole seek bar and both control groups up.
    gray = cv2.cvtColor(screen[578:710], cv2.COLOR_BGR2GRAY)
    strip = gray[:, 25:-25:4].astype("int16")
    contrast = strip[4:-4] - np.maximum(strip[:-8], strip[8:])
    coverage = (contrast[:88] > 11).mean(axis=1)
    index = int(coverage.argmax())
    if coverage[index] < 0.71:
        return False
    y = index + 4
    # Timestamp and playback controls at the two ends, below a thin rail.
    # The long horizontal border of the buy menu has neither.
    for side in (gray[y + 8 : y + 48, 10:81], gray[y + 8 : y + 48, -82:-12]):
        detail = cv2.subtract(side, cv2.GaussianBlur(side, (7, 7), 1.6))
        if np.count_nonzero(detail > 37) < 47:
            return False
    b, g, r = cv2.split(screen[y + 576 : y + 581, 17:270])
    cyan = (b > 148) & (g > 117) & (r < 145) & (b.astype("int16") - r > 65)
    return bool(cyan.sum(axis=1).max() >= 8)


def excluded(room, coach, now):
    # Do not give the spectator clip's agent, team, timer or kill history to
    # the actual player. Exclude this frame from switching.
    return dict(
        roomId=room,
        isCoach=coach,
        isOb=False,
        ts=now,
        embeddedReplay=True,
        scoreboard=None,
        hudVisible=False,
        gamePhase="unknown",
        shop=False,
        clockText=None,
        clockSec=None,
        spikePlanted=False,
        objective=None,
        notice=None,
        zone=None,
        detectedAgent=None,
        detectedAgentConf=0,
        allyAgents=[],
        enemyAgents=[],
        aliveAllies=None,
        aliveEnemies=None,
        alive=False,
        spectating=False,
        health=None,
        ammo=None,
        shooting=False,
        combatScore=0,
        takingDamage=False,
        enemyInSight=False,
        feed=[],
        feedFresh=False,
        killBanner=False,
        selfKillByFeed=False,
        killDetails=[],
        minimapContact=False,
        minimap=dict(
            valid=False,
            selfPt=None,
            selfImminent=False,
            allyDots=[],
            enemyDots=[],
            allyPts=[],
            enemyPts=[],
            enemyCount=0,
        ),
    )
