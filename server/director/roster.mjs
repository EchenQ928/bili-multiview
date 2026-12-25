import { customDivision, customTeams } from '../season/rooms.js';
import { quality, validRoom } from '../media/relay.mjs';
import { S4_TEAMS } from '../shitubei-s4.mjs';

const official = new Map(
  S4_TEAMS.flatMap(({ id, members }) => members.map(m => [m.roomId, { ...m, team: id }])),
);
const isCoach = r => r.isCoach === true || ['教练', '领队'].includes(r.role);
const validTeam = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 32;

function assignedRoom(room, config) {
  if (!room || typeof room !== 'object') throw Error('无效直播间');
  const roomId = validRoom(room.roomId);
  const personal = config.division === customDivision;
  if (personal && !customTeams.includes(room.team)) throw Error('请选择 A 队或 B 队');
  const known = personal ? null : official.get(roomId);
  const team = known?.team ?? room.team ?? 'FREE';
  const role = known?.role ?? room.role ?? '';
  if (!validTeam(team) || typeof role !== 'string' || role.length > 16) throw Error('无效的队伍或角色');
  if (room.isOb || team === 'OB' || role === '官方') throw Error('请选择选手直播间');
  if (known && !isCoach(known) && room.isCoach) throw Error('不能把参赛选手设为教练');
  const coach = isCoach(known ?? room);
  const uname = typeof room.uname === 'string' ? room.uname.trim() : '';
  return {
    roomId,
    team,
    role,
    uname: (uname || known?.uname || String(roomId)).slice(0, 64),
    isCoach: coach,
    qn: coach ? 80 : quality(config.qn ?? room.qn),
  };
}

// Validate the whole selection before changing subscriptions. A failed
// coach selection must not disconnect a match already on air.
export function normalizeSquad(rooms, config = {}, previousTeams) {
  if (
    !Array.isArray(rooms) ||
    rooms.length > 12 ||
    !config ||
    typeof config !== 'object' ||
    Array.isArray(config)
  )
    throw Error('无效的参赛阵容');
  if (config.division != null && (typeof config.division !== 'string' || config.division.length > 16))
    throw Error('无效的分组');
  const desired = new Map();
  const voices = new Set();
  const players = [];
  for (const submitted of rooms) {
    const member = assignedRoom(submitted, config);
    if (desired.has(member.roomId)) throw Error('直播间不能重复');
    if (member.isCoach) {
      if (voices.has(member.team) || voices.size >= 2) throw Error('每队只能选择一位教练');
      voices.add(member.team);
    } else players.push(member);
    desired.set(member.roomId, member);
  }
  if (players.length > 10 || (voices.size && !players.length)) throw Error('请选择 1 到 10 位选手');
  const order = [...new Set(players.map(s => s.team))];
  if (order.length > 2) throw Error('最多同时导播两支队伍');
  if (
    config.division === customDivision &&
    order.some(team => players.filter(p => p.team === team).length > 5)
  )
    throw Error('自选对阵每队最多五位选手');
  const requested = config.teams ?? previousTeams;
  const teams =
    Array.isArray(requested) &&
    requested.length <= 2 &&
    requested.every(validTeam) &&
    order.every(t => requested.includes(t))
      ? [...new Set(requested)]
      : order;
  if ([...voices].some(team => !teams.includes(team))) throw Error('教练须来自对阵队伍');
  const matchKey = JSON.stringify([teams, config.division || players[0]?.role || '']);
  return { desired, players, teams, matchKey };
}
