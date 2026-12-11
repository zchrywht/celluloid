// The layout: films placed by release date along x, and solved along y by a small physics simulation.
import * as d3 from "d3";
import type { FilmNode, Line, Link } from "./graph";
import { evalAt, tangents } from "./curve";
import type { Movie } from "./types";
import { S, settings } from "./base";
import { requestDraw } from "./draw";
import { fitAll, isolate } from "./view";
import { isoCenter } from "./nav";
// ---------- physics ----------
// Films are the physical objects; x is solved once per layout (see startSimulation) and then fixed, so only y
// moves. Each film is a small vertical bundle with one connection point per person on it, so lines pass
// through a shared film side by side instead of piling onto one point.

/** How far apart unrelated films push (world units). Up to the old maximum the slider sets strength; beyond
 *  that it extends reach instead, so high settings spread things out without kicking films hard. */
export const reach = () => 80 + Math.max(0, settings.repulsion - 40) * 2;
const MAX_STEP = 12; // the most a film can move per tick (world units), so nothing can explode
const REPEL_EASE = 4; // world units over which repulsion fades out as two films come level

/** film -> (person -> vertical offset of their connection point from the film's center) */
export let slots = new Map<FilmNode, Map<Line, number>>();
/** Where orderSlots wants each offset; slots ease toward it a little each tick, so a reordered bundle slides
 *  into its new arrangement instead of jumping (which jolted every line through it). */
let slotTarget = new Map<FilmNode, Map<Line, number>>();
/** line -> (film -> index among the line's key films), for finding a film's neighbors on a line */
let linePos = new Map<Line, Map<FilmNode, number>>();

/**
 * Only a line's key films take part in the physics: its first and last films and every film it shares with
 * another line. Films in between are inactive: they're placed on the line's curve at their date each tick and
 * push on nothing, which keeps lines simple.
 */
export let keyFilms = new Map<Line, FilmNode[]>();
let activeFilms: FilmNode[] = [];
/** Lone films promoted to path points: the only film between two key films on a line (see computeKeyFilms). */
let promoted = new Set<FilmNode>();
export const isKey = (n: FilmNode, l: Line) =>
  n.lines.length > 1 || n === l.films[0] || n === l.films[l.films.length - 1] || promoted.has(n);

/**
 * Hidden control points: wherever a line runs between two key films with two or more inactive films in
 * between, a control point sits midway (in x). (A single film in between is promoted to a key film instead.) It's pulled by stiffness and pushed by repulsion like a film,
 * and the line's curve passes through it, so long stretches can bend out of the way of other lines without
 * bringing back a kink at every film.
 */
export type Control = FilmNode & { ctrlOf: [FilmNode, FilmNode] };
/** line -> the points its curve passes through: key films and controls, in order */
export let pathPts = new Map<Line, FilmNode[]>();
/** line -> each path point's connection-point offset (pathPts order; 0 for controls), kept in step with slots
 *  so the forces read a number instead of looking it up in two maps (see syncPathOff) */
let pathOff = new Map<Line, Float64Array>();
type PathLink = Link & { off: Float64Array; i: number }; // (the link from path point i - 1 to point i)
const isControl = (n: FilmNode): n is Control => "ctrlOf" in n;

