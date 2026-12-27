from collections import deque

import cv2
import numpy as np

from contact import Crosshair
from embedded_replay import controls, excluded
from hud_agents import ABILITY_SLOTS, ReferenceCatalog
from hud_events import KillEvidence, read_feed
from hud_identity import AgentIdentity, MapOpening
from hud_layout import Layout
from hud_match import Headcount, vitals
from hud_returns import PhoenixReturns
from hud_signals import Notices
from hud_zones import Location
from radar_allies import Teammates
from radar_motion import Motion
from radar_routes import approach_distances, line_of_sight
from radar_self import SelfMarker
from radar_spike import SpikeMarker

cv2.setNumThreads(1)
REFERENCES = ReferenceCatalog()


class ValorantHudAnalyzer:
    """Read one 1280×720 BGR stream and retain short-term HUD evidence."""

    def __init__(self, room_id, is_ob=False, is_coach=False):
        self.room_id = room_id
        self.is_ob = bool(is_ob)
        self.is_coach = bool(is_coach)
        self.replay_until = None

        # Phase & alive state
        self.last_phase = "unknown"
        self.dead_this_round = False
        self.observed_agent = None
        self.spectating = False
        self.observed_at = None
        self.recovery_frames = 0
        self.absent_frames = 0
        self.no_hp_streak = 0
        self.last_clock_sec = None
        self.last_clock_ts = 0
        self.last_hud_ts = 0
        self.evidence = KillEvidence()
        self.returns = PhoenixReturns()
        self.notices = Notices()
        self.layout = Layout()
        self.location = Location()
        self.crosshair = Crosshair()
        self.marker = SelfMarker()
        self.spike_marker = SpikeMarker()
        self.teammates = Teammates()
        self.motion = Motion()
        self.lost_hp = None
        self.spent = None
        self.preceding_phase = None
        self.map_area = None
        self.scores = None
        self.last_score_ts = 0
        self.audio_peak = False
        self.identity = AgentIdentity()
        self.opening = MapOpening()
        self.shop = False
        self.references = REFERENCES.current
        self.headcount = Headcount(self.references.portraits)
        self.hp_history = deque(maxlen=3)
        self.last_hp = None
        self.last_damaged = 0
        self.ammo_at = 0
        self.last_ammo = None
        self.last_shot = 0
        self.hud_ok = False
        self.last_bar_seen = 0
        self.feed = []
        self.last_feed = 0
        self.last_live_feed = None
        self.carrier_reading = None
        self.carrier_at = 0

        # Agent identity is shared across rounds and reset on roster changes.
        self.ally_agents = []
        self.enemy_agents = []

        # Audio RMS
        self.audio_rms_smooth = 0.01

    def analyze_clock_and_phase(self, bgr_1280, now_ms, clock_sec, scores):
        messages = self.notices.read(bgr_1280, now_ms, clock_sec)
        raw_score = scores
        spike_planted = messages["spikePlanted"]
        banner = messages["notice"]
        clock_text = None
        if spike_planted:
            clock_sec = None
        if clock_sec is not None:
            clock_text = f"{clock_sec // 60}:{clock_sec % 60:02d}"
            self.last_clock_sec = clock_sec
            self.last_clock_ts = now_ms
        if scores is not None:
            self.scores = scores
            self.last_score_ts = now_ms
        elif now_ms - self.last_score_ts < 1500:
            scores = self.scores

        self.shop = banner == "shop"
        if clock_sec is not None or spike_planted or banner:
            self.last_hud_ts = now_ms
        if banner in ("clutch", "won"):
            phase = "post_round"
        elif banner in ("buy", "shop"):
            phase = "buy_phase"
        elif spike_planted or banner in ("plantSelf", "plantAlly", "defuse", "carrierDown"):
            phase = "live"
        elif clock_sec is not None:
            # The last 45 seconds of a live round overlap the buy timer.
            # Retain a buy phase only with actual earlier buy evidence.
            if clock_sec > 46:
                phase = "live"
            elif self.last_phase == "buy_phase":
                phase = "buy_phase"
            elif self.last_phase == "post_round" and clock_sec <= 8:
                phase = "post_round"
            else:
                phase = "live"
        else:
            phase = self.last_phase if now_ms - self.last_hud_ts < 3200 else "unknown"

        if phase == "buy_phase" or (
            phase == "live"
            and self.last_phase == "post_round"
            and clock_sec is not None
            and clock_sec >= 93
        ):
            self.dead_this_round = False
            self.no_hp_streak = 0

        change = self.opening.observe(now_ms, raw_score, clock_sec, phase)
        if change == "recheck":
            self.identity.recheck(now_ms)
        elif change == "opening":
            # Relearn who plays which agent even if the same five agents
            # were picked again. Retain this source's geometry and timing.
            self.identity.clear()
            self.headcount = Headcount(self.headcount.library)
            self.ally_agents = []
            self.enemy_agents = []
        self.last_phase = phase
        return {
            "scoreboard": scores,
            "hudWidth": self.layout.width,
            "hudHeight": self.layout.height,
            "shop": self.shop,
            "clockSec": clock_sec,
            "clockText": clock_text,
            **messages,
            "gamePhase": phase,
        }

    def refresh_top_bar_roster(self, frame, now_ms):
        self.headcount.observe(frame, now_ms, self.last_phase)
        own, other = self.headcount.known
        if len(own) == 5 and self.ally_agents and len(set(own) - set(self.ally_agents)) >= 2:
            self.identity.clear()
        self.ally_agents = list(own)
        self.enemy_agents = list(other)

    # --- 3. Auto Streamer's Own Agent Identification via Bottom-Center Ability Silhouettes ---
    def refresh_self_agent(self, bgr_1280: np.ndarray, now_ms: int, alive: bool):
        if not self.references.agents or self.is_coach or self.is_ob or not alive:
            return
        safe_phase = self.last_phase == "buy_phase" or (
            self.last_phase == "live"
            and self.last_clock_sec is not None
            and self.last_clock_sec >= 85
            and now_ms - self.last_clock_ts < 1500
        )
        if (
            self.shop
            or not self.hud_ok
            or self.last_phase == "unknown"
            or (not safe_phase and self.identity.name and not self.identity.checking(now_ms))
        ):
            return
        # Only initialize in mid-round if a live, local ability bar is visible.
        if not safe_phase and (self.no_hp_streak or self.dead_this_round or not self.last_hp):
            return
        if not self.identity.due(now_ms):
            return

        candidates = (
            self.ally_agents
            if len(self.ally_agents) >= 3 and not self.identity.checking(now_ms)
            else list(self.references.agents.keys())
        )
        bar = bgr_1280[642:698, 490:795]
        gray = cv2.cvtColor(bar, cv2.COLOR_BGR2GRAY).astype(np.float32) / 255.0
        hp = gray - cv2.GaussianBlur(gray, (15, 15), 0)

        scores = {}

        def score_candidates(cand_names):
            b_name, b_sc, s_sc = None, -1.0, -1.0
            for name in cand_names:
                rec = self.references.agents.get(name)
                if not rec:
                    continue
                tot, cnt = 0.0, 0
                for slot, x0, x1 in ABILITY_SLOTS:
                    if slot not in rec["ab24"]:
                        continue
                    win = hp[:, (x0 - 490) : (x1 - 490)]
                    r24 = float(cv2.matchTemplate(win, rec["ab24"][slot], cv2.TM_CCOEFF_NORMED).max())
                    r30 = float(cv2.matchTemplate(win, rec["ab30"][slot], cv2.TM_CCOEFF_NORMED).max())
                    tot += max(r24, r30)
                    cnt += 1
                if cnt >= 3:
                    avg = tot / cnt
                    scores[name] = round(avg, 3)
                    if avg > b_sc:
                        s_sc = b_sc
                        b_sc = avg
                        b_name = name
                    elif avg > s_sc:
                        s_sc = avg
            return b_name, b_sc, s_sc

        best_name, best_score, second_score = score_candidates(candidates)
        if len(candidates) < len(self.references.agents) and best_score < 0.42:
            fb_name, fb_sc, fb_sec = score_candidates(list(self.references.agents.keys()))
            if fb_sc > best_score + 0.06:
                best_name, best_score, second_score = fb_name, fb_sc, fb_sec

        if (
            best_name
            and best_score >= (0.35 if safe_phase else 0.42)
            and (best_score >= 0.47 or best_score - max(0, second_score) >= 0.048)
        ):
            self.identity.accept(now_ms, best_name, best_score, second_score, scores)

    # --- 4. Alive / Damage Detection ---
    def analyze_alive(self, bgr_1280: np.ndarray, game_phase: str, now, hp, allies):
        if self.is_ob or self.is_coach:
            return True
        watching, agent = self.references.portraits.observing(bgr_1280)
        if watching:
            self.observed_at = now
            self.observed_agent = agent
        self.spectating = bool(watching or self.observed_at is not None and now - self.observed_at < 760)
        if self.spectating:
            self.dead_this_round = True
            self.recovery_frames = 0
            return False
        self.observed_agent = None
        if game_phase == "unknown":
            return not self.dead_this_round
        if game_phase == "buy_phase":
            self.dead_this_round = False
            self.no_hp_streak = 0
            self.absent_frames = 0
            return True

        dr = bgr_1280[295:328, 1005:1270]
        dr_hsv = cv2.cvtColor(dr, cv2.COLOR_BGR2HSV)
        dr_red = float(
            np.mean(
                ((dr_hsv[:, :, 0] <= 10) | (dr_hsv[:, :, 0] >= 168))
                & (dr_hsv[:, :, 1] >= 115)
                & (dr_hsv[:, :, 2] >= 120)
            )
        )
        dr_dark_below = float(np.mean(bgr_1280[340:470, 1020:1255].mean(axis=2) < 95))
        if not hp and self.hud_ok and dr_red > 0.22 and dr_dark_below > 0.65:
            self.dead_this_round = True

        hp_hsv = cv2.cvtColor(bgr_1280[642:694, 350:450], cv2.COLOR_BGR2HSV)
        hp_white = float(np.mean((hp_hsv[:, :, 1] < 45) & (hp_hsv[:, :, 2] > 200)))
        hp_red = float(
            np.mean(
                ((hp_hsv[:, :, 0] <= 10) | (hp_hsv[:, :, 0] >= 168))
                & (hp_hsv[:, :, 1] >= 130)
                & (hp_hsv[:, :, 2] >= 120)
            )
        )

        if hp or hp_white > 0.025 or hp_red > 0.04:
            self.no_hp_streak = 0
        elif self.hud_ok:
            self.no_hp_streak += 1
        # Revives, flashes and missing top-bar portraits are distinct. A
        # single disappearing HUD region cannot kill a player for a round.
        identified = self.identity.name and self.identity.confidence >= 0.42
        missing = identified and allies and self.identity.name not in allies
        self.absent_frames = self.absent_frames + 1 if missing else 0
        if self.no_hp_streak >= 4 and self.absent_frames >= 2 and game_phase == "live":
            self.dead_this_round = True
        back = self.dead_this_round and identified and hp and allies and self.identity.name in allies
        self.recovery_frames = self.recovery_frames + 1 if back else 0
        if self.recovery_frames >= 4:
            self.dead_this_round = False
            self.recovery_frames = 0
            self.hp_history.clear()
            self.last_hp = None

        return not self.dead_this_round

    def analyze_minimap_with_agents(self, area, alive, now, carrier=None, info=None):
        spike = None
        notice = info and info.get("notice")
        planted = info and info.get("spikePlanted")
        active = alive and self.hud_ok and not self.shop and not self.is_ob
        if active and not planted:
            if self.identity.name and (
                carrier == self.identity.name
                or (not carrier and notice in ("plantSelf", "plantPrompt", "carrying"))
            ):
                spike = self.spike_marker.read(area, self.identity.name, now)
            elif not carrier and notice == "carrierDown":
                spike = self.spike_marker.read(area, "dropped", now)
        mm, floor = self.references.radar.scan(
            area,
            self.ally_agents,
            self.enemy_agents,
            self.identity.name,
            alive and not self.is_ob,
            self.last_phase == "live" and not self.shop,
            self.marker,
            now,
            self.headcount.current[0],
            self.teammates,
            self.motion if active else None,
            spike=spike,
        )
        if active and planted and mm["valid"]:
            spike = self.spike_marker.read(area, "planted", now, mm.get("layout"))
        if mm["valid"] and spike:
            mm["spikeMarker"] = spike
        if self.shop:
            mm.update(valid=False, allyPts=[], enemyPts=[], selfPt=None, allyDots=[], enemyDots=[])
        people = mm["allyPts"]
        self_point = mm["selfPt"]
        others = mm["enemyPts"]
        direct_los = self_los = wall_blocked = self_blocked = False
        own_range = None
        path_dist = self_dist = None
        alignment = 0.0
        if mm["valid"] and others and (people or self_point):
            grid = cv2.resize(floor, (64, 64), interpolation=cv2.INTER_NEAREST) > 0

            def cell(p):
                return p[0] * 64, p[1] * 64

            foes = [cell(p) for p in others]
            allies = [cell(p) for p in people]
            if self_point:
                allies.append(cell(self_point))
            own = cell(self_point) if self_point else None
            close = False
            for ally in allies:
                for foe in foes:
                    square = (ally[0] - foe[0]) ** 2 + (ally[1] - foe[1]) ** 2
                    if square < 16**2:
                        close = True
                    if square <= 23**2 and line_of_sight(grid, ally, foe):
                        direct_los = True
                        if ally == own:
                            self_los = True
            path_dist, self_dist = approach_distances(grid, allies, foes, own)
            if self_point:
                nearest = min(others, key=lambda p: np.hypot(p[0] - self_point[0], p[1] - self_point[1]))
                # The nearest pair on the team can be on the other side
                # of the site. Never use that player's clear lane as
                # evidence that our POV can see through a wall.
                own_range = round(
                    float(np.hypot(nearest[0] - self_point[0], nearest[1] - self_point[1])) * 64, 2
                )
                self_blocked = not self_los and own_range < 16 and (self_dist is None or self_dist > 24)
                if mm["coneVec"]:
                    difference = np.subtract(nearest, self_point)
                    alignment = float(
                        np.dot(difference, mm["coneVec"]) / max(0.001, np.linalg.norm(difference))
                    )
            wall_blocked = bool(not direct_los and close and (path_dist is None or path_dist > 24))
        corner = not direct_los and path_dist is not None and path_dist <= 14
        imminent = bool(self_point and (self_los or self_dist is not None and self_dist <= 12))
        mm.update(
            enemyCount=len(others),
            allyCount=len(people),
            directLos=direct_los,
            selfLos=self_los,
            wallBlocked=wall_blocked,
            selfWallBlocked=bool(self_blocked),
            selfRange=own_range,
            pathDist=path_dist,
            selfPathDist=self_dist,
            coneAlign=round(alignment, 2),
            cornerClash=corner,
            imminentClash=direct_los or corner,
            approachingContact=path_dist is not None and path_dist <= 21,
            selfImminent=imminent,
        )
        return mm, floor

    def update_audio_rms(self, rms: float):
        self.audio_peak |= bool(rms > max(0.035, self.audio_rms_smooth * 2.6))
        self.audio_rms_smooth = self.audio_rms_smooth * 0.72 + rms * 0.28

    def analyze_frame(self, bgr_1280: np.ndarray, now_ms: int):
        # A late icon download takes effect on a frame boundary without resetting the stream.
        self.references = REFERENCES.current
        self.headcount.library = self.references.portraits
        if controls(bgr_1280):
            self.replay_until = now_ms + 3600
        if self.replay_until is not None:
            if now_ms < self.replay_until:
                return excluded(self.room_id, self.is_coach, now_ms), None
            # The game may have changed while the broadcaster was scrubbing.
            self.__init__(self.room_id, self.is_ob, self.is_coach)
        # 1. Exact Round Clock OCR + Match Phase
        bgr_1280, self.map_area, clock, scoreboard = self.layout.fit(
            bgr_1280, now_ms, self.headcount.library
        )
        clk = self.analyze_clock_and_phase(bgr_1280, now_ms, clock, scoreboard)
        game_phase = clk["gamePhase"]

        # Never treat a coach spectating another player as an extra POV.
        if self.is_coach:
            return {
                "roomId": self.room_id,
                "isOb": False,
                "isCoach": True,
                **clk,
                "ts": now_ms,
                "clockSec": clk["clockSec"],
                "clockText": clk["clockText"],
                "gamePhase": game_phase,
                "spikePlanted": clk["spikePlanted"],
                "alive": True,
                "detectedAgent": None,
                "allyAgents": [],
                "enemyAgents": [],
                "takingDamage": False,
                "enemyInSight": False,
                "minimapContact": False,
                "minimap": None,
                "combatScore": 0,
                "audioEnergy": int(min(100, round(self.audio_rms_smooth * 500))),
            }, None

        # Check the top bar independently of the clock. A flash can hide both.
        self.refresh_top_bar_roster(bgr_1280, now_ms)
        ours, theirs = self.headcount.current
        if ours or theirs:
            self.last_bar_seen = now_ms
        self.hud_ok = bool(
            (ours or theirs) and (clk["clockText"] or clk["spikePlanted"] or clk["scoreboard"])
        )
        if not self.hud_ok and now_ms - self.last_bar_seen > 3800 and not self.shop:
            clk["gamePhase"] = game_phase = "unknown"

        hp, skills, ammo = vitals(bgr_1280) if self.hud_ok and not self.shop else (None, None, None)
        alive = self.analyze_alive(bgr_1280, game_phase, now_ms, hp, ours)
        if not alive:
            hp = skills = ammo = None
        if game_phase == "buy_phase" and self.preceding_phase != game_phase:
            self.last_damaged = 0
            self.hp_history.clear()
            self.last_hp = None
        self.preceding_phase = game_phase
        if hp and alive:
            self.hp_history.append(hp)
            if self.hp_history.count(hp) >= 2:
                if self.last_hp and hp < self.last_hp:
                    self.last_damaged = now_ms
                    self.lost_hp = self.last_hp - hp
                self.last_hp = hp
        if not hp and self.no_hp_streak > 3:
            self.last_hp = None
        taking_damage = bool(alive and self.last_damaged and now_ms - self.last_damaged < 900)

        if game_phase != "live" or not alive or self.shop:
            self.last_ammo = None
            self.last_shot = 0
        elif ammo is not None:
            elapsed = now_ms - self.ammo_at
            if self.last_ammo is not None and 0 < elapsed <= 800:
                used = self.last_ammo - ammo
                if 1 <= used <= min(12, 2 + elapsed // 45):
                    self.last_shot = now_ms
                    self.spent = used
            self.ammo_at = now_ms
            self.last_ammo = ammo
        shooting = bool(self.last_shot and now_ms - self.last_shot < 570)

        # 3. Auto Top-Bar 5v5 Agents + Streamer's Own Agent (runs rarely, < 0.2ms amortized!)
        self.refresh_self_agent(bgr_1280, now_ms, alive)
        zone = self.location.read(self.map_area, now_ms) if self.hud_ok and not self.shop else None
        carrier = None
        if (
            self.hud_ok
            and game_phase in ("live", "buy_phase")
            and not self.shop
            and not clk["spikePlanted"]
        ):
            reading = self.references.portraits.carrier(bgr_1280)
            if reading and self.carrier_reading == reading and now_ms - self.carrier_at < 1100:
                carrier = reading
            self.carrier_reading, self.carrier_at = reading, now_ms
        else:
            self.carrier_reading = None

        active = alive and not self.is_ob and game_phase == "live" and self.hud_ok
        mm, floor_clean = self.analyze_minimap_with_agents(self.map_area, alive, now_ms, carrier, clk)
        minimap_contact = active and (mm["approachingContact"] or mm["enemyCount"] > 0)
        enemy_in_sight, target = self.crosshair.read(
            bgr_1280, now_ms, active, shooting, taking_damage, mm["selfImminent"]
        )
        if target and self.layout.width != 1280:
            factor = 1280 / self.layout.width
            target[0] = round(640 + (target[0] - 640) * factor)
            target[2] = round(target[2] * factor)
        if target:
            target[0] += self.layout.offset[0]
            target[1] += self.layout.offset[1]
        if target and self.layout.height != 720:
            target[1] = round(target[1] * self.layout.height / 720)
            target[3] = round(target[3] * self.layout.height / 720)

        # 5. Calm Broadcast Combat Score (0..100)
        if not alive:
            score = 0.0
        elif game_phase == "buy_phase":
            score = 10.0
        else:
            score = 12.0
            cone_mult = 1.25 if mm["coneAlign"] > 0.45 else (0.78 if mm["coneAlign"] < -0.25 else 1.0)
            if mm["wallBlocked"]:
                score += 2.0
            elif mm["directLos"]:
                score += 54.0 * cone_mult
            elif mm["selfImminent"]:
                score += 42.0 * cone_mult
            elif mm["cornerClash"]:
                score += 28.0 * cone_mult
            elif mm["approachingContact"]:
                score += 14.0 * cone_mult
            if enemy_in_sight:
                score += 30.0
            if taking_damage:
                score += 30.0
            if shooting:
                score += 23.0
            score += min(12.0, self.audio_rms_smooth * 160.0)

        event = self.evidence.update(bgr_1280, now_ms, active, self.audio_peak)
        self.audio_peak = False
        # Even a spectator can corroborate the roster broadcast. Only the
        # player's own live screen can provide personal kill evidence.
        # A final burst can fill the feed just after the win banner.
        # Keep final rows briefly to attribute late eliminations on the scorecard.
        if game_phase == "live" and self.hud_ok and not self.shop:
            self.last_live_feed = now_ms
        elif game_phase == "buy_phase":
            self.last_live_feed = None
        finishing = (
            game_phase == "post_round"
            and self.last_live_feed is not None
            and 0 <= now_ms - self.last_live_feed <= 2000
        )
        readable = (game_phase == "live" or finishing) and self.hud_ok and not self.shop
        fresh = readable and (now_ms - self.last_feed >= 500 or bool(event.get("selfKillByFeed")))
        previous = self.feed if 0 < now_ms - self.last_feed <= 1200 else ()
        if not readable:
            self.feed = []
        elif fresh:
            self.feed = read_feed(
                bgr_1280,
                self.references.portraits,
                self.ally_agents,
                self.enemy_agents,
                returns=self.returns,
                ts=now_ms,
            )
            if event.get("selfKillByFeed"):
                event = self.returns.remove(event)
            self.last_feed = now_ms
        if event.get("selfKillByFeed"):
            event = self.evidence.verify(
                event,
                self.feed,
                self.identity.name,
                now_ms,
                previous,
                shooting=shooting and self.identity.confidence >= 0.45,
            )
        objective = None
        if active and clk["notice"] == "plantSelf" and clk["objectiveConfirmed"]:
            objective = "plant"
        elif active and clk["notice"] == "defuse":
            objective = "defuse"
        if mm["directLos"] and not mm["selfImminent"]:
            # Contact between two other agents is weak evidence for this POV.
            score *= 0.54
        if not active:
            score = 0
        combat_score = int(max(0, min(100, round(score))))

        return {
            "roomId": self.room_id,
            "isOb": self.is_ob,
            "isCoach": False,
            **clk,
            **event,
            "objective": objective,
            "spikeCarrier": carrier,
            "carryingSpike": bool(carrier and alive and carrier == self.identity.name),
            "zone": zone,
            "aliveAllies": ours,
            "aliveEnemies": theirs,
            "visibleEnemyCount": len(theirs) if theirs else None,
            "health": self.last_hp if alive else None,
            "abilityReady": skills,
            "ammo": ammo,
            "hudVisible": self.hud_ok,
            "feed": self.feed,
            "feedFresh": fresh,
            "agentCandidates": self.identity.candidates,
            "ts": now_ms,
            "clockSec": clk["clockSec"],
            "clockText": clk["clockText"],
            "gamePhase": game_phase,
            "spikePlanted": clk["spikePlanted"],
            "alive": alive,
            "spectating": self.spectating,
            "observedAgent": self.observed_agent,
            "detectedAgent": self.identity.name,
            "detectedAgentConf": self.identity.confidence,
            "allyAgents": self.ally_agents,
            "enemyAgents": self.enemy_agents,
            "takingDamage": taking_damage,
            "shooting": shooting,
            "ammoSpent": self.spent if shooting else None,
            "damage": self.lost_hp if taking_damage else None,
            "crosshairBox": target if enemy_in_sight else None,
            "enemyInSight": enemy_in_sight,
            "minimapContact": minimap_contact,
            "minimap": mm,
            "combatScore": combat_score,
            "audioEnergy": int(min(100, round(self.audio_rms_smooth * 500))),
        }, floor_clean
