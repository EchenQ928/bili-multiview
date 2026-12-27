"""Per-camera ability evidence. A relay can stay open across several maps."""

from collections import Counter, deque


class MapOpening:
    """Only fresh clock and score samples can invalidate the previous lineup."""

    def __init__(self):
        self.late = False
        self._returning = False
        self._seen = None
        self._score = None
        self._since = self._last = 0
        self._count = 0

    def observe(self, now, scores, clock, phase):
        if phase not in ("buy_phase", "live") or (scores is None and clock is None):
            return False
        if self._seen is not None and now - self._seen > 120_000:
            # The stream can show a waiting screen through the entire
            # pistol round. Reacquire only after a stable HUD returns.
            self._returning = True
        self._seen = now
        if scores is None or clock is None:
            return False
        current = tuple(scores)
        if current == (0, 0):
            opening = (phase == "buy_phase" and 8 <= clock <= 45) or (
                phase == "live" and 85 <= clock <= 101
            )
            if not opening:
                self._score = None
                return False
        if current != self._score or now < self._last or now - self._last > 1600:
            self._score = current
            self._since = now
            self._count = 1
        elif now - self._last < 150:
            return False
        else:
            self._count += 1
        self._last = now
        if sum(current) >= 12 and self._count >= 2:
            self.late = True
        new_map = self.late and current == (0, 0)
        if (self._returning or new_map) and self._count >= 3 and now - self._since >= 450:
            self._returning = False
            self.late = sum(current) >= 12
            return "opening" if new_map else "recheck"
        return False


class AgentIdentity:
    """Use a short history so a missed map opening cannot lock in an old POV."""

    def __init__(self):
        self._recent = deque(maxlen=5)
        self.clear()

    def clear(self):
        self._recent.clear()
        self._next = 0
        self._until = 0
        self._probe = None
        self.name = None
        self.confidence = 0.0
        self.candidates = {}

    def recheck(self, now):
        if self.name:
            self._next = now
            self._until = now + 5000
            self._probe = None

    def checking(self, now):
        return now < self._until

    def due(self, now):
        if now < self._next:
            return False
        self._next = now + (500 if self.checking(now) else 3500)
        return True

    def accept(self, now, name, score, runner_up, scores):
        if self.checking(now):
            # A break alone is not a map change. A returning camera must
            # show the same strong, different ability bar twice before it
            # can replace a stable identity. Keep the old vote on a flash.
            if score < 0.47 or score - max(runner_up, 0.0) < 0.08:
                self._probe = None
                return
            if name != self.name:
                if not self._probe or self._probe[0] != name or not 400 <= now - self._probe[1] <= 1800:
                    self._probe = (name, now)
                    return
                self.clear()
            self._until = 0
            self._probe = None
        weight = 2 if score - max(runner_up, 0.0) >= 0.10 else 1
        self._recent.append((name, weight, round(float(score), 2)))
        votes = Counter()
        for agent, points, _ in self._recent:
            votes[agent] += points
        top, count = votes.most_common(1)[0]
        # Break ties in favour of the incumbent. Never credit one agent
        # with another agent's ability match, even while rechecking.
        if votes[self.name] != count:
            self.name = top
        self.confidence = next(s for a, _, s in reversed(self._recent) if a == self.name)
        self.candidates = dict(sorted(scores.items(), key=lambda x: -x[1])[:3])
        if name == self.name and count >= 3 and self.confidence >= 0.42:
            self._next = now + 20000
        else:
            self._next = now + 3500