function computeKeyFilms() {
  // where exactly one film lies between two key films, that film itself is the line's control point there
  // (simulated like a key film) instead of a hidden midpoint, so the curve bends at a real film
  promoted = new Set();
  for (const l of S.graph.lines) {
    const k = l.films.filter((n) => isKey(n, l));
    for (let i = 1; i < k.length; i++) {
      const a = linePos0(l, k[i - 1]), b = linePos0(l, k[i]);
      if (b - a === 2) promoted.add(l.films[a + 1]);
    }
  }
  keyFilms = new Map(S.graph.lines.map((l) => [l, l.films.filter((n) => isKey(n, l))]));
  activeFilms = S.graph.nodes.filter((n) => n.lines.some((l) => isKey(n, l)));
  S.controls = [];
  pathPts = new Map();
  for (const l of S.graph.lines) {
    const k = keyFilms.get(l)!;
    const pts: FilmNode[] = [k[0]];
    for (let i = 1; i < k.length; i++) {
      const a = k[i - 1], b = k[i];
      const between = linePos0(l, b) - linePos0(l, a) > 1;
      if (between) {
        const c = { m: null as unknown as Movie, t: (a.t + b.t) / 2, year: a.year, y: (a.y + b.y) / 2, vy: 0, lines: [l], ctrlOf: [a, b] } as Control;
        S.controls.push(c);
        pts.push(c);
      }
      pts.push(b);
    }
    pathPts.set(l, pts);
  }
}
/** index of a film in a line's full filmography */
const linePos0 = (l: Line, n: FilmNode) => l.films.indexOf(n);
/** Keep each control point midway (in x) between its two key films. */
function placeControlsX() {
  for (const c of S.controls) c.fx = c.x = (c.ctrlOf[0].x! + c.ctrlOf[1].x!) / 2;
}

/** Links between consecutive points on each line's path (what stiffness acts on). */
function keyLinks(): PathLink[] {
  const out: PathLink[] = [];
  const w = (line: Line, n: FilmNode) => (isControl(n) ? undefined : line.weights.get(n.m.id));
  for (const [line, f] of pathPts)
    for (let i = 1; i < f.length; i++) {
      const a = f[i - 1], b = f[i];
      // a control shares the weight of the key films on either side of it
      const wa = w(line, a) ?? w(line, b) ?? 1, wb = w(line, b) ?? w(line, a) ?? 1;
      out.push({ a, b, line, gapYears: (b.t - a.t) / 3.156e10, weight: (wa + wb) / 2, off: pathOff.get(line)!, i });
    }
  return out;
}

/** Put each inactive film on its line's curve (world coordinates). */
function placeInactive() {
  for (const l of S.graph.lines) {
    const k = pathPts.get(l)!;
    if (keyFilms.get(l)!.length === l.films.length) continue;
    const xs = k.map((n) => n.x!), ys = k.map((n) => py(n, l));
    const ms = tangents(xs, ys);
    for (const n of l.films) if (!isKey(n, l)) n.y = evalAt(xs, ys, ms, n.x!);
  }
}

export const off = (n: FilmNode, l: Line) => (slots.get(n)?.get(l) ?? 0) * S.slotW;
/** Half the height of a film's bundle. */
const half = (n: FilmNode) => ((n.lines.length - 1) * S.slotW) / 2;
/** World y where line l passes through film n. */
export const py = (n: FilmNode, l: Line) => n.y + off(n, l);

/**
 * Order each film's connection points by where each person's line arrives from and continues to, so lines
 * don't cross inside the bundle. Re-run periodically while the layout settles. `immediate` puts the points
 * straight there (before the layout is shown); otherwise they ease there (see easeSlots).
 */
function orderSlots(immediate = false) {
  for (const n of S.graph.nodes) {
    if (n.lines.length < 2) continue;
    const key = (l: Line) => {
      const f = pathPts.get(l)!;
      const i = linePos.get(l)!.get(n)!;
      const nb: number[] = [];
      if (i > 0) nb.push(py(f[i - 1], l));
      if (i < f.length - 1) nb.push(py(f[i + 1], l));
      return nb.length ? nb.reduce((a, b) => a + b, 0) / nb.length : n.y;
    };
    const order = [...n.lines].map((l) => ({ l, k: key(l) })).sort((a, b) => a.k - b.k || a.l.key.localeCompare(b.l.key));
    const m = new Map<Line, number>();
    order.forEach(({ l }, i) => m.set(l, i - (order.length - 1) / 2));
    slotTarget.set(n, m);
    if (immediate || !slots.has(n)) slots.set(n, new Map(m));
  }
  syncPathOff();
}
/** Move each connection point a step toward its place in its film's order. */
function easeSlots() {
  const STEP = 0.2;
  let moved = false;
  for (const [n, target] of slotTarget) {
    const cur = slots.get(n)!;
    for (const [l, t] of target) {
      const v = cur.get(l)!;
      if (v !== t) {
        cur.set(l, Math.abs(t - v) <= STEP ? t : v + Math.sign(t - v) * STEP);
        moved = true;
      }
    }
  }
  if (moved) syncPathOff();
}
/** Copy the slots' offsets into pathOff (after they change). */
export function syncPathOff() {
  for (const [l, f] of pathPts) {
    const o = pathOff.get(l);
    if (o) for (let i = 0; i < f.length; i++) o[i] = off(f[i], l);
  }
}

