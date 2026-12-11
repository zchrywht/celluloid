// Studio zones: the soft shapes behind a graph's films where someone made consecutive films with one company.
import * as d3 from "d3";
import type { FilmNode, Graph, Line } from "./graph";
import { evalAt, tangents } from "./curve";
import { AXIS_H, colors, ctx, fonts, S, settings, sxw } from "./base";
import { off, pathPts, PRESETTLE, py } from "./layout";
import { barHalf, lerp, noGlow, preview, PRINT_SIZE, PRINT_SPACING, printStyle, requestDraw, screenCurve } from "./draw";
import { panelInsets } from "./view";
import { active, isoCenter, q } from "./nav";
import { studioLabel, studioOf } from "./library";
import { isWire } from "./model";
// ---------- production companies ----------
/**
 * Production companies, only where they matter to a career: wherever someone made consecutive films with the
 * same company, those films get a soft round blob, joined by a band along that person's line, and blobs of the
 * same company melt together like metaballs. They look cut out of the background: a lighter surface with an
 * inner shadow, labeled inside in background-colored text that casts its own shadow.
 *
 * Shapes are built in "reference space" (world units scaled so the graph is 1200px wide, see refK), so they scale with the view instead of
 * changing shape as you zoom; they're rebuilt only while the layout moves or the fit changes. Each company's
 * field is a sum of compact bumps (one per film, stretched over its bundle of dots) plus a thinner tube along
 * each run (max, not sum, so the band doesn't swell where samples pile up), contoured on a coarse grid.
 */
/** A company's shape, and label spots beside it: on a run's line (x, y), its direction, and how far the shape
 *  extends above the line there (all in reference units). `len` ranks runs (longest first). */
/** Scale of the company shapes' reference space: the graph's width mapped to a fixed 1200px, so a shape's size
 *  relative to the graph never depends on when or how the view was last fitted. */
const refK = () => 1200 / Math.max(1, S.worldW);
type StudioShape = { studio: string; path: Path2D; size: number; outline: [number, number][][]; labels: { x: number; y: number; angle: number; edge: number; len: number; piece: number; ring: number }[] };

/** A closed ring with its corners cut twice (Chaikin), so grid-traced outlines come out smooth. */
function smoothRing(ring: [number, number][]): [number, number][] {
  let r = ring.slice(0, -1); // d3 repeats the first point at the end
  if (r.length < 3) return ring;
  for (let it = 0; it < 2; it++) {
    const out: [number, number][] = [];
    for (let i = 0; i < r.length; i++) {
      const [ax, ay] = r[i], [bx, by] = r[(i + 1) % r.length];
      out.push([ax * 0.75 + bx * 0.25, ay * 0.75 + by * 0.25], [ax * 0.25 + bx * 0.75, ay * 0.25 + by * 0.75]);
    }
    r = out;
  }
  return [...r, r[0]];
}

/** Is (x, y) inside the polygon `ring` (even-odd)? */
function insideRing(ring: [number, number][], x: number, y: number) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
let studioCache: { key: string; graph: Graph; shapes: StudioShape[] } | null = null;
/** The company whose films are highlighted: the clicked one, else the hovered one. */
const hitCtx = document.createElement("canvas").getContext("2d")!;
/** The company whose zone is at screen point (mx, my), topmost first (the order they were last drawn). */
let drawnStudios: StudioShape[] = [];
export function studioAt(mx: number, my: number): string | null {
  if (!settings.studios || !S.graph) return null;
  const s = S.transform.k / refK();
  const x = (mx - S.transform.x) / s, y = (my - S.transform.y) / s;
  for (let i = drawnStudios.length - 1; i >= 0; i--) {
    const st = drawnStudios[i].studio;
    if (S.studioPinned && st !== S.studioPinned) continue; // (faded out while another is clicked)
    if (hitCtx.isPointInPath(drawnStudios[i].path, x, y)) return st;
  }
  return null;
}

