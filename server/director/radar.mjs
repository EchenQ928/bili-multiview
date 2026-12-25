// Transfer a screen point through a *shared* calibrated floor, taking both
// rotations, scale and translation into account. The origin is never reused
// for a different layout. Coordinates on the wire are normalized per axis.
export function projectPoint(point, source, target) {
  if (!point || !source?.key || source.key !== target?.key || !source.matrix || !target.matrix)
    return null;
  const [a, b, u, v] = source.matrix;
  const [c, d, r, s] = target.matrix;
  const den = a * a + b * b;
  if (den < 0.22 || den > 2.6 || c * c + d * d < 0.22 || c * c + d * d > 2.6) return null;
  const x = point[0] * 340 - u,
    y = point[1] * 316 - v;
  const i = (a * x + b * y) / den,
    j = (a * y - b * x) / den;
  const h = (c * i - d * j + r) / 340,
    k = (d * i + c * j + s) / 316;
  return h > 0 && h < 1 && k > 0 && k < 1 ? [h, k] : null;
}