/** The person whose graph it is, if it's a person's: their wire is stiffer than everyone else's (both parts of
 *  stiffness pull SUBJECT_STIFF times as hard), so their career is easy to follow. */
const SUBJECT_STIFF = 3;
function subjectLine(): Line | undefined {
  const c = isoCenter();
  return c?.type === "line" ? S.graph.byPerson.get(c.key) : undefined;
}
const wireStiffness = (l: Line, subj: Line | undefined) => (l === subj ? SUBJECT_STIFF : 1);

/** Stiffness, part 1: pulls each person's consecutive connection points toward the same height. */
function tensionForce() {
  let links: PathLink[] = [];
  const force = (alpha: number) => {
    const subj = subjectLine();
    for (const l of links) {
      // long gaps pull less
      const k = Math.min(0.5, ((settings.tension / 100) * l.weight * wireStiffness(l.line, subj) * alpha) / (1 + l.gapYears / 10));
      const dy = (l.b.y + l.off[l.i] - (l.a.y + l.off[l.i - 1])) * k * 0.5;
      l.a.vy! += dy;
      l.b.vy! -= dy;
    }
  };
  force.links = (ls: PathLink[]) => ((links = ls), force);
  return force;
}
const tension = tensionForce();

let byX: FilmNode[] = []; // films sorted by x

/** film -> the films (and controls) it shares a person with, for the simulation's films (see repelForce) */
let sharing = new Map<FilmNode, Set<FilmNode>>();

/**
 * Films that share no one push each other apart, vertically only (x is fixed, so a diagonal push would mostly
 * be wasted), measured between the edges of their bundles. Films that share a person never push, so stiffness
 * can straighten their lines.
 */
function repelForce() {
  const force = (alpha: number) => {
    const k = Math.min(settings.repulsion, 40) / 40;
    if (!k) return;
    const R = reach();
    for (let i = 0; i < byX.length; i++) {
      const a = byX[i];
      for (let j = i + 1; j < byX.length; j++) {
        const b = byX[j];
        const dx = b.x! - a.x!;
        if (dx >= R) break;
        let dy = b.y - a.y;
        const d = Math.hypot(dx, Math.max(0, Math.abs(dy) - half(a) - half(b)));
        if (d >= R || sharing.get(a)!.has(b)) continue;
        // (exactly level: a fixed tie-break, not a random kick)
        if (Math.abs(dy) < 1e-3) dy = (a.index ?? 0) < (b.index ?? 0) ? 1e-3 : -1e-3;
        // full strength once they're a few units apart, fading to nothing as they come level, so two films
        // passing each other don't get a full-strength shove that reverses the moment they cross
        const f = 3 * k * alpha * (1 - d / R) * Math.sign(dy) * Math.min(1, Math.abs(dy) / REPEL_EASE);
        a.vy! -= f;
        b.vy! += f;
      }
    }
  };
  force.initialize = (ns: FilmNode[]) => {
    byX = [...ns].sort((a, b) => a.x! - b.x!);
    const onLine = new Map<Line, FilmNode[]>();
    for (const n of ns) for (const l of n.lines) (onLine.get(l) ?? onLine.set(l, []).get(l)!).push(n);
    sharing = new Map(ns.map((n) => [n, new Set<FilmNode>()]));
    for (const group of onLine.values()) for (const a of group) for (const b of group) if (a !== b) sharing.get(a)!.add(b);
  };
  return force;
}

