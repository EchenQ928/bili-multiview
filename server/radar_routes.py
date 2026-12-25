"""Distance to local engagements on the 64×64 minimap occupancy grid."""

from functools import lru_cache

import numpy as np


def line_of_sight(walk_grid: np.ndarray, p1, p2) -> bool:
    h, w = walk_grid.shape
    x0, y0 = int(round(p1[0])), int(round(p1[1]))
    x1, y1 = int(round(p2[0])), int(round(p2[1]))
    steps = max(abs(x1 - x0), abs(y1 - y0))
    if steps <= 2:
        return True
    max_wall_run = 0
    cur_wall_run = 0
    wall_hits = 0
    sampled = 0
    for i in range(2, steps - 1):
        t = i / steps
        x = int(round(x0 + (x1 - x0) * t))
        y = int(round(y0 + (y1 - y0) * t))
        if 0 <= x < w and 0 <= y < h:
            sampled += 1
            if not walk_grid[y, x]:
                wall_hits += 1
                cur_wall_run += 1
                if cur_wall_run > max_wall_run:
                    max_wall_run = cur_wall_run
            else:
                cur_wall_run = 0
    if sampled == 0:
        return True
    return max_wall_run <= 1 and (wall_hits / sampled) < 0.18


@lru_cache(maxsize=8)
def _columns(height, width):
    first = ((1 << (height * width)) - 1) // ((1 << width) - 1)
    return first, first << (width - 1)


def approach_distances(grid, allies, enemies, own=None, max_steps=42):
    """Return team and individual travel times in 8-connected grid steps.

    A dot can hide one cell of walkable floor. The first step may start
    inside the dot, but intermediate cells must be walkable. Reverse the
    search from all enemy dots once so both queries use the same field.
    """
    if not enemies or not allies:
        return None, None
    height, width = grid.shape
    free = int.from_bytes(np.packbits(grid, bitorder="little"), "little")
    left, right = _columns(height, width)

    def cell(point):
        x = min(width - 1, max(0, round(point[0])))
        y = min(height - 1, max(0, round(point[1])))
        return 1 << int(y * width + x)

    def expand(mask):
        # Mask before shifting to avoid joining the ends of adjacent rows.
        row = mask | ((mask & ~left) >> 1) | ((mask & ~right) << 1)
        return row | (row >> width) | (row << width)

    def centers(points):
        bits = 0
        for point in points:
            bits |= cell(point)
        return bits

    targets = expand(centers(enemies))
    ours = centers(allies)
    team = ours | (expand(ours) & free)
    player = 0 if own is None else cell(own)
    player |= expand(player) & free
    team_dist = own_dist = None
    for step in range(max_steps + 1):
        if team_dist is None and targets & team:
            team_dist = step
        if own_dist is None and targets & player:
            own_dist = step
        if team_dist is not None and (not player or own_dist is not None):
            break
        reachable = expand(targets & free)
        if reachable == targets:
            break
        targets = reachable
    return team_dist, own_dist
