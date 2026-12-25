"""Independent reference search for the fast minimap distance calculation."""

import sys
import unittest
from collections import deque
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))
from radar_routes import approach_distances, line_of_sight


def simple_search(grid, starts, ends, limit):
    height, width = grid.shape

    def cells(pos):
        x, y = pos
        for y1 in range(max(0, y - 1), min(height, y + 2)):
            for x1 in range(max(0, x - 1), min(width, x + 2)):
                yield (x1, y1)

    goals = {neighbor for end in ends for neighbor in cells(end)}
    initial = set(starts)
    for start in starts:
        initial.update((x, y) for x, y in cells(start) if grid[y, x])
    seen = initial.copy()
    pending = deque((x, 0) for x in initial)
    while pending:
        point, d = pending.popleft()
        if point in goals:
            return d
        if d >= limit:
            continue
        for x, y in cells(point):
            if grid[y, x] and (x, y) not in seen:
                seen.add((x, y))
                pending.append(((x, y), d + 1))
    return None


class RouteTests(unittest.TestCase):
    def test_wall(self):
        grid = np.ones((64, 64), dtype=bool)
        a, b = (10, 15), (30, 15)
        self.assertTrue(line_of_sight(grid, a, b))
        grid[:, 18:24] = False
        self.assertFalse(line_of_sight(grid, a, b))
        self.assertEqual(approach_distances(grid, [a], [b], a), (None, None))
        grid[26:29, :] = True
        self.assertIsNotNone(approach_distances(grid, [a], [b], a)[1])

    def test_row_boundary_does_not_wrap(self):
        grid = np.zeros((8, 12), dtype=bool)
        grid[1, -1] = True
        grid[2, 0] = True
        self.assertEqual(approach_distances(grid, [(11, 1)], [(0, 2)]), (None, None))

    def test_distance_budget_and_missing_player(self):
        grid = np.ones((64, 64), dtype=bool)
        self.assertEqual(approach_distances(grid, [(0, 2)], [(44, 2)]), (42, None))
        self.assertEqual(approach_distances(grid, [(0, 2)], [(45, 2)]), (None, None))
        self.assertEqual(approach_distances(grid, [(0, 2), (60, 2)], [(59, 2)], (0, 2)), (0, None))
        self.assertEqual(approach_distances(grid, [], [(1, 2)]), (None, None))

    def test_matches_simple_bfs_including_obscured_and_edge_cells(self):
        rng = np.random.default_rng(318)
        for case in range(170):
            w, h = int(rng.integers(3, 54)), int(rng.integers(4, 38))
            grid = rng.random((h, w)) < case % 11 / 10
            allies = rng.integers([w, h], size=(case % 5 + 1, 2)).tolist()
            enemies = rng.integers([w, h], size=(case % 3 + 1, 2)).tolist()
            allies = [tuple(p) for p in allies]
            enemies = [tuple(p) for p in enemies]
            limit = case % 35
            expected = (
                simple_search(grid, allies, enemies, limit),
                simple_search(grid, [allies[0]], enemies, limit),
            )
            self.assertEqual(approach_distances(grid, allies, enemies, allies[0], limit), expected, case)