/** Stiffness, part 2: each connection point is nudged onto the straight path between its neighbors on the line. */
function straightForce() {
  return (alpha: number) => {
    const s = 0.3 + (settings.straightness / 100) * 0.9; // (the gauge's 0-100: from 0.3 to 1.2)
    const subj = subjectLine();
    for (const [l, f] of pathPts) {
      const o = pathOff.get(l)!, w = s * wireStiffness(l, subj);
      for (let i = 1; i < f.length - 1; i++) {
        const a = f[i - 1], b = f[i], c = f[i + 1];
        const span = c.x! - a.x!;
        const wa = span > 1e-6 ? (c.x! - b.x!) / span : 0.5;
        const d = (wa * (a.y + o[i - 1]) + (1 - wa) * (c.y + o[i + 1]) - (b.y + o[i])) * w * alpha * 0.5;
        b.vy! += d;
        a.vy! -= d * wa;
        c.vy! -= d * (1 - wa);
      }
    }
  };
}

/**
 * Keeps separate clusters from drifting apart (which made the fit squash everything flat). It shifts each
 * connected cluster as a whole, gently, so it never bends a line.
 */
let components: FilmNode[][] = [];
function computeComponents() {
  const parent = new Map<FilmNode, FilmNode>();
  const find = (n: FilmNode): FilmNode => {
    let p = parent.get(n) ?? n;
    if (p !== n) parent.set(n, (p = find(p)));
    return p;
  };
  for (const l of S.graph.lines) for (let i = 1; i < l.films.length; i++) parent.set(find(l.films[i]), find(l.films[0]));
  const groups = new Map<FilmNode, FilmNode[]>();
  for (const n of S.graph.nodes) {
    const r = find(n);
    const g = groups.get(r);
    g ? g.push(n) : groups.set(r, [n]);
  }
  components = [...groups.values()];
}
function centerForce() {
  const GAP = 110; // world units kept between separate clusters that share years
  return (alpha: number) => {
    if (components.length < 2) return; // a single cluster has nothing to drift away from
    // each cluster's extent (active films only)
    const ext = components.map((c) => {
      let lo = Infinity, hi = -Infinity, x0 = Infinity, x1 = -Infinity, mean = 0;
      for (const n of c) {
        lo = Math.min(lo, n.y - half(n));
        hi = Math.max(hi, n.y + half(n));
        x0 = Math.min(x0, n.x!);
        x1 = Math.max(x1, n.x!);
        mean += n.y;
      }
      return { lo, hi, x0, x1, mean: mean / c.length, push: 0 };
    });
    // clusters covering the same years must not overlap vertically: push each pair apart to a small gap
    for (let i = 0; i < ext.length; i++)
      for (let j = i + 1; j < ext.length; j++) {
        const a = ext[i], b = ext[j];
        if (a.x1 < b.x0 - GAP || b.x1 < a.x0 - GAP) continue; // different years: they can share a height
        const overlap = Math.min(a.hi, b.hi) - Math.max(a.lo, b.lo) + GAP;
        if (overlap <= 0) continue;
        const dir = a.mean <= b.mean ? -1 : 1; // a goes up if it's already above b
        a.push += (dir * overlap) / 2;
        b.push -= (dir * overlap) / 2;
      }
    components.forEach((c, k) => {
      // pulled gently toward the middle (so clusters don't drift apart), pushed apart where they overlap
      const shift = (-ext[k].mean * 0.02 + ext[k].push * 0.07) * alpha; // (gently: much harder made pairs bounce)
      for (const n of c) n.vy! += shift;
    });
  };
}

export const PRESETTLE = new URLSearchParams(location.search).has("presettle");
const EARLY_FIT_TICKS = 40; // frames after a layout starts before its one zoom-to-fit
let finalFitDone = false;
let startTick = 0;
let xOrder: FilmNode[] = []; // films in release order, for the horizontal layout

