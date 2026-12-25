import { atTime } from './samples.mjs';

// Compare the direction of local gradients only where both images have
// enough contrast. Ignore the top HUD, kill feed, minimap and streamer bars.
function bits(x) {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

export function closePicture(a, b) {
  if (a?.length !== 96 || b?.length !== 96) return false;
  let shared = 0,
    union = 0,
    errors = 0;
  for (let i = 0; i < 48; i += 4) {
    const ma = a.readUInt32LE(i),
      mb = b.readUInt32LE(i);
    shared += bits(ma & mb);
    union += bits(ma | mb);
    errors += bits((a.readUInt32LE(i + 48) ^ b.readUInt32LE(i + 48)) & ma & mb);
  }
  return shared >= 54 && shared >= 0.55 * union && errors <= 0.085 * shared;
}

function pictures(player, now) {
  const time = now - (player.leadMs || 0);
  const recent = [];
  for (let i = player.frames.length - 1; i >= 0; i--) {
    const f = player.frames[i];
    if (f.ts > time) continue;
    if (time - f.ts > 2400 || f.embeddedReplay) break;
    if (f.picture && f.hudVisible) recent.push({ age: time - f.ts, picture: f.picture });
  }
  return recent;
}

function sameView(a, b) {
  if (a.length < 3 || b.length < 3) return false;
  let first,
    count = 0,
    j = 0;
  for (const x of a) {
    while (j < b.length && x.age - b[j].age > 400) j++;
    if (j === b.length) break;
    // Match in descending time order. No single image can confirm a second
    // sample. Drop the match quickly when a dead player cycles spectators.
    let hit = -1,
      diff = 401;
    for (let k = j; k < b.length && b[k].age - x.age <= 400; k++) {
      const distance = Math.abs(x.age - b[k].age);
      if (distance < diff && closePicture(x.picture, b[k].picture)) {
        hit = k;
        diff = distance;
      }
    }
    if (hit < 0) continue;
    if (!count && Math.max(x.age, b[hit].age) > 610) return false;
    if (!count) first = Math.max(x.age, b[hit].age);
    count++;
    if (count >= 3 && Math.min(x.age, b[hit].age) - first >= 570) return true;
    j = hit + 1;
  }
  return false;
}

export function distinctCameras(roster, now, current, ready) {
  const repeats = new Map(),
    selected = [];
  // A dead teammate watching a duel can look almost identical to the
  // shooter's own stream. Keep the first-person source for kills, radar
  // and decisions. Only examine the HUD already visible to the audience.
  const priority = s => {
    const f = atTime(s, now);
    const pov = f?.hudVisible && !f.embeddedReplay && f.alive === true && !f.spectating;
    const available = !ready || ready.has(s.roomId);
    return Number(available) * 4 + Number(pov) * 2 + Number(s.roomId === current);
  };
  for (const s of [...roster].sort((a, b) => priority(b) - priority(a))) {
    const frames = pictures(s, now);
    const same = selected.find(p => p.team === s.team && sameView(frames, p.frames));
    if (same) repeats.set(s.roomId, same.id);
    else selected.push({ team: s.team, id: s.roomId, frames });
  }
  // Preserve configured team order. A mirrored feed cannot win an election
  // by repeating its score, agent list, voice call or kill feed across rooms.
  return { players: roster.filter(s => !repeats.has(s.roomId)), repeats };
}
