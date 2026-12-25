import { trackScorecard, totals, lineupRows } from './scorecard.js';

// Only observations already visible at the playout clock enter the graphics.
// Keep the two teams fixed, even when the watched team and the HUD swap sides.
const actualPlayer = r =>
  r && !r.isCoach && !r.isOb && !r.differentMatch && !r.repeatOf && !r.telemetry?.embeddedReplay;
const validRound = r => Number.isSafeInteger(r) && r >= 1;
const leg = r => (r <= 12 ? 1 : r <= 24 ? 2 : r);
const other = (teams, id) => (teams.length === 2 ? teams.find(t => t !== id) : null);
const isVisible = (r, now) => {
  const t = r?.telemetry;
  if (!t) return false;
  const dt = now - (t.ts + (r.leadMs || 0));
  return actualPlayer(r) && t.hudVisible && (t.ts == null || (dt >= 0 && dt <= 1600));
};

function evidence(data, teams) {
  const { objective } = data.tactics;
  if (
    teams.includes(objective?.team) &&
    (objective.actor || objective.witnessed || objective.kind === 'plant')
  ) {
    if (objective.kind === 'defuse') return { team: objective.team, side: 'defend', firm: true };
    if (['plant', 'planted'].includes(objective.kind))
      return { team: objective.team, side: 'attack', firm: true };
  }
  const votes = new Map(),
    owners = new Set();
  let stamp = -Infinity;
  for (const r of data.squad || []) {
    const t = r.telemetry;
    if (
      !t ||
      !teams.includes(r.team) ||
      !isVisible(r, data.viewerTime) ||
      t.spectating ||
      t.shop ||
      !t.alive ||
      !['live', 'buy_phase'].includes(t.gamePhase)
    )
      continue;
    if (t.objectiveConfirmed && ['defuse', 'plant'].includes(t.objective))
      return { team: r.team, side: t.objective === 'plant' ? 'attack' : 'defend', firm: true };
    if (t.spikePlanted || !(t.carryingSpike || t.spikeCarrier || t.notice === 'plantAlly')) continue;
    if (t.carryingSpike || t.notice === 'plantAlly') owners.add(r.team);
    const sources = votes.get(r.team) || new Set();
    sources.add(r.roomId);
    votes.set(r.team, sources);
    stamp = Math.max(stamp, t.ts == null ? data.viewerTime : t.ts + (r.leadMs || 0));
  }
  if (votes.size !== 1) return null;
  const [[team, ids]] = votes;
  return { team, side: 'attack', firm: false, stamp, personal: owners.has(team), views: ids.size };
}

function updateLineup(prior, agents, count) {
  if (
    !Array.isArray(agents) ||
    count !== 5 ||
    agents.length !== 5 ||
    !agents.every(Boolean) ||
    new Set(agents).size !== 5
  )
    return prior;
  if (prior?.every(a => agents.includes(a))) return prior;
  return [...agents];
}

// A round transition can precede the scoreboard. Retain the evidence through
// a dropped spike or a dead carrier. Never guess an overtime side by parity.
export function presentSnapshot(previous, data) {
  const t = data.tactics;
  if (!t?.teams?.length || !Number.isFinite(data.viewerTime)) return data;
  const now = data.viewerTime,
    teams = t.teams.slice(0, 2);
  const prev = previous?.onAir;
  const key = teams.join('|');
  const round = validRound(data.roundNumber) ? data.roundNumber : 0;
  const reset =
    !prev ||
    prev.key !== key ||
    now < prev.now ||
    now - prev.now > 65000 ||
    (round === 1 && prev.round > 1);
  const last = reset ? {} : prev;
  const changing = round !== last.round;
  const fresh =
    changing && (!round || !last.round || leg(round) !== leg(last.round) || round < last.round);
  const phase = data.matchPhase;
  const hidden = phase === 'unknown';
  let attack = fresh ? null : last.attack,
    defend = fresh ? null : last.defend;
  let pending = changing ? null : last.pending;
  const book = trackScorecard(prev?.book, data);
  const pick = phase === 'buy_phase' || phase === 'live' ? evidence(data, teams) : null;
  const conflicting = pick && (pick.side === 'attack' ? defend === pick.team : attack === pick.team);
  if (pick) {
    if (!pending || pick.team !== pending.team || pending.side !== pick.side || now - pending.at > 1500)
      pending = { team: pick.team, side: pick.side, at: now, from: pick.stamp };
    else pending = { ...pending, at: now };
    const held = pick.stamp - pending.from;
    const required = conflicting ? 1300 : pick.views >= 2 ? 180 : pick.personal ? 430 : 900;
    if (pick.firm || held >= required) {
      attack = pick.side === 'attack' ? pick.team : other(teams, pick.team);
      defend = pick.side === 'defend' ? pick.team : other(teams, pick.team);
    } else if (conflicting && held >= 300) {
      // Don't keep the old half's labels while strong counterevidence arrives.
      pending = { ...pending, disputed: true };
    }
  } else if (pending && now - pending.at > 1500) pending = null;
  const uncertain = hidden || (!!pending?.disputed && pick?.team !== attack && !pick?.firm);
  const side = uncertain ? {} : { attack, defend };
  const home = updateLineup(last.home, t.homeAgents, t.home);
  const away = updateLineup(last.away, t.awayAgents, t.away);
  return { ...data, onAir: { key, now, round, phase, book, attack, defend, side, pending, home, away } };
}

export function teamRole(side, team) {
  return !team ? null : side?.attack === team ? 'attack' : side?.defend === team ? 'defend' : null;
}

export function teamGraphics(state, entries, main, registered = []) {
  const t = state.tactics,
    air = state.onAir;
  if (
    ![1, 2].includes(t?.teams?.length) ||
    !t.teams[0] ||
    t.teams[0] === t.teams[1] ||
    !['live', 'buy_phase', 'post_round'].includes(state.matchPhase)
  )
    return [];
  const me = entries[main];
  if (!actualPlayer(me) || !t.teams.includes(me.team) || !t.sources) return [];
  const roster = registered.length ? registered : Object.values(entries).filter(actualPlayer);
  const counts = totals(air?.book, t.teams, state.viewerTime);
  return t.teams.map(team => ({
    team,
    role: teamRole(air?.side, team),
    partial: !!air?.book?.partial,
    lineup: lineupRows(team, roster, entries, state, main, counts),
  }));
}