/** World width of a year. */
const YEAR_W = 24;
/** Place every film at its release date (x is fixed from then on) and lay out the years for the axis: every year
 *  from Jan 1, whether or not it has films. */
function applyLayoutX() {
  S.years = [];
  S.worldW = 1;
  if (xOrder.length) {
    const t0 = xOrder[0].t;
    const xAt = (t: number) => ((t - t0) / 3.156e10) * YEAR_W;
    // (films released the same day sit a sliver apart, so a line from one to the other is a steep curve rather than
    // a vertical jump with a corner at each end)
    // (films released the same day sit a sliver apart, so a line from one to the other is a steep curve rather than
    // a vertical jump with a corner at each end)
    let prev: FilmNode | null = null;
    for (const n of xOrder) {
      n.fx = n.x = prev && prev.t === n.t ? prev.x! + 1 : xAt(n.t); // (only the same day: nothing else shifts)
      prev = n;
    }
    const first = xOrder[0].year - 1, last = xOrder[xOrder.length - 1].year + 1;
    for (let y = first; y <= last; y++) {
      const a = xAt(Date.UTC(y, 0, 1)), b = xAt(Date.UTC(y + 1, 0, 1));
      S.years.push({ year: y, x0: a, w: b - a });
    }
    S.worldW = Math.max(1, xAt(xOrder[xOrder.length - 1].t));
  }
  placeControlsX();
  byX.sort((a, b) => a.x! - b.x!);
}

/**
 * Lay out the current graph: x is each film's date, fixed; y is simulated. A new layout first runs a quick
 * unseen solve (so the first frame isn't the random start); with `prevY` (heights from an earlier layout of
 * these films) it carries on from those instead.
 */
export function startSimulation(prevY: Map<string, number>, alpha?: number) {
  finalFitDone = false;
  startTick = ticks;
  S.labelPlan = null;
  const seed = new Map<FilmNode, number>();
  for (const l of [...S.graph.lines].sort((a, b) => a.films.length - b.films.length)) {
    const y = (Math.random() - 0.5) * 600; // the most prolific people are seeded last, so their films start together
    for (const n of l.films) seed.set(n, y);
  }
  for (const n of S.graph.nodes) {
    n.y = prevY.get(n.m.id) ?? (seed.get(n) ?? 0) + (Math.random() - 0.5) * 6;
    n.vy = 0;
  }
  // carrying on from an earlier layout (a role switched on, say): a film new to it starts at the height of the
  // nearest film (in time) it shares a line with that was already placed, not at a random height far off, which
  // the settling layout had no time to bring back (it left lines spiking out to them)
  if (prevY.size)
    for (const n of S.graph.nodes) {
      if (prevY.has(n.m.id)) continue;
      let best: FilmNode | null = null;
      for (const l of n.lines)
        for (const o of l.films)
          if (prevY.has(o.m.id) && (!best || Math.abs(o.t - n.t) < Math.abs(best.t - n.t))) best = o;
      if (best) n.y = prevY.get(best.m.id)! + (Math.random() - 0.5) * 6;
    }
  computeKeyFilms();
  linePos = new Map([...pathPts].map(([l, f]) => [l, new Map(f.map((n, i) => [n, i]))]));
  pathOff = new Map([...pathPts].map(([l, f]) => [l, new Float64Array(f.length)]));
  slots = new Map();
  xOrder = [...S.graph.nodes].sort((a, b) => a.t - b.t || a.m.title.localeCompare(b.m.title));

  S.sim?.stop();
  tension.links(keyLinks());
  computeComponents();
  const act = new Set(activeFilms);
  components = components.map((c) => c.filter((n) => act.has(n))).filter((c) => c.length);
  slotTarget = new Map();
  applyLayoutX();
  const simNodes = [...activeFilms, ...S.controls];
  S.sim = d3
    .forceSimulation(simNodes)
    .stop()
    .alpha(1)
    .alphaDecay(0.01)
    .velocityDecay(0.5)
    .force("tension", tension as unknown as d3.Force<FilmNode, undefined>)
    .force("repel", repelForce() as unknown as d3.Force<FilmNode, undefined>)
    .force("straight", straightForce() as unknown as d3.Force<FilmNode, undefined>)
    .force("center", centerForce() as unknown as d3.Force<FilmNode, undefined>)
    // last: cap each film's step so a strong push can't make the layout overshoot and oscillate
    .force("clamp", (() => {
      for (const n of simNodes) n.vy = Math.max(-MAX_STEP, Math.min(MAX_STEP, n.vy!));
    }) as unknown as d3.Force<FilmNode, undefined>);
  orderSlots(true);
  // a new layout, or one most of whose films weren't in the last (e.g. a different view): an unseen warm-up first
  const known = S.graph.nodes.filter((n) => prevY.has(n.m.id)).length;
  const fresh = known < S.graph.nodes.length / 2;
  if (fresh)
    for (let i = 0; i < 150; i++) {
      S.sim.tick();
      if (i % 25 === 0) orderSlots(true);
    }
  placeInactive();
  orderSlots(true);
  quietTicks = 0;
  // (after the unseen solve it carries on from where that left off, rather than being kicked back to full heat)
  S.sim
    .alpha(!fresh ? (alpha ?? 0.5) : Math.min(alpha ?? 0.8, Math.max(0.3, S.sim.alpha())))
    .on("tick", onTick)
    .on("end", () => {
      requestDraw(); // (a last frame for the settled layout: the companies' zones are traced again for it)
      if (S.frameOnSettle && S.held.length) {
        S.frameOnSettle = false;
        isolate(S.held[0]);
      } else if (!S.userMoved && !finalFitDone) {
        finalFitDone = true;
        fitAll(350);
      }
    });
  if (PRESETTLE) {
    for (let i = 0; i < 600 && S.sim.alpha() > S.sim.alphaMin(); i++) {
      S.sim.tick();
      if (i % 20 === 0) orderSlots(true);
      if (settled()) break;
    }
    placeInactive();
    fitAll();
  } else S.sim.restart();
  onTick();
}

