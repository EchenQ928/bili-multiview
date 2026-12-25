const lineups = [
  ['霓虹', '幽影', '奇乐', '黑梦', '零'],
  ['芮娜', '捷风', '暮蝶', '猎枭', 'K/O'],
];
const mask = Buffer.alloc(512, 255);
const point = (team, i) => [team ? 0.7 : 0.3, 0.16 + i * 0.16];
export function frame(index, ts) {
  const team = Number(index >= 5),
    lane = index % 5,
    id = index + 1;
  const t = ts % 20000,
    turn = Math.floor(ts / 20000);
  const shooter = (turn * 3 + 1) % 10;
  const going = shooter === index && t > 3900 && t < 9400;
  // Some approaches end in a peek, some disengage without a shot.
  const crossing = turn % 4 <= 1 && going && t > 8060 && t < 8950;
  const attack = shooter === index && turn % 3 === 1 && t >= 14100 && t < 15500;
  const d = Math.max(10, 25 - (t - 5000) / 165);
  const selfPt = point(team, lane);
  if (going) selfPt[0] += ((team ? -1 : 1) * (23 - d)) / 64;
  const map = {
    valid: true,
    selfPt,
    selfConfidence: 0.95,
    selfLos: false,
    wallBlocked: false,
    selfWallBlocked: false,
    enemyPts: going && turn % 2 === 0 ? [[selfPt[0] + ((team ? -1 : 1) * d) / 64, selfPt[1]]] : [],
    selfPathDist: going ? d : null,
    coneAlign: 0.96,
    coneVec: [team ? -1 : 1, 0],
    layout: { key: 'local', contrast: 0.56, inliers: 21, matrix: [1, 0, 0, 0] },
  };
  return {
    ts,
    relayId: id,
    hudVisible: true,
    alive: true,
    aliveAllies: lineups[team],
    aliveEnemies: lineups[1 - team],
    detectedAgent: lineups[team][lane],
    detectedAgentConf: 0.92,
    scoreboard: team ? [3, 4] : [4, 3],
    gamePhase: 'live',
    minimap: map,
    floorMask: mask,
    shooting: crossing || attack,
    enemyInSight: crossing || attack,
    killBanner: attack && t >= 15300,
    combatScore: attack ? 86 : crossing ? 12 : 2,
  };
}