function studioShapes(): StudioShape[] {
  const g0 = S.graph!;
  // shapes appear once the layout has nearly settled, and are rebuilt once more when it stops (rebuilt every
  // frame while it moved, their edges twitched)
  const a = S.sim && !PRESETTLE ? S.sim.alpha() : 0;
  if (a > 0.08) return [];
  const phase = S.sim && a > S.sim.alphaMin() ? "near" : "done";
  // traced finer as you zoom in (in steps, so zooming doesn't retrace constantly), so edges stay smooth
  const detail = Math.min(4, Math.max(1, 2 ** Math.round(Math.log2(Math.max(1, S.transform.k / refK())))));
  // (once settled, the films' positions too, so anything that moves them afterwards retraces the zones)
  let where = "";
  if (phase === "done") {
    let h = 0;
    for (const n of g0.nodes) h = (h * 31 + Math.round(n.x! * 4) * 7 + Math.round(n.y * 4)) | 0;
    where = String(h);
  }
  const key = `${refK()}|${S.aspect}|${detail}|${phase}|${where}|${S.studioPinned ?? ""}`;
  if (studioCache && studioCache.graph === g0 && studioCache.key === key) return studioCache.shapes;

  const R = 15, REACH = 2 * R; // a lone film's blob radius (reference px); bumps reach 2R
  const LEVEL = (1 - 1 / 4) ** 2; // a bump's value at distance R: the contour level
  const TUBE = LEVEL / (1 - 0.55 ** 2 / 4) ** 2; // tube weight giving a band ~0.55R wide each side
  const OUTLINE = (1 - ((R + 9) / REACH) ** 2) ** 2; // a lone film's field 9px beyond its edge
  const K = refK();
  const rx = (n: FilmNode) => n.x! * K, ry = (n: FilmNode) => n.y * K * S.aspect;

  // runs: films on someone's line with the same company, next to each other or with one other film between
  // (the band then runs over that film)
  const GAP = 1;
  // (a clicked company's films, joined into pieces as runs and bridges connect them: see "connections" below)
  const parent = new Map<FilmNode, FilmNode>();
  const find = (n: FilmNode): FilmNode => {
    let r = n;
    while (parent.get(r) && parent.get(r) !== r) r = parent.get(r)!;
    parent.set(n, r);
    return r;
  };
  const join = (a: FilmNode, b: FilmNode) => parent.set(find(a), find(b));
  /** Points along a person's line between two of their films (by x), evenly spaced along its length. */
  const curves = new Map<Line, { xs: number[]; ys: number[]; ms: number[] }>();
  const alongLine = (l: Line, ax: number, bx: number, into: [number, number][]) => {
    let curve = curves.get(l);
    if (!curve) {
      const k = pathPts.get(l) ?? l.films;
      const xs = k.map(rx), ys = k.map(ry);
      curves.set(l, (curve = { xs, ys, ms: tangents(xs, ys) }));
    }
    const c = curve;
    const yAt = (x: number) => (c.xs.length > 1 ? evalAt(c.xs, c.ys, c.ms, x) : c.ys[0]);
    const SPACING = R * 0.15, FINE = Math.max(0.05, Math.abs(bx - ax) / 2000);
    let px = ax, py = yAt(ax), run = 0;
    for (let x = ax + FINE; x < bx; x += FINE) {
      const y = yAt(x);
      run += Math.hypot(x - px, y - py);
      px = x;
      py = y;
      if (run >= SPACING) {
        into.push([x, y]);
        run = 0;
      }
    }
  };
  type Group = { films: Set<FilmNode>; tube: [number, number][]; runs: { x: number; y: number; angle: number; len: number }[] };
  const groups = new Map<string, Group>();
  for (const l of g0.lines) {
    if (isWire(l)) continue;
    let curve: { xs: number[]; ys: number[]; ms: number[] } | null = null;
    for (let i = 0; i + 1 < l.films.length; i++) {
      const a = l.films[i];
      const s = studioOf.get(a.m.id);
      if (!s) continue; // (all companies' zones, even with one clicked: the others fade)
      let b: FilmNode | undefined;
      for (let j = i + 1; j <= Math.min(l.films.length - 1, i + 1 + GAP); j++)
        if (studioOf.get(l.films[j].m.id) === s) {
          b = l.films[j];
          break;
        }
      if (!b) continue;
      let g = groups.get(s);
      if (!g) groups.set(s, (g = { films: new Set(), tube: [], runs: [] }));
      g.films.add(a).add(b);
      if (s === S.studioPinned) join(a, b);
      // sample the person's line between the two films
      if (!curve) {
        const k = pathPts.get(l) ?? l.films;
        const xs = k.map(rx), ys = k.map(ry);
        curve = { xs, ys, ms: tangents(xs, ys) };
      }
      const ax = rx(a), bx = rx(b);
      // label spot for this step of the run: its midpoint on the line, along the line's direction
      {
        const mx = (ax + bx) / 2;
        const one = curve.xs.length < 2;
        const my = one ? curve.ys[0] : evalAt(curve.xs, curve.ys, curve.ms, mx);
        const my2 = one ? my : evalAt(curve.xs, curve.ys, curve.ms, mx + 1);
        g.runs.push({ x: mx, y: my, angle: Math.atan2(my2 - my, 1), len: Math.abs(bx - ax) });
      }
      // sample the line evenly along its length (not its x), so steep stretches don't break into beads
      const yAt = (x: number) => (curve!.xs.length > 1 ? evalAt(curve!.xs, curve!.ys, curve!.ms, x) : curve!.ys[0]);
      const SPACING = R * 0.15, FINE = Math.max(0.05, Math.abs(bx - ax) / 2000);
      let px = ax, py = yAt(ax), run = 0;
      for (let x = ax + FINE; x < bx; x += FINE) {
        const y = yAt(x);
        run += Math.hypot(x - px, y - py);
        px = x;
        py = y;
        if (run >= SPACING) {
          g.tube.push([x, y]);
          run = 0;
        }
      }
    }
  }

  // a clicked company: every one of its films gets a bubble, even where it isn't part of a run
  if (S.studioPinned) {
    let g = groups.get(S.studioPinned);
    for (const n of g0.nodes)
      if (studioOf.get(n.m.id) === S.studioPinned) {
        if (!g) groups.set(S.studioPinned, (g = { films: new Set(), tube: [], runs: [] }));
        g.films.add(n);
      }
  }

  // bridges: a company's films on different lines that sit near each other get a thin band between them, so
  // their zones join up (pairs within a few blob-widths; a company's films number in the tens, so pairs are cheap)
  const BRIDGE = 4 * R;
  for (const g of groups.values()) {
    const fs = [...g.films];
    for (let i = 0; i < fs.length; i++)
      for (let j = i + 1; j < fs.length; j++) {
        const ax = rx(fs[i]), ay = ry(fs[i]), bx = rx(fs[j]), by = ry(fs[j]);
        const d = Math.hypot(bx - ax, by - ay);
        if (d > BRIDGE || d < 1e-6) continue;
        if (g === groups.get(S.studioPinned ?? "")) join(fs[i], fs[j]);
        const n = Math.ceil(d / (R * 0.15));
        for (let k = 1; k < n; k++) g.tube.push([ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n]);
      }
  }

  // connections: a clicked company's pieces all joined up, along timelines where someone's line runs from a film
  // in one piece to a film in another (shortest first), then for any still apart, the shortest straight band
  // between them
  const pg = S.studioPinned ? groups.get(S.studioPinned) : undefined;
  if (pg && pg.films.size > 1) {
    const mine = (n: FilmNode) => pg.films.has(n);
    const along: { l: Line; a: FilmNode; b: FilmNode; len: number }[] = [];
    for (const l of g0.lines) {
      const fs = l.films.filter(mine);
      for (let i = 0; i + 1 < fs.length; i++) along.push({ l, a: fs[i], b: fs[i + 1], len: Math.abs(rx(fs[i + 1]) - rx(fs[i])) });
    }
    along.sort((p, q) => p.len - q.len);
    for (const e of along)
      if (find(e.a) !== find(e.b)) {
        join(e.a, e.b);
        alongLine(e.l, rx(e.a), rx(e.b), pg.tube);
      }
    const fs = [...pg.films];
    const straight: { a: FilmNode; b: FilmNode; d: number }[] = [];
    for (let i = 0; i < fs.length; i++)
      for (let j = i + 1; j < fs.length; j++)
        if (find(fs[i]) !== find(fs[j])) straight.push({ a: fs[i], b: fs[j], d: Math.hypot(rx(fs[j]) - rx(fs[i]), ry(fs[j]) - ry(fs[i])) });
    straight.sort((p, q) => p.d - q.d);
    for (const { a, b, d } of straight)
      if (find(a) !== find(b)) {
        join(a, b);
        const ax = rx(a), ay = ry(a), bx = rx(b), by = ry(b);
        const n = Math.ceil(d / (R * 0.15));
        for (let k = 1; k < n; k++) pg.tube.push([ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n]);
      }
  }

  const shapes: StudioShape[] = [];
  for (const [studio, g] of groups) {
    const pts = [...g.films].map((n) => ({ x: rx(n), y: ry(n), h: barHalf(n) }));
    const xs = [...pts.map((p) => p.x), ...g.tube.map((t) => t[0])];
    const ys0 = [...pts.map((p) => p.y - p.h), ...g.tube.map((t) => t[1])];
    const ys1 = [...pts.map((p) => p.y + p.h), ...g.tube.map((t) => t[1])];
    const x0 = Math.min(...xs) - REACH, x1 = Math.max(...xs) + REACH;
    const y0 = Math.min(...ys0) - REACH, y1 = Math.max(...ys1) + REACH;
    // grid spacing: finer when zoomed in, but never so fine that a big shape's grid gets huge
    const CELL = Math.max(4 / detail, Math.sqrt(((x1 - x0) * (y1 - y0)) / 800000));
    // sample (i, j) sits at (x0 + (i - 1) * CELL, y0 + (j - 1) * CELL): a one-cell empty border keeps contours closed
    const gw = Math.ceil((x1 - x0) / CELL) + 3, gh = Math.ceil((y1 - y0) / CELL) + 3;
    if (gw * gh > 2000000) continue;
    const sum = new Float32Array(gw * gh), tube = new Float32Array(gw * gh);
    const splat = (field: Float32Array, px: number, py: number, h: number, w: number, max: boolean) => {
      const i0 = Math.max(0, Math.floor((px - REACH - x0) / CELL) + 1), i1 = Math.min(gw - 1, Math.ceil((px + REACH - x0) / CELL) + 1);
      const j0 = Math.max(0, Math.floor((py - h - REACH - y0) / CELL) + 1), j1 = Math.min(gh - 1, Math.ceil((py + h + REACH - y0) / CELL) + 1);
      for (let j = j0; j <= j1; j++) {
        const cy = y0 + (j - 1) * CELL;
        // distance to the film's vertical bundle (a segment), so tall bundles get capsule-shaped bumps
        const dy = cy < py - h ? cy - (py - h) : cy > py + h ? cy - (py + h) : 0;
        for (let i = i0; i <= i1; i++) {
          const dx = x0 + (i - 1) * CELL - px;
          const q = (dx * dx + dy * dy) / (REACH * REACH);
          if (q >= 1) continue;
          const v = w * (1 - q) * (1 - q), k = j * gw + i;
          if (max) { if (v > field[k]) field[k] = v; } else field[k] += v;
        }
      }
    };
    for (const p of pts) splat(sum, p.x, p.y, p.h, 1, false);
    for (const [x, y] of g.tube) splat(tube, x, y, 0, TUBE, true);
    for (let k = 0; k < sum.length; k++) sum[k] += tube[k];
    // the shape, and an outline offset ~9 reference px outside it (a lower level of the same field) for its label
    const levels = d3.contours().size([gw, gh]).thresholds([LEVEL, OUTLINE])(sum as unknown as number[]);
    // (d3 returns the levels sorted, not in the order given: pick them by value)
    const shape = levels.find((c) => c.value === LEVEL)!, around = levels.find((c) => c.value === OUTLINE)!;
    const toRef = ([gx, gy]: number[]) => [x0 + (gx - 1.5) * CELL, y0 + (gy - 1.5) * CELL] as [number, number]; // d3 puts sample i at i + 0.5
    // smoothed (two rounds of corner cutting), so no stair-steps from the grid show
    const outline = around.coordinates.map((poly) => smoothRing(poly[0].map(toRef)));
    const path = new Path2D();
    const labels: StudioShape["labels"] = [];
    const pieces: [number, number][][] = []; // each separate piece's outer ring
    for (const poly of shape.coordinates) {
      const rings = poly.map((ring) => smoothRing(ring.map(toRef)));
      for (const ring of rings) {
        ring.forEach(([X, Y], k) => (k ? path.lineTo(X, Y) : path.moveTo(X, Y)));
        path.closePath();
      }
      pieces.push(rings[0]);
    }
    // label spots: from each run's midpoint, walk "up" (perpendicular to the line) to the shape's edge
    const fieldAt = (x: number, y: number) => {
      const i = Math.round((x - x0) / CELL) + 1, j = Math.round((y - y0) / CELL) + 1;
      return i < 0 || j < 0 || i >= gw || j >= gh ? 0 : sum[j * gw + i];
    };
    for (const r of g.runs) {
      const nx = Math.sin(r.angle), ny = -Math.cos(r.angle); // unit normal pointing up-ish
      let d = 0;
      while (d < 4 * R && fieldAt(r.x + nx * d, r.y + ny * d) >= LEVEL) d += 1;
      // which piece of the shape this run lies in, and which outline ring goes round it
      const piece = pieces.findIndex((pc) => insideRing(pc, r.x, r.y));
      const ring = outline.findIndex((o) => insideRing(o, r.x, r.y));
      labels.push({ ...r, edge: d, piece, ring });
    }
    labels.sort((p, q) => q.len - p.len);
    shapes.push({ studio, path, labels, outline, size: g.films.size });
  }
  studioCache = { key, graph: g0, shapes };
  return shapes;
}