export function rebuildQuadtree() {
  S.quadDirty = false;
  S.quadtree = d3
    .quadtree<FilmNode>()
    .x((n) => n.x!)
    .y((n) => n.y * S.aspect)
    .addAll(S.graph.nodes);
}

/**
 * Whether the layout has come to rest: no film has moved more than SETTLE_PX on screen for SETTLE_TICKS ticks
 * running (judged once the view has been fitted to it). The simulation's own cooling would carry on for several
 * more seconds of invisible motion, redrawing every frame with the labels held; this ends it there (alpha 0: the
 * next step stops it).
 */
const SETTLE_PX = 0.1, SETTLE_TICKS = 20;
let quietTicks = 0;
function settled(): boolean {
  if (!S.sim) return false;
  let mx = 0;
  for (const n of S.sim.nodes()) mx = Math.max(mx, Math.abs(n.vy ?? 0));
  const fitted = PRESETTLE || ticks - startTick >= EARLY_FIT_TICKS;
  quietTicks = fitted && mx * S.transform.k * S.aspect < SETTLE_PX ? quietTicks + 1 : 0;
  if (quietTicks < SETTLE_TICKS) return false;
  S.sim.alpha(0);
  return true;
}

let ticks = 0;
function onTick() {
  if (++ticks % 20 === 0 && S.sim && S.sim.alpha() > 0.3) orderSlots(); // stop reshuffling stacks once it's settling
  easeSlots();
  settled();
  placeInactive();
  S.quadDirty = true;
  // one fit (including room for labels), shortly after the layout starts; no zooming after that
  if (!S.userMoved && !finalFitDone && ticks - startTick >= EARLY_FIT_TICKS) {
    finalFitDone = true;
    fitAll(350);
  }
  requestDraw();
}

function reheat(a = 0.35) {
  quietTicks = 0;
  S.sim?.alpha(Math.max(S.sim.alpha(), a)).restart();
}

