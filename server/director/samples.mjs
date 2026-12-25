export function median(values) {
  const list = [...values].sort((a, b) => a - b);
  const m = list.length >> 1;
  return list.length ? (list[m] + list[list.length - 1 - m]) / 2 : null;
}

export const atTime = (s, viewerTime) => {
  const target = viewerTime - (s.leadMs || 0);
  const t = s.frames.findLast(f => f.ts <= target);
  if (!t || target - t.ts > 3500) return null;
  return t;
};
