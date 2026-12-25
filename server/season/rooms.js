export function parseRoomInput(input) {
  const text = String(input || '').trim();
  if (!text) return null;
  if (/^\d{1,15}$/.test(text) && Number(text) > 0) return text;
  try {
    const url = new URL(text);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.host !== 'live.bilibili.com' ||
      url.username ||
      url.password
    )
      return null;
    const match = url.pathname.match(/^\/(?:h5\/|blanc\/)?(\d{1,15})\/?$/i);
    if (match && Number(match[1]) > 0) return match[1];
  } catch {
    /* Invalid address. */
  }
  return null;
}

export const customTeams = ['A 队', 'B 队'];
export const customDivision = '自选';

function ids(input, maximum, name) {
  if (typeof input !== 'string' || input.length > 2500) throw Error(name + '的输入过长');
  const parts = input.split(/[，、,\s]+/u).filter(Boolean);
  if (parts.length > maximum) throw Error(name + '最多填 ' + maximum + ' 个直播间');
  return parts.map(part => {
    const id = parseRoomInput(part);
    if (!id) throw Error('请检查' + name + '的房间号或直播链接');
    return Number(id);
  });
}

export function parseSelection(fields) {
  if (!fields || typeof fields !== 'object') throw Error('请填写选手直播间');
  const rooms = [];
  for (const [index, team] of customTeams.entries()) {
    const players = ids(fields['players' + index] ?? '', 5, team);
    const [coach] = ids(fields['coach' + index] ?? '', 1, team + '教练');
    if (!players.length && (!index || coach)) throw Error('请填写' + team + '的选手直播间');
    for (const id of players) rooms.push({ roomId: id, role: customDivision, team });
    if (coach) rooms.push({ roomId: coach, role: '教练', team });
  }
  if (new Set(rooms.map(r => r.roomId)).size !== rooms.length) throw Error('每个直播间只能填写一次');
  return rooms;
}

// Retain just canonical room IDs in the open tab. Shared links can
// contain unrelated parameters that do not belong in a lineup.
export function roomFields(rooms) {
  const fields = {};
  for (const [index, team] of customTeams.entries()) {
    const members = rooms.filter(m => m.team === team);
    fields['players' + index] = members
      .filter(m => m.role === customDivision)
      .map(m => m.roomId)
      .join(' ');
    fields['coach' + index] = String(members.find(m => m.role === '教练')?.roomId || '');
  }
  return fields;
}