/** How far each zone is pressed in (0-1), eased toward pressed or not each frame (redrawing until it settles). */
const press = new Map<string, number>();
let pressStep = 0.016; // seconds since the last frame (set once per frame in drawStudios)
let pressAt = 0;
/** One frame of easing toward a target (over ~0.25s), asking for another frame until it gets there. */
function easeToward(cur: number, target: number) {
  let next = cur + (target - cur) * Math.min(1, pressStep * 12);
  if (Math.abs(next - target) <= 0.01) next = target;
  else requestDraw();
  return next;
}
function pressOf(studio: string, pressed: boolean) {
  const next = easeToward(press.get(studio) ?? 0, pressed ? 1 : 0);
  press.set(studio, next);
  return next;
}

/** How visible each company's zones (and their names) are, 0-1: the others fade while one is hovered or clicked. */
const zoneVis = new Map<string, number>();

export function drawStudios() {
  const now = performance.now();
  // (after a pause between frames, step as if from the previous frame, so an easing starts smoothly)
  const gap = (now - pressAt) / 1000;
  pressStep = pressAt && gap < 0.1 ? gap : 0.016;
  pressAt = now;
  if (!S.graph?.nodes.length) return;
  // biggest companies first, so smaller shapes lie on top of them where they overlap; but the companies of
  // whatever you're looking at (the hovered film or person, else the isolated one) go on top of everything
  const t = preview() ?? S.held[S.held.length - 1] ?? null;
  const c = isoCenter();
  const films: FilmNode[] = t
    ? t.type === "film" ? [t.n] : t.line.films
    : c?.type === "film" ? [S.graph.byFilm.get(c.id)].filter(Boolean) as FilmNode[] : c?.type === "line" ? S.graph.byPerson.get(c.key)?.films ?? [] : [];
  const mine = new Set(films.map((n) => studioOf.get(n.m.id)).filter(Boolean));
  const shapes = [...studioShapes()].sort((a, b) => +mine.has(a.studio) - +mine.has(b.studio) || +(a.studio === S.studioHover) - +(b.studio === S.studioHover) || b.size - a.size);
  drawnStudios = shapes;
  const focusCo = S.studioPinned ?? S.studioHover;
  for (const st of new Set(shapes.map((sh) => sh.studio)))
    zoneVis.set(st, easeToward(zoneVis.get(st) ?? 1, !focusCo || st === focusCo ? 1 : 0));
  const vis = (st: string) => zoneVis.get(st) ?? 1;
  const s = S.transform.k / refK();
  const big = new Path2D();
  big.rect(-1e6, -1e6, 2e6, 2e6);
  ctx.save();
  ctx.translate(S.transform.x, S.transform.y);
  ctx.scale(s, s);
  for (const sh of shapes) {
    const v = vis(sh.studio);
    if (v <= 0.01) continue;
    // the cut-out: off-white, with an inner shadow (clip to the shape, then fill everything outside it with a
    // shadow that falls inward). Each shape is drawn whole, covering whatever it overlaps.
    ctx.globalAlpha = v;
    ctx.fillStyle = colors.cutout;
    ctx.fill(sh.path);
    ctx.save();
    ctx.clip(sh.path);
    const rim = new Path2D(big);
    rim.addPath(sh.path);
    // a faint inner shadow; the hovered or clicked zone's deeper and wider, as if pressed in (eased, see pressOf)
    const p = pressOf(sh.studio, sh.studio === S.studioHover || sh.studio === S.studioPinned);
    ctx.shadowColor = colors.shadow;
    ctx.shadowBlur = lerp(5, 9, p);
    ctx.shadowOffsetX = lerp(1, 2, p);
    ctx.shadowOffsetY = lerp(1.5, 3, p);
    ctx.fillStyle = colors.bg;
    ctx.globalAlpha = lerp(0.5, 0.85, p) * v;
    ctx.fill(rim, "evenodd");
    ctx.globalAlpha = 1;
    ctx.restore();
  }
  ctx.globalAlpha = 1;
  ctx.restore();

  // labels: gray capitals set along an outline a little outside the shape, near the run that made it. Laid out
  // in reference space, so they scale with the shapes as you zoom. One per company nearby.
  const FONT = PRINT_SIZE, SPACE = PRINT_SPACING; // reference px
  ctx.save();
  ctx.translate(S.transform.x, S.transform.y);
  ctx.scale(s, s);
  if (printStyle(FONT, s) <= 0.01) shapes.length = 0;
  ctx.font = `500 ${FONT}px ${fonts.display}`;
  ctx.globalAlpha *= studioNamesAlpha(); // (fading out while a company's large name fades in: see drawStudioTitle)
  const nameAlpha = ctx.globalAlpha;
  const titled = nameAlpha <= 0.01;
  const placed: { x: number; y: number; studio: string }[] = [];
  const vx0 = -S.transform.x / s, vy0 = -S.transform.y / s, vx1 = (S.W - S.transform.x) / s, vy1 = (S.H - S.transform.y) / s; // view, in reference px
  for (const sh of titled ? [] : shapes) {
    if (vis(sh.studio) <= 0.01) continue;
    ctx.globalAlpha = nameAlpha * vis(sh.studio); // (fading with its zones)
    const text = studioLabel(sh.studio).toUpperCase();
    const widths = [...text].map((ch) => ctx.measureText(ch).width + SPACE);
    const w = widths.reduce((a, b) => a + b, 0) - SPACE;
    const done = new Set<number>(); // pieces of this shape already labeled
    for (const lb of sh.labels) {
      // one label per piece: its longest run that has room (labels are sorted longest first)
      if (lb.piece >= 0 && done.has(lb.piece)) continue;
      const nx = Math.sin(lb.angle), ny = -Math.cos(lb.angle);
      // where the run's line leaves the shape (upward)
      const px = lb.x + nx * lb.edge, py = lb.y + ny * lb.edge;
      if (px < vx0 - w || px > vx1 + w || py < vy0 - 30 || py > vy1 + 30) continue;
      if (placed.some((p) => Math.hypot(p.x - px, p.y - py) < 25)) continue;
      // straight along the run's line, just outside the shape: for pieces too small to set the name around
      const straight = () => {
        const off = lb.edge + 6 + FONT / 2;
        ctx.save();
        ctx.translate(lb.x + nx * off, lb.y + ny * off);
        ctx.rotate(lb.angle);
        let d = -w / 2;
        for (let k = 0; k < text.length; k++) {
          ctx.fillText(text[k], d + (widths[k] - SPACE) / 2, 0);
          d += widths[k];
        }
        ctx.restore();
      };
      const mark = () => {
        placed.push({ x: px, y: py, studio: sh.studio });
        if (lb.piece >= 0) done.add(lb.piece);
      };
      const ring = lb.ring >= 0 ? sh.outline[lb.ring] : null;
      if (!ring || ring.length < 5) {
        straight();
        mark();
        continue;
      }
      // the nearest point on the outline
      let at = 0, bestD = Infinity;
      ring.forEach(([x, y], i) => {
        const d = (x - px) ** 2 + (y - py) ** 2;
        if (d < bestD) (bestD = d), (at = i);
      });
      const pts = ring as [number, number][];
      const n = pts.length - 1; // d3 rings repeat the first point at the end
      if (n < 3) continue;
      // arc length along the (closed) ring
      const cum = [0];
      for (let i = 1; i <= n; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      const L = cum[n];
      if (w > L * 0.6) {
        // would wrap most of the way round: set it straight instead
        straight();
        mark();
        continue;
      }
      const pointAt = (d: number) => {
        d = ((d % L) + L) % L;
        const i = Math.min(Math.max(d3.bisectRight(cum, d) - 1, 0), n - 1);
        const t = (d - cum[i]) / (cum[i + 1] - cum[i] || 1);
        return [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t] as [number, number];
      };
      // read left to right: walk the ring whichever way heads right at the label's middle
      const c0 = cum[at];
      const dir = pointAt(c0 + 4)[0] - pointAt(c0 - 4)[0] >= 0 ? 1 : -1;
      mark();
      let d = c0 - (dir * w) / 2;
      for (let k = 0; k < text.length; k++) {
        const mid = d + (dir * (widths[k] - SPACE)) / 2;
        const [x, y] = pointAt(mid);
        const [x1, y1] = pointAt(mid - dir * 4), [x2, y2] = pointAt(mid + dir * 4);
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(Math.atan2(y2 - y1, x2 - x1));
        ctx.fillText(text[k], 0, 0);
        ctx.restore();
        d += dir * widths[k];
      }
    }
  }
  ctx.restore();
  ctx.letterSpacing = "0px";
}

/**
 * A clicked distributor's zone: its name large on the background, like a region on an old map: widely spaced
 * capitals along a gentle arc beside its films. Printed on the background like the zones: placed once, when it's
 * clicked (where it can be seen then: see placeStudioName), it then pans and zooms with everything else.
 */
const activeStudio = () => S.studioPinned;
/** How visible each company's large name is (0-1), eased like the zones' press (see pressOf). */
const titleFade = new Map<string, number>();
/** Where each company's large name is printed, in the graph's own coordinates: the arc's apex (wx, wy), which way
 *  it bows, and its width and type size in background units (kept until it has faded out). */
type TitleSpot = { wx: number; wy: number; top: boolean; arc: number; size: number };
const titleSpot = new Map<string, TitleSpot>();

export function drawStudioTitle() {
  const active = activeStudio();
  if (active && !titleFade.has(active)) titleFade.set(active, 0);
  for (const [name, f] of titleFade) {
    const next = easeToward(f, name === active ? 1 : 0);
    if (next <= 0 && name !== active) {
      titleFade.delete(name);
      titleSpot.delete(name);
      continue;
    }
    titleFade.set(name, next);
    drawStudioName(name, next);
  }
}


/** How faded the zones' own names are: they give way to a large name while one shows. */
const studioNamesAlpha = () => 1 - Math.max(0, ...titleFade.values());

/** The letters of a large name set along an arc: its apex at (ax, ay) on screen, `arc` wide, bowed up (`top`,
 *  arched over what's below it) or down (cupped under what's above), each letter's center and rotation. */
function arcLetters(chars: string[], ax: number, ay: number, arc: number, size: number, top: boolean, z = S.transform.k / refK()) {
  const R = Math.max(300 * z, arc * 1.2); // a large circle: a gentle bow
  const cy = top ? ay + R : ay - R;
  const span = arc / R;
  const n = chars.length;
  const step = n > 1 ? (span - size / R) / (n - 1) : 0;
  // evenly spaced, left to right (tops away from the circle's center above, toward it below)
  return chars.map((ch, k) => {
    const off = n > 1 ? -span / 2 + size / R / 2 + k * step : 0;
    const a = top ? -Math.PI / 2 + off : Math.PI / 2 - off;
    return { ch, x: ax + R * Math.cos(a), y: cy + R * Math.sin(a), rot: top ? a + Math.PI / 2 : a - Math.PI / 2 };
  });
}

/**
 * Where a company's large name is printed, decided once, when it's clicked, for the view of the whole graph (so
 * it reads there, whatever the zoom when it's clicked), by three rules:
 *  - size: 30px in that view (smaller only if it wouldn't fit across it)
 *  - across: centered over its films, moved in only as far as it takes to keep the whole arc in that view
 *  - up and down: arched just above every film under the arc (anyone's, so it's clear of the graph); if that
 *    would leave the view, cupped just below them; if neither fits, as near as it can be while staying in it
 * ("in the view": clear of the panels too.)
 */
function placeStudioName(chars: string[], films: FilmNode[]): TitleSpot {
  const v = S.homeView ?? S.transform;
  const z = v.k / refK();
  const at = (n: FilmNode) => [v.x + v.k * n.x!, v.y + v.k * S.aspect * n.y] as [number, number];
  const ins = panelInsets();
  const x0 = ins.l + 12, x1 = S.W - ins.r - 12, y0 = AXIS_H + ins.t + 12, y1 = S.H - ins.b - 12;
  const pts = films.map(at);
  const fx0 = d3.min(pts, (p) => p[0])!, fx1 = d3.max(pts, (p) => p[0])!;
  const size = Math.min(30, (x1 - x0) / (chars.length * 1.5));
  const arc = Math.min(x1 - x0 - size, Math.max((fx1 - fx0) * 0.75, chars.length * size * 1.4));
  const ax = Math.min(Math.max((fx0 + fx1) / 2, x0 + arc / 2), x1 - arc / 2);
  // every film under the arc, anyone's
  const near = S.graph.nodes.map(at).filter(([x]) => Math.abs(x - ax) <= arc / 2 + size);
  const gap = size * 0.6 + 8; // (clear of the films and the knockouts around them)
  // how far an arc with its apex at ay reaches beyond the view's room (0: it fits)
  const over = (ay: number, top: boolean) => {
    const ls = arcLetters(chars, ax, ay, arc, size, top, z);
    return Math.max(0, y0 + size / 2 - d3.min(ls, (l) => l.y)!) + Math.max(0, d3.max(ls, (l) => l.y)! - (y1 - size / 2));
  };
  // (the arc falls away from its apex toward its ends: each film is cleared where the arc passes it)
  const R = Math.max(300 * z, arc * 1.2); // (as in arcLetters)
  const fall = (x: number) => R - Math.sqrt(Math.max(0, R * R - (x - ax) ** 2));
  const above = d3.min(near, ([x, y]) => y - gap - fall(x)) ?? d3.min(pts, (p) => p[1])! - gap;
  const below = d3.max(near, ([x, y]) => y + gap + fall(x)) ?? d3.max(pts, (p) => p[1])! + gap;
  let top = true, ay = above;
  if (over(above, true) > 0) {
    if (over(below, false) === 0) (top = false), (ay = below);
    else {
      // neither fits: whichever side needs the shorter move, moved back into the view
      top = over(above, true) <= over(below, false);
      ay = top ? above : below;
      const ls = arcLetters(chars, ax, ay, arc, size, top, z);
      const lo = d3.min(ls, (l) => l.y)!, hi = d3.max(ls, (l) => l.y)!;
      ay += Math.max(0, y0 + size / 2 - lo) - Math.max(0, hi - (y1 - size / 2));
    }
  }
  return { wx: (ax - v.x) / v.k, wy: (ay - v.y) / (v.k * S.aspect), top, arc: arc / z, size: size / z };
}

function drawStudioName(name: string, fade: number) {
  if (!S.graph?.nodes.length || fade <= 0.01) return;
  const chars = [...studioLabel(name).toUpperCase()];
  let spot = titleSpot.get(name);
  if (!spot) {
    const films = S.graph.nodes.filter((n) => studioOf.get(n.m.id) === name);
    if (!films.length) return;
    titleSpot.set(name, (spot = placeStudioName(chars, films)));
  }
  // printed on the background: from here on it moves and scales only with the view, like the zones
  const z = S.transform.k / refK();
  const size = spot.size * z;
  ctx.save();
  // the same ink as the zones' own names (see printStyle), only larger
  ctx.font = `500 ${size}px ${fonts.display}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = colors.muted;
  ctx.globalAlpha = 0.3 * fade;
  ctx.shadowColor = colors.muted;
  ctx.shadowBlur = size / PRINT_SIZE;
  for (const l of arcLetters(chars, S.transform.x + S.transform.k * spot.wx, S.transform.y + S.transform.k * S.aspect * spot.wy, spot.arc * z, size, spot.top)) {
    if (l.ch === " ") continue;
    ctx.save();
    ctx.translate(l.x, l.y);
    ctx.rotate(l.rot);
    ctx.fillText(l.ch, 0, 0);
    ctx.restore();
  }
  ctx.restore();
}

/**
 * Year marks behind the graph: at the start of each year (where there's room), a faint vertical line that shows
 * only near the timelines it crosses: a short stretch either side of each crossing, merged where crossings are
 * close and broken where there are large gaps. Labeled years carry the number at the top and bottom ends.
 */
export function drawYearGrid() {
  if (!S.graph) return;
  // printed on the background: lengths and type are in the same reference units as the company shapes, so the
  // marks scale as you zoom
  const z = S.transform.k / refK();
  const EXT = 26 * z; // how far a year line reaches either side of a timeline it crosses
  const MERGE = 14 * z; // stretches closer than this join up
  /** The stretches of a vertical line at x that lie near timelines. */
  const stretches = (x: number) => {
    const ys: number[] = [];
    for (const l of S.graph!.lines) {
      const c = screenCurve(l);
      const m = c.xs.length;
      if (m < 2 || x < c.xs[0] || x > c.xs[m - 1]) continue;
      ys.push(evalAt(c.xs, c.ys, c.ms, x));
    }
    ys.sort((a, b) => a - b);
    const out: [number, number][] = [];
    for (const y of ys) {
      const last = out[out.length - 1];
      if (last && y - EXT <= last[1] + MERGE) last[1] = y + EXT;
      else out.push([y - EXT, y + EXT]);
    }
    return out;
  };

  // year numbers stay readable however far out you zoom (never below 8px), growing as you zoom in
  const FONT = Math.max(8, PRINT_SIZE * z);
  const SP = Math.max(1.5, PRINT_SPACING * z);
  // a line at the start of every year, at any zoom (only years closer than 2px collapse)
  const yearX = new Map<number, number>();
  let last = -Infinity;
  for (const y of S.years) {
    const x = sxw(y.x0);
    if (x < -20 || x > S.W + 20 || x - last < 2) continue;
    last = x;
    yearX.set(y.year, x);
  }
  const spans = new Map<number, [number, number][]>();
  for (const [year, x] of yearX) {
    const st = stretches(x);
    if (st.length) spans.set(year, st);
  }
  // numbers wherever there's room for them: decades first, then fives, then the rest
  const placed = new Set<number>();
  const room = FONT * 1.4 + SP * 2 + 6;
  for (const rank of [10, 5, 1])
    for (const [year, x] of yearX) {
      if (year % rank !== 0 || !spans.has(year) || placed.has(year)) continue;
      if ([...placed].some((p) => Math.abs(yearX.get(p)! - x) < room)) continue;
      placed.add(year);
    }
  // slightly thick and blurred, so a line looks the same wherever it falls between pixels
  ctx.strokeStyle = colors.grid;
  ctx.lineWidth = Math.max(0.6, 0.8 * z);
  ctx.shadowColor = colors.grid;
  ctx.shadowBlur = 1.2 * Math.max(1, z);
  for (const [year, st] of spans) {
    const x = yearX.get(year)!;
    ctx.globalAlpha = 0.5;
    ctx.beginPath();
    for (const [a, b] of st) {
      ctx.moveTo(x, a);
      ctx.lineTo(x, b);
    }
    ctx.stroke();
  }
  // the numbers: printed like the company names, in the year lines' own color
  if (printStyle(FONT, z, colors.grid, 1, false) > 0.01) {
    ctx.letterSpacing = `${SP}px`;
    for (const year of placed) {
      const x = yearX.get(year)!, st = spans.get(year)!;
      const label = String(year % 100).padStart(2, "0"); // just the last two digits
      // above and below every stretch of the line; where two stretches are too close for both, one number sits
      // in the middle of the gap between them
      const at: number[] = [st[0][0] - FONT * 0.9];
      for (let i = 1; i < st.length; i++) {
        const a = st[i - 1][1], b = st[i][0];
        if (b - a < FONT * 3.2) at.push((a + b) / 2);
        else at.push(a + FONT * 0.9, b - FONT * 0.9);
      }
      at.push(st[st.length - 1][1] + FONT * 0.9);
      for (const y of at) ctx.fillText(label, x + SP / 2, y); // (centered: offset the trailing spacing)
    }
    ctx.letterSpacing = "0px";
  }
  noGlow();
  ctx.globalAlpha = 1;
}

export function haloText(s: string, x: number, y: number, color: string) {
  ctx.lineWidth = 3;
  ctx.strokeStyle = colors.bg;
  ctx.strokeText(s, x, y);
  ctx.fillStyle = color;
  ctx.fillText(s, x, y);
}

