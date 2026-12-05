// Monotone cubic splines (Steffen's method, the same as d3.curveMonotoneX): smooth through every point and
// never overshooting between them. Used both to draw a line and to place its inactive films exactly on it.

/** Tangent (dy/dx) at each point. */
export function tangents(xs: number[], ys: number[]): number[] {
  const n = xs.length;
  const m = new Array<number>(n).fill(0);
  if (n < 2) return m;
  if (n === 2) {
    const s = xs[1] - xs[0] > 1e-9 ? (ys[1] - ys[0]) / (xs[1] - xs[0]) : 0;
    return [s, s];
  }
  for (let i = 1; i < n - 1; i++) {
    const h0 = xs[i] - xs[i - 1], h1 = xs[i + 1] - xs[i];
    if (h0 < 1e-9 || h1 < 1e-9) continue;
    const s0 = (ys[i] - ys[i - 1]) / h0, s1 = (ys[i + 1] - ys[i]) / h1;
    const p = (s0 * h1 + s1 * h0) / (h0 + h1);
    m[i] = (Math.sign(s0) + Math.sign(s1)) * Math.min(Math.abs(s0), Math.abs(s1), 0.5 * Math.abs(p)) || 0;
  }
  const end = (i: number, j: number, t: number) => {
    const h = xs[j] - xs[i];
    return Math.abs(h) > 1e-9 ? (3 * ((ys[j] - ys[i]) / h) - t) / 2 : t;
  };
  m[0] = end(0, 1, m[1]);
  m[n - 1] = end(n - 2, n - 1, m[n - 2]);
  return m;
}

/** y on the spline at x (clamped to the first/last point). */
export function evalAt(xs: number[], ys: number[], ms: number[], x: number): number {
  const n = xs.length;
  if (n === 1 || x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  // the segment containing x: the last point at or before it (binary search: xs is sorted)
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] < x) lo = mid;
    else hi = mid;
  }
  const i = lo;
  const h = xs[i + 1] - xs[i];
  if (h < 1e-9) return ys[i];
  const t = (x - xs[i]) / h, t2 = t * t, t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * h * ms[i] + (-2 * t3 + 3 * t2) * ys[i + 1] + (t3 - t2) * h * ms[i + 1];
}

/** Draw the spline onto a canvas context or Path2D. */
export function tracePath(p: CanvasRenderingContext2D | Path2D, xs: number[], ys: number[], ms = tangents(xs, ys)) {
  p.moveTo(xs[0], ys[0]);
  for (let i = 0; i < xs.length - 1; i++) {
    const h = xs[i + 1] - xs[i];
    if (h < 1e-9) p.lineTo(xs[i + 1], ys[i + 1]);
    else p.bezierCurveTo(xs[i] + h / 3, ys[i] + (ms[i] * h) / 3, xs[i + 1] - h / 3, ys[i + 1] - (ms[i + 1] * h) / 3, xs[i + 1], ys[i + 1]);
  }
}
