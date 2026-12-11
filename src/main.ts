import * as d3 from "d3";
import {
  buildGraph,
  chainLine,
  isolateGraph,
  landingGraph,
  subgraph,
  ROLE_LABEL,
  ROLE_TYPE,
  ROLES,
  type FilmNode,
  type Graph,
  type IsoCenter,
  type Kind,
  type Line,
  type Link,
  type RoleParams,
  type YearSlot,
} from "./graph";
import { evalAt, tangents, tracePath as traceCurve } from "./curve";
import type { Library, Movie } from "./types";
import { companyFamily } from "./companies";
import tips from "./tooltips.json";

// ---------- helpers ----------
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]);
const fmtDate = (t: number) =>
  new Date(t).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });

const AXIS_H = 0; // no top axis any more: years are marked behind the graph (drawYearGrid)
const STORE_KEY = "celluloid.network.v2";

/** Line styling per role. Hues alone can't separate five roles for every viewer, so each also gets a dash pattern. */
/** Draw order per role (later = on top). Lines are told apart by color alone; dashes slid around as lines moved. */
const STYLE: Record<Kind, { order: number }> = {
  actor: { order: 0 },
  producer: { order: 1 },
  casting: { order: 2 },
  vfx: { order: 3 },
  costume: { order: 4 },
  production: { order: 5 },
  composer: { order: 6 },
  editor: { order: 7 },
  cinematographer: { order: 8 },
  writer: { order: 9 },
  director: { order: 10 },
};
const DRAW_ORDER = [...ROLES].sort((a, b) => STYLE[a].order - STYLE[b].order);

const defaultRoles = (): Record<Kind, RoleParams> => ({
  // every visit (and the wordmark) starts with these four switched on
  director: { on: true, min: 3 },
  writer: { on: true, min: 3 },
  actor: { on: true, min: 3 },
  producer: { on: true, min: 5 }, // producers are numerous: only those with 5+ films
  cinematographer: { on: false, min: 3 },
  editor: { on: false, min: 3 },
  composer: { on: false, min: 3 },
  production: { on: false, min: 3 },
  costume: { on: false, min: 3 },
  casting: { on: false, min: 5 }, // casting directors too: 5+ films
  vfx: { on: false, min: 5 }, // VFX supervisors are numerous too: 5+ films
});

/** Which corpus to show: data/<db>/ (?db=blankcheck); see scripts/db.mjs. The default is set in vite.config.ts
 *  (the built site ships only the one corpus it defaults to). */
declare const __DEFAULT_DB__: string;
const DB = (() => {
  const d = new URLSearchParams(location.search).get("db") || __DEFAULT_DB__;
  return /^[a-z0-9_-]+$/i.test(d) ? d : __DEFAULT_DB__;
})();
/** Films not in the corpus (external) are ones missing from your library only in a personal library (Jellyfin's):
 *  there they're faded, and said to be (see drawFilms, updateHint). Elsewhere they're like any other. */
const LIBRARY = DB === "jellyfin";
const outsideLibrary = (m: Movie) => LIBRARY && !!m.external;

/** The physics controls' starting points (every new graph starts from them: see showLevel). */
const SPREAD_DEFAULT = 55, STRAIGHT_DEFAULT = 50; // (both gauges half full)
const settings = {
  roles: defaultRoles(),
  billing: 12, // fixed: acting credits count within the top 12 billed
  billingWeight: true, // fixed: top billing pulls hardest
  /** the one physics control: tight (people's films pull together) to loose (unrelated films push apart) */
  spread: SPREAD_DEFAULT,
  tension: 40, // derived from spread (see applySpread): how strongly each person's consecutive films pull together
  repulsion: 12, // derived from spread: how strongly unrelated films push each other apart
  straightness: STRAIGHT_DEFAULT, // the Stiffness control (0-100): how strongly each film is pulled onto the straight path between its line neighbors
  landing: 150, // people on the landing view
  glow: true, // cel-style glow on lines and drop shadows on films
  studios: true, // production-company blobs behind the graph
  external: 500, // fixed: directors' films not in the corpus show if they have at least this many TMDB votes
  dim: false,
  randomRole: "director", // the role "Random person" picks from ("" = anyone); every visit starts on director, as its first view is
};

type Target = { type: "film"; n: FilmNode } | { type: "line"; line: Line };

let lib: Library;
let graph: Graph;
let years: YearSlot[] = [];
let worldW = 1;
let sim: d3.Simulation<FilmNode, undefined> | undefined;
let transform = d3.zoomIdentity;
let aspect = 1; // vertical stretch relative to horizontal
let userMoved = false;
let frameOnSettle = false; // a selection restored from the URL is framed once the layout settles
let hover: Target | null = null;
/** People clicked to hold their highlight (hovering shows it for a moment; clicking keeps it, and adds to what's
 *  already held). Clicking a film holds everyone on it: the film itself is never held (see togglePin). */
let held: Target[] = [];
/** The people a film or person stands for when clicked. */
/** The wire joining a graph's films that nobody in it is on (see isoGraph): a line, but nobody's. */
const WIRE_KEY = "~unlinked";
const isWire = (l: Line) => l.key === WIRE_KEY;
/** The people on a film (its lines, but the wire). */
const peopleOn = (n: FilmNode) => n.lines.filter((l) => !isWire(l));
/** A line's color: its person's main role's, the wire's gray. */
const lineColor = (l: Line) => (isWire(l) ? colors.muted : colors[l.kind]);
const pinPeople = (t: Target): Line[] => (t.type === "line" ? [t.line] : peopleOn(t.n));
const isPinned = (l: Line) => held.some((h) => h.type === "line" && h.line.key === l.key);
/** Whether clicking it again would let go: everyone it stands for is held. */
const allPinned = (t: Target) => pinPeople(t).every(isPinned);
/** What's held after clicking a film or person: their people added, or, if they're all held already, let go. */
function togglePin(t: Target): Target[] {
  const ps = pinPeople(t);
  if (allPinned(t)) return held.filter((h) => !(h.type === "line" && ps.some((l) => l.key === h.line.key)));
  return [...held, ...ps.filter((l) => !isPinned(l)).map((line): Target => ({ type: "line", line }))];
}
/** What was last clicked or tapped to hold it (a second tap on it opens its graph: phones don't reliably send
 *  double-clicks). */
let lastPicked: Target | null = null;
let relabel = false;
/** Whether a film or person is one of those held (a person on a held film counts: holding a film holds everyone on it). */
const isHeld = (t: Target | null) =>
  !!t && held.some((h) => sameTarget(h, t) || (t.type === "line" && h.type === "film" && peopleOn(h.n).some((l) => l.key === t.line.key)));
/** What's held, as people: a held film stands for everyone on it. */
const heldPeople = (): Target[] => held.flatMap((t): Target[] => (t.type === "line" ? [t] : peopleOn(t.n).map((line) => ({ type: "line", line }))));
const sameTarget = (a: Target, b: Target) => (a.type === "film" ? b.type === "film" && a.n.m.id === b.n.m.id : b.type === "line" && a.line.key === b.line.key);
let quadtree: d3.Quadtree<FilmNode>;
let quadDirty = true; // films have moved since the quadtree was built (it's rebuilt when next used)

// ---------- canvas & view ----------
const canvas = $<HTMLCanvasElement>("canvas");
const ctx = canvas.getContext("2d")!;
let W = 0;
let H = 0;
let dpr = 1;

const sx = (n: FilmNode) => transform.x + transform.k * n.x!;
/** Screen y of inactive films, computed from the drawn curves each frame (see placeInactiveScreen). */
let inactiveSY = new Map<FilmNode, number>();
const sy = (n: FilmNode) => inactiveSY.get(n) ?? transform.y + transform.k * aspect * n.y;
const sxw = (wx: number) => transform.x + transform.k * wx;

function resize() {
  const r = canvas.getBoundingClientRect();
  dpr = window.devicePixelRatio || 1;
  const big = W > 0 && (Math.abs(r.width - W) > W * 0.2 || Math.abs(r.height - H) > H * 0.2);
  W = r.width;
  H = r.height;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  // framed afresh for the new size, unless you've panned or zoomed yourself (but always when it changes a lot:
  // a phone turned on its side)
  if (graph && (!userMoved || big)) {
    resetFitMargins();
    fitAll();
  }
  draw(); // resizing clears the canvas, so repaint immediately rather than on the next frame
}

const colors: Record<string, string> = {};
/** The typefaces the canvas draws with, read from the page's font variables (so CSS and canvas always agree). */
const fonts = {
  display: `"bodega-serif", Georgia, serif`, // studio names on the background (and the panels' headings)
  mono: `"Courier Prime", "courier-std", "Courier New", ui-monospace, monospace`, // name tags
  title: `"futura-pt", Futura, "Century Gothic", system-ui, sans-serif`, // film titles
  print: `"bodega-serif", Georgia, serif`, // year numbers
};
function readFonts() {
  const cs = getComputedStyle(document.documentElement);
  for (const k of Object.keys(fonts) as (keyof typeof fonts)[]) fonts[k] = cs.getPropertyValue(`--${k}`).trim() || fonts[k];
}
function readColors() {
  const cs = getComputedStyle(document.documentElement);
  for (const k of ["bg", "surface", "panel", "cutout", "shadow", "ink", "text", "muted", "grid", "grid-faint", "axis", "unseen", ...ROLES])
    colors[k] = cs.getPropertyValue(`--c-${k}`).trim();
  requestDraw();
}

// ---------- physics ----------
// Films are the physical objects; x is solved once per layout (see startSimulation) and then fixed, so only y
// moves. Each film is a small vertical bundle with one connection point per person on it, so lines pass
// through a shared film side by side instead of piling onto one point.

/** World units between connection points in a film's bundle: the gap they're drawn at (fixed in pixels, see
 *  slotGap) as it measures in the whole-graph view, so the physics straightens each line through the point where
 *  it's actually drawn (set by fitAll). Slots themselves are kept in these units: 0 the middle, ±1 the next... */
let slotW = 3;
/** How far apart unrelated films push (world units). Up to the old maximum the slider sets strength; beyond
 *  that it extends reach instead, so high settings spread things out without kicking films hard. */
const reach = () => 80 + Math.max(0, settings.repulsion - 40) * 2;
const MAX_STEP = 12; // the most a film can move per tick (world units), so nothing can explode
const REPEL_EASE = 4; // world units over which repulsion fades out as two films come level

/** film -> (person -> vertical offset of their connection point from the film's center) */
let slots = new Map<FilmNode, Map<Line, number>>();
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
let keyFilms = new Map<Line, FilmNode[]>();
let activeFilms: FilmNode[] = [];
/** Lone films promoted to path points: the only film between two key films on a line (see computeKeyFilms). */
let promoted = new Set<FilmNode>();
const isKey = (n: FilmNode, l: Line) =>
  n.lines.length > 1 || n === l.films[0] || n === l.films[l.films.length - 1] || promoted.has(n);

/**
 * Hidden control points: wherever a line runs between two key films with two or more inactive films in
 * between, a control point sits midway (in x). (A single film in between is promoted to a key film instead.) It's pulled by stiffness and pushed by repulsion like a film,
 * and the line's curve passes through it, so long stretches can bend out of the way of other lines without
 * bringing back a kink at every film.
 */
type Control = FilmNode & { ctrlOf: [FilmNode, FilmNode] };
let controls: Control[] = [];
/** line -> the points its curve passes through: key films and controls, in order */
let pathPts = new Map<Line, FilmNode[]>();
/** line -> each path point's connection-point offset (pathPts order; 0 for controls), kept in step with slots
 *  so the forces read a number instead of looking it up in two maps (see syncPathOff) */
let pathOff = new Map<Line, Float64Array>();
type PathLink = Link & { off: Float64Array; i: number }; // (the link from path point i - 1 to point i)
const isControl = (n: FilmNode): n is Control => "ctrlOf" in n;

function computeKeyFilms() {
  // where exactly one film lies between two key films, that film itself is the line's control point there
  // (simulated like a key film) instead of a hidden midpoint, so the curve bends at a real film
  promoted = new Set();
  for (const l of graph.lines) {
    const k = l.films.filter((n) => isKey(n, l));
    for (let i = 1; i < k.length; i++) {
      const a = linePos0(l, k[i - 1]), b = linePos0(l, k[i]);
      if (b - a === 2) promoted.add(l.films[a + 1]);
    }
  }
  keyFilms = new Map(graph.lines.map((l) => [l, l.films.filter((n) => isKey(n, l))]));
  activeFilms = graph.nodes.filter((n) => n.lines.some((l) => isKey(n, l)));
  controls = [];
  pathPts = new Map();
  for (const l of graph.lines) {
    const k = keyFilms.get(l)!;
    const pts: FilmNode[] = [k[0]];
    for (let i = 1; i < k.length; i++) {
      const a = k[i - 1], b = k[i];
      const between = linePos0(l, b) - linePos0(l, a) > 1;
      if (between) {
        const c = { m: null as unknown as Movie, t: (a.t + b.t) / 2, year: a.year, y: (a.y + b.y) / 2, vy: 0, lines: [l], ctrlOf: [a, b] } as Control;
        controls.push(c);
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
  for (const c of controls) c.fx = c.x = (c.ctrlOf[0].x! + c.ctrlOf[1].x!) / 2;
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
  for (const l of graph.lines) {
    const k = pathPts.get(l)!;
    if (keyFilms.get(l)!.length === l.films.length) continue;
    const xs = k.map((n) => n.x!), ys = k.map((n) => py(n, l));
    const ms = tangents(xs, ys);
    for (const n of l.films) if (!isKey(n, l)) n.y = evalAt(xs, ys, ms, n.x!);
  }
}

const off = (n: FilmNode, l: Line) => (slots.get(n)?.get(l) ?? 0) * slotW;
/** Half the height of a film's bundle. */
const half = (n: FilmNode) => ((n.lines.length - 1) * slotW) / 2;
/** World y where line l passes through film n. */
const py = (n: FilmNode, l: Line) => n.y + off(n, l);

/**
 * Order each film's connection points by where each person's line arrives from and continues to, so lines
 * don't cross inside the bundle. Re-run periodically while the layout settles. `immediate` puts the points
 * straight there (before the layout is shown); otherwise they ease there (see easeSlots).
 */
function orderSlots(immediate = false) {
  for (const n of graph.nodes) {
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
function syncPathOff() {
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
  return c?.type === "line" ? graph.byPerson.get(c.key) : undefined;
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
  for (const l of graph.lines) for (let i = 1; i < l.films.length; i++) parent.set(find(l.films[i]), find(l.films[0]));
  const groups = new Map<FilmNode, FilmNode[]>();
  for (const n of graph.nodes) {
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

const PRESETTLE = new URLSearchParams(location.search).has("presettle");
const EARLY_FIT_TICKS = 40; // frames after a layout starts before its one zoom-to-fit
let finalFitDone = false;
let startTick = 0;
/** Held label decisions while a layout solves: "t:<film>" -> title direction, "n:<person>:<side>" -> leader length
 *  and the name's shift up or down. */
let labelPlan: Map<string, "up" | "down" | [number, number] | false> | null = null;
let labelRecording = false; // debug: settle before drawing
let xOrder: FilmNode[] = []; // films in release order, for the horizontal layout

/** World width of a year. */
const YEAR_W = 24;
/** Place every film at its release date (x is fixed from then on) and lay out the years for the axis: every year
 *  from Jan 1, whether or not it has films. */
function applyLayoutX() {
  years = [];
  worldW = 1;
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
      years.push({ year: y, x0: a, w: b - a });
    }
    worldW = Math.max(1, xAt(xOrder[xOrder.length - 1].t));
  }
  placeControlsX();
  byX.sort((a, b) => a.x! - b.x!);
}

/**
 * Lay out the current graph: x is each film's date, fixed; y is simulated. A new layout first runs a quick
 * unseen solve (so the first frame isn't the random start); with `prevY` (heights from an earlier layout of
 * these films) it carries on from those instead.
 */
function startSimulation(prevY: Map<string, number>, alpha?: number) {
  finalFitDone = false;
  startTick = ticks;
  labelPlan = null;
  const seed = new Map<FilmNode, number>();
  for (const l of [...graph.lines].sort((a, b) => a.films.length - b.films.length)) {
    const y = (Math.random() - 0.5) * 600; // the most prolific people are seeded last, so their films start together
    for (const n of l.films) seed.set(n, y);
  }
  for (const n of graph.nodes) {
    n.y = prevY.get(n.m.id) ?? (seed.get(n) ?? 0) + (Math.random() - 0.5) * 6;
    n.vy = 0;
  }
  // carrying on from an earlier layout (a role switched on, say): a film new to it starts at the height of the
  // nearest film (in time) it shares a line with that was already placed, not at a random height far off, which
  // the settling layout had no time to bring back (it left lines spiking out to them)
  if (prevY.size)
    for (const n of graph.nodes) {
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
  xOrder = [...graph.nodes].sort((a, b) => a.t - b.t || a.m.title.localeCompare(b.m.title));

  sim?.stop();
  tension.links(keyLinks());
  computeComponents();
  const act = new Set(activeFilms);
  components = components.map((c) => c.filter((n) => act.has(n))).filter((c) => c.length);
  slotTarget = new Map();
  applyLayoutX();
  const simNodes = [...activeFilms, ...controls];
  sim = d3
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
  const known = graph.nodes.filter((n) => prevY.has(n.m.id)).length;
  const fresh = known < graph.nodes.length / 2;
  if (fresh)
    for (let i = 0; i < 150; i++) {
      sim.tick();
      if (i % 25 === 0) orderSlots(true);
    }
  placeInactive();
  orderSlots(true);
  quietTicks = 0;
  // (after the unseen solve it carries on from where that left off, rather than being kicked back to full heat)
  sim
    .alpha(!fresh ? (alpha ?? 0.5) : Math.min(alpha ?? 0.8, Math.max(0.3, sim.alpha())))
    .on("tick", onTick)
    .on("end", () => {
      requestDraw(); // (a last frame for the settled layout: the companies' zones are traced again for it)
      if (frameOnSettle && held.length) {
        frameOnSettle = false;
        isolate(held[0]);
      } else if (!userMoved && !finalFitDone) {
        finalFitDone = true;
        fitAll(350);
      }
    });
  if (PRESETTLE) {
    for (let i = 0; i < 600 && sim.alpha() > sim.alphaMin(); i++) {
      sim.tick();
      if (i % 20 === 0) orderSlots(true);
      if (settled()) break;
    }
    placeInactive();
    fitAll();
  } else sim.restart();
  onTick();
}

function rebuildQuadtree() {
  quadDirty = false;
  quadtree = d3
    .quadtree<FilmNode>()
    .x((n) => n.x!)
    .y((n) => n.y * aspect)
    .addAll(graph.nodes);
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
  if (!sim) return false;
  let mx = 0;
  for (const n of sim.nodes()) mx = Math.max(mx, Math.abs(n.vy ?? 0));
  const fitted = PRESETTLE || ticks - startTick >= EARLY_FIT_TICKS;
  quietTicks = fitted && mx * transform.k * aspect < SETTLE_PX ? quietTicks + 1 : 0;
  if (quietTicks < SETTLE_TICKS) return false;
  sim.alpha(0);
  return true;
}

let ticks = 0;
function onTick() {
  if (++ticks % 20 === 0 && sim && sim.alpha() > 0.3) orderSlots(); // stop reshuffling stacks once it's settling
  easeSlots();
  settled();
  placeInactive();
  quadDirty = true;
  // one fit (including room for labels), shortly after the layout starts; no zooming after that
  if (!userMoved && !finalFitDone && ticks - startTick >= EARLY_FIT_TICKS) {
    finalFitDone = true;
    fitAll(350);
  }
  requestDraw();
}

function reheat(a = 0.35) {
  quietTicks = 0;
  sim?.alpha(Math.max(sim.alpha(), a)).restart();
}

// ---------- drawing ----------
let drawQueued = false;
function requestDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    draw();
  });
}

/**
 * Lines are drawn as monotone cubic splines through their films: smooth through every point, and unlike a
 * natural (minimum-curvature) spline they never overshoot between points (natural splines spiked wildly
 * wherever two films were close in time but far apart vertically). Works on the canvas or a Path2D.
 */
/** A line's curve in screen space: a monotone spline through its key films' connection points. Cached per frame. */
let curveCache = new Map<Line, { xs: number[]; ys: number[]; ms: number[] }>();
function screenCurve(l: Line) {
  let c = curveCache.get(l);
  if (!c) {
    const k = pathPts.get(l) ?? l.films;
    const xs = k.map(sx), ys = k.map((n) => slotY(n, l));
    curveCache.set(l, (c = { xs, ys, ms: tangents(xs, ys) }));
  }
  return c;
}

/**
 * Average slope of the lines through a film, from the layout itself (world space), so it doesn't change with
 * zoom. Negative = rising to the right. Measured across a few years either side, to ignore tiny wiggles.
 */
function worldSlope(n: FilmNode) {
  let sum = 0;
  for (const l of n.lines) {
    const k = pathPts.get(l) ?? l.films;
    if (k.length < 2) continue;
    const xs = k.map((p) => p.x!), ys = k.map((p) => p.y);
    const ms = tangents(xs, ys);
    const h = 20;
    sum += (evalAt(xs, ys, ms, n.x! + h) - evalAt(xs, ys, ms, n.x! - h)) / (2 * h);
  }
  return n.lines.length ? sum / n.lines.length : 0;
}

/** Place inactive films exactly on the drawn curves (screen space), for this frame. */
function placeInactiveScreen() {
  inactiveSY = new Map();
  for (const l of graph.lines) {
    const k = keyFilms.get(l);
    if (!k || k.length === l.films.length) continue;
    const c = screenCurve(l);
    for (const n of l.films) if (!isKey(n, l)) inactiveSY.set(n, evalAt(c.xs, c.ys, c.ms, sx(n)));
  }
}

/** Dot radius at the current zoom. */
const dotR = (k = transform.k) => Math.max(1.4, Math.min(4.5, 1.6 * Math.sqrt(k)));
/** Screen gap between connection points: fixed in pixels so films stay compact at any zoom or stretch. */
const slotGap = (k = transform.k) => 2 * dotR(k) + 1.2;
/** Screen y of where line l passes through film n (its connection point in the film's bundle). */
const slotY = (n: FilmNode, l: Line) => sy(n) + (slots.get(n)?.get(l) ?? 0) * slotGap();
/** Screen half-height of a film's bundle. */
const barHalf = (n: FilmNode) => ((n.lines.length - 1) / 2) * slotGap();

function traceLine(l: Line, p: CanvasRenderingContext2D | Path2D = ctx) {
  const c = screenCurve(l);
  if (c.xs.length > 1) traceCurve(p, c.xs, c.ys, c.ms);
}

function focusOf(t: Target | null): Set<Line> {
  if (!t) return new Set();
  return new Set(t.type === "line" ? [t.line] : peopleOn(t.n));
}

/**
 * What's isolated: a selection locks its lines in place; without one, hovering previews.
 * `emph` is the part of the isolated set under the cursor, drawn heavier.
 */
/** Whether someone counts in a role: they have enough credits in it for a line (whatever their main role), or it's
 *  their main role (pinned people can have a line without qualifying). */
// (a graph's people are in the role they were picked in, see picks; the overview's, in any role that's switched on)
const hasRole = (l: Line, k: Kind) => !isWire(l) && (l.kind === k || (!isoCenter() && (l.all?.[k] ?? 0) >= settings.roles[k].min));

/** A role hovered in the sidebar: every line of that role is highlighted, as if all were hovered at once. */
let roleHover: Kind | null = null;


/** The hover, unless it's over something already held (which changes nothing but its line's width: see thick). */
const preview = () => (hover && !isHeld(hover) ? hover : null);

function focusState() {
  // `thick`: a held person under the mouse; only their line (and its leaders) is drawn heavier
  // (and the person whose graph it is, under the mouse)
  const c = isoCenter();
  const thick = new Set<Line>(hover?.type === "line" && (isHeld(hover) || (c?.type === "line" && c.key === hover.line.key)) ? [hover.line] : []);
  if (roleHover && !hover && !held.length)
    return { focus: new Set(graph.lines.filter((l) => hasRole(l, roleHover!))), emph: new Set<Line>(), thick };
  // everything held, plus the hover (a preview of adding it); with something held, the hovered part stands out
  const focus = new Set<Line>();
  const emph = new Set<Line>();
  const p = preview();
  const hp = heldPeople();
  for (const t of p ? [...hp, p] : hp) for (const l of focusOf(t)) focus.add(l);
  if (held.length && p) for (const l of focusOf(p)) emph.add(l);
  return { focus, emph, thick };
}

const LINE_W = 1; // every line is thin; only an isolated person's own line is drawn heavy
/** An emphasized line (hovered while something is held). */
const HIGHLIGHT_W = 2.6;

/** Labels drawn last frame and what they point at, so names and titles can be hovered and clicked.
 *  Diagonal (film title) boxes are stored in a frame rotated 45°, where they're axis-aligned. */
let labelHits: { box: [number, number, number, number]; target: Target; diag?: "up" | "down"; rect?: Rect }[] = [];

/** An oriented label rectangle: center, direction (cos, sin) of the text, half width and half height. */
type Rect = { cx: number; cy: number; c: number; s: number; hw: number; hh: number };
const inRect = (r: Rect, x: number, y: number, m = 0) => {
  const dx = x - r.cx, dy = y - r.cy;
  return Math.abs(dx * r.c + dy * r.s) <= r.hw + m && Math.abs(-dx * r.s + dy * r.c) <= r.hh + m;
};
const SQ = Math.SQRT1_2;
/** Horizontal padding inside a name tag, and the length of its point. */
const NAME_PAD = 8;
const NAME_TIP = 11; // long, so the point is acute
/**
 * A role color darkened as needed so white text on it has at least 4.5:1 contrast (WCAG AA). Lines keep the
 * original shade; only the name tags use this.
 */
const tagColors = new Map<string, string>();
function tagColor(c: string) {
  let t = tagColors.get(c);
  if (t) return t;
  const lum = (col: d3.RGBColor) => {
    const f = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(col.r) + 0.7152 * f(col.g) + 0.0722 * f(col.b);
  };
  const hsl = d3.hsl(c);
  while (1.05 / (lum(d3.rgb(hsl)) + 0.05) < 4.5 && hsl.l > 0.05) hsl.l -= 0.02;
  t = d3.rgb(hsl).formatHex();
  tagColors.set(c, t);
  return t;
}
/** Film titles are set in small capitals, letter-spaced like the panels' headings (font set by the caller). */
const TITLE_TRACK = "1px";
function titleWidth(text: string) {
  ctx.letterSpacing = TITLE_TRACK;
  const w = ctx.measureText(text.toUpperCase()).width;
  ctx.letterSpacing = "0px";
  return w;
}
/** Screen point -> frame aligned with diagonal text (up-right or down-right): u along the text, v across it. */
const toDiag = (x: number, y: number, dir: "up" | "down" = "up") =>
  dir === "up" ? ([(x - y) * SQ, (x + y) * SQ] as const) : ([(x + y) * SQ, (y - x) * SQ] as const);

/** Greedy label placement: draws a label only if its box doesn't overlap one already drawn. */
class Labeler {
  boxes: [number, number, number, number][] = [];
  diagBoxes: [number, number, number, number][] = [];
  // drawing is deferred so names (placed in priority order) can be drawn on top of titles: see flush()
  downBoxes: [number, number, number, number][] = [];
  private titled = new Set<string>(); // each film's title at most once per frame
  nameRects: Rect[] = []; // angled names (see placeAlong)
  titleRects: Rect[] = []; // diagonal titles, as oriented rects
  /**
   * A person's name at one end of their line, on a short leader that continues the line's direction there.
   * (ax, ay) is the line's end, (fx, fy) the unit direction of the line there (left to right). The leader's
   * length is chosen from a few options: the shortest that keeps the name clear of other text, preferring
   * ones that cross fewer lines (`lineCost` counts how many sample points of the text lie on lines). If no length
   * keeps it clear (names of lines ending side by side, nearly level), the name shifts up or down a step or more,
   * and the leader makes an S to reach it: leaving along the line, arriving level with the name.
   */
  placeAlong(
    text: string, ax: number, ay: number, fx: number, fy: number, side: "start" | "end",
    color: string, font: string, target: Target, leaderColor: string, lineCost: (pts: [number, number][]) => number,
    endFilm?: FilmNode, leaderAlpha = 1, leaderWidth = 1, leaderStyle: "bg" | number = "bg", // "bg": soft glow; a number: ink strength
    tagAlpha = 1, // (the tag itself: faded with the films while others are highlighted)
  ): boolean {
    // while the layout is solving, reuse the decision made when it started (see labelPlan)
    const key = `n:${(target as { line: Line }).line.key}:${side}`;
    if (this.named.has(key)) return true;
    const planned = this.noPlan ? undefined : labelPlan?.get(key);
    if (planned === false) return false;
    const forced = Array.isArray(planned) ? planned : undefined;
    ctx.font = font;
    const w = ctx.measureText(text).width;
    const out = side === "start" ? -1 : 1; // the leader and text extend outward from the line
    // The leader leaves the line exactly along its direction (however steep), follows it for half its length,
    // then bends to horizontal; the name sits level at its end. Candidates: a few lengths, shortest first.
    // (Outward from the start means backward along the line, hence `out` on both components.)
    const ux = out * fx, uy = out * fy; // unit direction outward along the line
    const STEP = 19; // a name's height and a little: one step up or down clears the name beside it
    let best: { bx: number; by: number; rect: Rect; cost: number; L: number; dy: number } | null = null;
    // straight on first (any length), then a step up or down, then further, until one is clear of text and lines;
    // otherwise the one crossing fewest lines (each step of shift counting against it like a line crossed)
    const shifts = forced ? [forced[1]] : [0, -1, 1, -2, 2, -3, 3].map((k) => k * STEP);
    for (const dy of shifts) {
      // (an S needs room to turn: the further the shift, the longer the leader)
      for (const L of forced ? [forced[0]] : [24, 40, 60, 85, 115].filter((L) => L >= Math.abs(dy) * 1.6)) {
        const d = L * 0.5;
        const bx = ax + out * L, by = ay + uy * d + dy;
        const rect = { cx: bx + out * (w / 2 + NAME_PAD + NAME_TIP / 2), cy: by, c: 1, s: 0, hw: w / 2 + NAME_PAD + NAME_TIP / 2, hh: 9 };
        if (forced) {
          best = { bx, by, L, dy, cost: 0, rect };
          break;
        }
        const pts: [number, number][] = [];
        for (let t = 0; t <= w + 2 * NAME_PAD + NAME_TIP; t += 5) pts.push([bx + out * t, by]);
        // names may run off the edge of the view; text overlaps count heavily against a place (but never hide
        // the name: if every place overlaps something, the least crowded one)
        const over = pts.filter(([x, y]) => this.nameRects.some((r) => inRect(r, x, y, 6)) || this.titleRects.some((r) => inRect(r, x, y, 5))).length;
        const cost = lineCost(pts) + L * 0.02 + Math.abs(dy / STEP) + over * 20;
        if (!best || cost < best.cost) best = { bx, by, L, dy, cost, rect };
        if (cost - Math.abs(dy / STEP) < 0.8) break; // clear already: keep it short
      }
      if (best && best.cost - Math.abs(best.dy / STEP) < 0.8) break;
    }
    if (labelRecording) labelPlan!.set(key, best ? [best.L, best.dy] : false);
    if (!best) return false;
    this.named.add(key);
    const { bx, by, L, rect } = best;
    const d = L * 0.5;
    this.nameRects.push(rect);
    labelHits.push({ box: [0, 0, 0, 0], target, rect });
    if (endFilm) this.leaderFilms.add(endFilm);
    const top = this.topNames; // (captured: the flag is only set while the subject's name is placed)
    // (each person's leaders and tags are drawn together, as one layer with their line: see flush)
    const owner = target.type === "line" ? target.line : undefined;
    const group = (() => {
      const k = owner?.key ?? key;
      let g = this.people.get(k);
      if (!g) this.people.set(k, (g = { line: owner, leaders: [], tags: [] }));
      return g;
    })();
    (top ? this.topOps : group.leaders).push(() => {
      ctx.globalAlpha = leaderAlpha;
      ctx.beginPath();
      // cubic: leaves along the line's direction, arrives level with the name
      ctx.moveTo(ax, ay);
      ctx.bezierCurveTo(ax + ux * d, ay + uy * d, bx - out * L * 0.25, by, bx, by);
      // drawn exactly like the line it continues (glow, or ink outline and shadow when highlighted)
      if (leaderStyle === "bg") softStroke(leaderColor, leaderWidth);
      else inkedStroke(leaderColor, leaderWidth, leaderStyle);
      ctx.globalAlpha = 1;
    });
    (top ? this.topOps : group.tags).push(() => {
      // a tag outlined in the person's role color (one size for everyone)
      ctx.font = font;
      const a = ctx.globalAlpha;
      ctx.globalAlpha = tagAlpha;
      // the tag tapers to a point where the leader meets it (its right side at a line's start, left at the end)
      const W = w + 2 * NAME_PAD, hh = 8.5, T = NAME_TIP;
      const tag = new Path2D();
      tag.moveTo(bx, by);
      tag.lineTo(bx + out * T, by - hh);
      tag.lineTo(bx + out * (T + W), by - hh);
      tag.lineTo(bx + out * (T + W), by + hh);
      tag.lineTo(bx + out * T, by + hh);
      tag.closePath();
      const ink = tagColor(leaderColor);
      // translucent paper like the other labels, outlined and lettered in the role's color; the shadow only
      // outside the tag (it would show through the translucent fill)
      ctx.save();
      const outside = new Path2D();
      outside.rect(-1e5, -1e5, 2e5, 2e5);
      outside.addPath(tag);
      ctx.clip(outside, "evenodd");
      ctx.fillStyle = colors.surface;
      ctx.shadowColor = colors.shadow;
      ctx.shadowBlur = 5;
      ctx.shadowOffsetX = 1.5;
      ctx.shadowOffsetY = 2;
      ctx.fill(tag);
      ctx.restore();
      ctx.fillStyle = colors.panel;
      ctx.fill(tag);
      // the outline is the line itself: its exact color and width (background, highlighted, emphasized or the
      // isolated person's); the lettering uses the contrast-safe shade. Both get the timelines' soft bloom.
      glow(leaderColor, settings.glow ? 2.5 : 0, 0.45);
      ctx.strokeStyle = leaderColor;
      ctx.lineWidth = leaderWidth;
      ctx.lineJoin = "miter";
      ctx.globalAlpha = leaderAlpha; // and its opacity (background lines are drawn faint)
      ctx.stroke(tag);
      ctx.globalAlpha = tagAlpha;
      glow(ink, settings.glow ? 2.5 : 0, 0.45);
      ctx.fillStyle = ink;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, bx + out * (T + W / 2), by + 0.5);
      noGlow();
      ctx.globalAlpha = a;
      return tag;
    });
    return true;
  }
  /** Does a title from (x, y) in direction `dir` (length w) run through any placed title going the other way? */
  private crossesOther(x: number, y: number, w: number, dir: "up" | "down") {
    const other = dir === "up" ? "down" : "up";
    const boxes = other === "up" ? this.diagBoxes : this.downBoxes;
    if (!boxes.length) return false;
    const dy = dir === "up" ? -SQ : SQ;
    for (let t = 0; t <= w; t += 4) {
      const [u, v] = toDiag(x + t * SQ, y + t * dy, other);
      if (boxes.some((b) => u > b[0] - 2 && u < b[2] + 2 && v > b[1] - 2 && v < b[3] + 2)) return true;
    }
    return false;
  }
  /** Whether a person's name got a leader at that end of their line this frame. */
  hasLeader(key: string, side: "start" | "end") {
    return this.named.has(`n:${key}:${side}`);
  }
  /** Whether a film's title has already been placed this frame. */
  hasTitle(id: string) {
    return this.titled.has(id);
  }
  private titleOps: (() => void)[] = [];
  private nameOps: (() => void)[] = [];
  /** Each person's leaders and tags, in the order they were placed (see flush). */
  private people = new Map<string, { line?: Line; leaders: (() => void)[]; tags: (() => Path2D | void)[] }>();
  /** Draws a person's line again (set by draw), for where it crosses the tags of people drawn before them. */
  redrawLine?: (l: Line) => void;
  private topOps: (() => void)[] = [];
  /** Names, then titles, then whatever's marked `onTop` (a hovered film's title, the subject's name). */
  private leaderOps: (() => void)[] = [];
  leaderFilms = new Set<FilmNode>(); // line ends that got a leader (redrawn above it)
  /** People (each their line, leaders and tags), the films (`redrawEnds`), `between`, titles, the top layer. */
  /** Hover extras ignore the held plan (they're placed around the labels already showing). */
  noPlan = false;
  private named = new Set<string>(); // each name end at most once per frame
  /** Opacity for ordinary labels (settle fade x hover fade) and for the isolated person's own titles. */
  alpha = 1;
  topAlpha = 1;
  /** While set, names (leader and tag) go in the top layer, above everything (the subject's name). */
  topNames = false;
  flush(between?: () => void, redrawEnds?: (films: FilmNode[]) => void) {
    const run = (ops: (() => void)[], a: number) => {
      if (a <= 0.01) return;
      ctx.globalAlpha = a;
      for (const op of ops) op();
      ctx.globalAlpha = 1;
    };
    run(this.leaderOps, this.alpha);
    run(this.nameOps, this.alpha);
    // people one at a time, each a layer: their line (again, where it crosses the tags already drawn), their leaders,
    // their tags, so whoever's tag goes on top of another's has their line on top of it too
    if (this.alpha > 0.01) {
      const under = new Path2D();
      let any = false;
      for (const g of this.people.values()) {
        if (any && g.line && this.redrawLine) {
          ctx.save();
          ctx.clip(under);
          this.redrawLine(g.line);
          ctx.restore();
        }
        ctx.globalAlpha = this.alpha;
        for (const op of g.leaders) op();
        for (const op of g.tags) {
          const tag = op();
          if (tag) (under.addPath(tag), (any = true));
        }
        ctx.globalAlpha = 1;
      }
    }
    // the films over all of them (their plates and icons), as their titles are
    redrawEnds?.([...this.leaderFilms]);
    between?.();
    run(this.titleOps, this.alpha); // titles above everything else: films' plates, leaders and names
    run(this.topOps, this.topAlpha);
  }
  /**
   * A film title at 45° from (x, y), running up-right or down-right. Checked against other titles going the
   * same way (titles going opposite ways only ever cross at a point).
   */
  placeDiag(text: string, x: number, y: number, color: string, font: string, target?: Target, dir: "up" | "down" = "up", onTop = false, force = false, inverted = false, alpha = 1) {
    ctx.font = font;
    const w = titleWidth(text);
    const dy = dir === "up" ? -1 : 1;
    if (x > W || x + w * SQ < 0 || Math.max(y, y + dy * w * SQ) < AXIS_H || Math.min(y, y + dy * w * SQ) > H) return false;
    const [u, v] = toDiag(x, y, dir);
    // (the size of the title's paper label, which is drawn padded around the text)
    const box: [number, number, number, number] = [u - 5, v - 9, u + w + 6, v + 9];
    const boxes = dir === "up" ? this.diagBoxes : this.downBoxes;
    if (!force) {
      if (boxes.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) return false;
      if (this.crossesOther(x, y, w, dir)) return false;
      for (let t = 0; t <= w; t += 5)
        if (this.nameRects.some((r) => inRect(r, x + t * SQ, y + dy * t * SQ, 5))) return false;
    }
    this.titleRects.push({ cx: x + (w / 2) * SQ, cy: y + (dy * w * SQ) / 2, c: SQ, s: dy * SQ, hw: w / 2 + 5, hh: 9 });
    boxes.push(box);
    if (target?.type === "film") this.titled.add(target.n.m.id);
    if (target) labelHits.push({ box, target, diag: dir });
    (onTop ? this.topOps : this.titleOps).push(() => {
      ctx.font = font;
      ctx.save();
      ctx.globalAlpha *= alpha; // (a film in the background while others are highlighted: faded with its plate)
      ctx.translate(x, y);
      ctx.rotate((dy * Math.PI) / 4);
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      // a label, set at the title's angle: small capitals like the panels' headings, on the panels' translucent
      // fill, with a tight shadow
      ctx.letterSpacing = TITLE_TRACK;
      const shown = text.toUpperCase();
      const mt = ctx.measureText(shown);
      const asc = mt.fontBoundingBoxAscent || 9, desc = mt.fontBoundingBoxDescent || 3;
      const padX = 5, padY = 2.5;
      const top = -(asc + desc) / 2 - padY, h = asc + desc + 2 * padY;
      const lw = mt.width + 2 * padX;
      // the shadow only around the label, not under it (it would show through the translucent fill)
      ctx.save();
      ctx.beginPath();
      ctx.rect(-1e4, -1e4, 2e4, 2e4);
      ctx.rect(-padX, top, lw, h);
      ctx.clip("evenodd");
      ctx.fillStyle = colors.surface;
      // the same shadow as the films' plates (shadow offsets ignore the rotation, so it falls the same way)
      ctx.shadowColor = colors.shadow;
      ctx.shadowBlur = 5;
      ctx.shadowOffsetX = 1.5;
      ctx.shadowOffsetY = 2;
      ctx.fillRect(-padX, top, lw, h);
      ctx.restore();
      // translucent like the UI panels; a hovered film's label is inverted
      ctx.fillStyle = inverted ? colors.text : colors.panel;
      if (inverted) ctx.globalAlpha *= 0.9;
      ctx.fillRect(-padX, top, lw, h);
      if (inverted) ctx.globalAlpha /= 0.9;
      ctx.fillStyle = inverted ? colors.surface : color;
      ctx.fillText(shown, 0, 0);
      ctx.letterSpacing = "0px";
      ctx.restore();
    });
    return true;
  }
  constructor() {
    labelHits = [];
  }
  place(text: string, x: number, y: number, align: "left" | "right" | "center", color: string, font: string, target?: Target) {
    ctx.font = font;
    const w = ctx.measureText(text).width;
    const h = 12;
    const x0 = align === "left" ? x : align === "center" ? x - w / 2 : x - w;
    const box: [number, number, number, number] = [x0 - 2, y - h / 2, x0 + w + 2, y + h / 2];
    if (box[2] < 0 || box[0] > W || box[3] < AXIS_H || box[1] > H) return false;
    if (this.boxes.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) return false;
    this.boxes.push(box);
    if (target) labelHits.push({ box, target });
    this.nameOps.push(() => {
      ctx.font = font;
      ctx.textAlign = align;
      ctx.textBaseline = "middle";
      haloText(text, x, y, color);
    });
    return true;
  }
}

/**
 * A film's plate: a square-cornered strip around its connection points, cut like a piece of film. It runs one
 * hole-spacing past the first and last holes, so its top and bottom edges cut through the next holes, leaving
 * a half hole at each end.
 */
const PLATE_PAD = 2.5;
/** Half the plate's height (screen px). */
const plateHalfH = (n: FilmNode) => barHalf(n) + slotGap();
function plateRect(p: CanvasRenderingContext2D | Path2D, n: FilmNode, r: number, pad = PLATE_PAD) {
  const h = plateHalfH(n) + (pad - PLATE_PAD);
  p.rect(sx(n) - r - pad, sy(n) - h, 2 * (r + pad), 2 * h);
}
/** The plate with its sprocket holes, and the half holes where it's cut at top and bottom. */
function platePath(p: CanvasRenderingContext2D | Path2D, n: FilmNode, r: number) {
  plateRect(p, n, r);
  const x = sx(n), ext = false; // round holes for every film (diamonds once marked films not in the corpus)
  for (const l of n.lines) sprocket(p, x, slotY(n, l), r, ext);
  const h = plateHalfH(n);
  halfSprocket(p, x, sy(n) - h, r, ext, 1);
  halfSprocket(p, x, sy(n) + h, r, ext, -1);
}
/**
 * Where a line leaving a film's hole at (x, y) in direction (fx, fy) (fx > 0) crosses the edge of the film's
 * plate: its right side, or its top or bottom if the line leaves steeply.
 */
function plateExit(n: FilmNode, x: number, y: number, fx: number, fy: number, r: number): [number, number] {
  const top = sy(n) - plateHalfH(n), bottom = sy(n) + plateHalfH(n);
  let t = fx > 1e-6 ? (sx(n) + r + PLATE_PAD - x) / fx : Infinity;
  if (fy > 1e-6) t = Math.min(t, (bottom - y) / fy);
  else if (fy < -1e-6) t = Math.min(t, (y - top) / -fy);
  return [x + fx * t, y + fy * t];
}

/** Plate fill: solid ink for a watched film, paper for an unwatched one (or one not in the corpus). */
const plateFill = (n: FilmNode) => (n.m.user.played && !n.m.external ? colors.text : colors.surface);

/**
 * A sprocket hole, traced counter-clockwise so that (with nonzero filling) it cuts through the clockwise plate
 * around it: round for films in the corpus, a diamond for films not in it.
 */
function sprocket(p: CanvasRenderingContext2D | Path2D, x: number, y: number, r: number, diamondShape: boolean) {
  if (diamondShape) {
    const d = r; // (stays clear of the next hole: slots are 2r + 1.2 apart)
    p.moveTo(x, y - d);
    p.lineTo(x - d, y);
    p.lineTo(x, y + d);
    p.lineTo(x + d, y);
    p.closePath();
    return;
  }
  const k = r * 0.9;
  p.moveTo(x + k, y);
  p.arc(x, y, k, 0, Math.PI * 2, true);
}
/**
 * Half a sprocket hole cut into the plate's edge at (x, y): the half inside the plate (below for the top edge,
 * side = 1; above for the bottom edge, side = -1), counter-clockwise like the full holes.
 */
function halfSprocket(p: CanvasRenderingContext2D | Path2D, x: number, y: number, r: number, diamondShape: boolean, side: 1 | -1) {
  if (diamondShape) {
    const d = r;
    if (side === 1) { p.moveTo(x - d, y); p.lineTo(x, y + d); p.lineTo(x + d, y); }
    else { p.moveTo(x + d, y); p.lineTo(x, y - d); p.lineTo(x - d, y); }
    p.closePath();
    return;
  }
  const k = r * 0.9;
  if (side === 1) { p.moveTo(x - k, y); p.arc(x, y, k, Math.PI, 0, true); }
  else { p.moveTo(x + k, y); p.arc(x, y, k, 0, Math.PI, true); }
  p.closePath();
}

/**
 * Films: each a square plate (solid when watched, paper when not), pierced by a sprocket hole wherever a
 * person's line passes through it, so the line shows underneath. Films not in the corpus get diamond holes.
 * No outlines: plates stand off the background by their shadow.
 */
function drawFilms(nodes: FilmNode[], r: number) {
  // (films not in the library, unless hovered, fainter: see EXTERNAL_ALPHA)
  const faint = (n: FilmNode) => outsideLibrary(n.m) && !(hover?.type === "film" && hover.n.m.id === n.m.id);
  const alpha = ctx.globalAlpha;
  drawPlates(nodes.filter((n) => !faint(n)), r);
  ctx.globalAlpha = alpha * EXTERNAL_ALPHA;
  drawPlates(nodes.filter(faint), r);
  ctx.globalAlpha = alpha;
}
/** How opaque a film not in the library is (its plate, or its dot), unless hovered. */
const EXTERNAL_ALPHA = 0.4;
function drawPlates(nodes: FilmNode[], r: number) {
  if (!nodes.length) return;
  const seen = new Path2D(), unseen = new Path2D();
  for (const n of nodes) {
    platePath(n.m.user.played && !n.m.external ? seen : unseen, n, r);
  }
  if (settings.glow) {
    ctx.shadowColor = colors.shadow;
    ctx.shadowBlur = 5;
    ctx.shadowOffsetX = 1.5;
    ctx.shadowOffsetY = 2;
  }
  ctx.fillStyle = colors.text;
  ctx.fill(seen, "nonzero");
  ctx.fillStyle = colors.surface;
  ctx.fill(unseen, "nonzero");
  noGlow();
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;


// ---------- hover timing ----------
// A new hover target takes effect after a short delay, so brushing past things doesn't flash. No animation.
const HOVER_DELAY = 45; // ms before a new target is highlighted
const HOVER_OUT_DELAY = 25; // ms before leaving clears the highlight
let hoverTimer: number | undefined;

const sameT = (a: Target | null, b: Target | null) =>
  a === b || (!!a && !!b && a.type === b.type && (a.type === "film" ? a.n === (b as typeof a).n : a.line === (b as typeof a).line));

const hoverFade = () => 1;
const hoverAnimating = () => false;

/** Drop any hover immediately (when the graph changes, old targets would point at the previous graph). */
function cancelHover() {
  clearTimeout(hoverTimer);
  hover = null;
  hoverPaused = false; // (the graph is about to start a layout of its own)
}
/** The layout holds still while something's hovered (so it doesn't slide out from under the mouse), and carries on
 *  from where it was once nothing is. */
let hoverPaused = false;
function pauseForHover() {
  if (!sim) return;
  if (hover && !hoverPaused && sim.alpha() > sim.alphaMin()) {
    sim.stop();
    hoverPaused = true;
  } else if (!hover && hoverPaused) {
    hoverPaused = false;
    sim.restart();
  }
}
function requestHover(t: Target | null) {
  clearTimeout(hoverTimer);
  if (sameT(t, hover)) return;
  hoverTimer = window.setTimeout(() => {
    if (sameT(t, hover)) return;
    hover = t;
    pauseForHover();
    requestDraw();
  }, t ? HOVER_DELAY : HOVER_OUT_DELAY);
}

/** A soft halo in the stroke's own color (cel-style bloom). `alpha` scales the halo's strength. */
function glow(color: string, blur: number, alpha: number) {
  if (!blur) return noGlow();
  ctx.shadowColor = withAlpha(color, alpha);
  ctx.shadowBlur = blur;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
}
/**
 * Stroke the current path like a background line: a soft grey drop shadow beneath, then the line with a glow
 * of its own color (when glow is on).
 */
function softStroke(color: string, width: number) {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  if (settings.glow) {
    ctx.shadowColor = colors.shadow;
    ctx.shadowBlur = 4;
    ctx.shadowOffsetX = 1;
    ctx.shadowOffsetY = 1.5;
    ctx.stroke();
    glow(color, 3, 0.35);
  }
  ctx.stroke();
  noGlow();
}
/**
 * Stroke the current path like an inked cel line: a thin dark ink outline, a soft grey-black drop shadow
 * (when glow is on), then the color on top. `strength` scales the shadow.
 */
function inkedStroke(color: string, width: number, strength = 1) {
  if (settings.glow) {
    ctx.shadowColor = colors.shadow;
    ctx.shadowBlur = 8 * strength;
    ctx.shadowOffsetX = 2 * strength;
    ctx.shadowOffsetY = 3 * strength;
  }
  const a = ctx.globalAlpha;
  ctx.strokeStyle = colors.ink;
  ctx.globalAlpha = a * 0.3; // a very faint ink edge
  ctx.lineWidth = width + 1.2;
  ctx.stroke();
  ctx.globalAlpha = a;
  noGlow();
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.stroke();
}
function noGlow() {
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  ctx.shadowColor = "transparent";
}
const withAlpha = (hex: string, a: number) => {
  const m = hex.match(/^#([0-9a-f]{6})$/i);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
};

function draw() {
  if (!graph) return;
  updateHint();
  curveCache = new Map();
  placeInactiveScreen();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, W, H);
  drawYearGrid(); // printed on the background, so the company cut-outs knock it out
  if (settings.studios) drawStudios();
  drawStudioTitle();

  const { focus, emph, thick } = focusState();
  const anyFocus = focus.size > 0;
  // highlight strength: hover highlights fade in and out (a selection is always full strength)
  const hf = !anyFocus ? 0 : held.length || !hover ? 1 : hoverFade();
  const r = dotR();
  const visibleX = (x: number) => x > -40 && x < W + 40;
  const lineInView = (l: Line) => sx(l.films[l.films.length - 1]) > -40 && sx(l.films[0]) < W + 40;
  const inView = (n: FilmNode) => {
    const x = sx(n);
    const y = sy(n);
    return visibleX(x) && y > AXIS_H - 10 && y < H + 10;
  };
  const isoNow = isoCenter();
  const inFocus = (n: FilmNode) => n.lines.some((l) => focus.has(l));
  // One style per line, shared by the line and the leaders at its ends so they always match.
  const hovered = focusOf(hover);
  const lineStyle = (l: Line): { width: number; alpha: number; strength: number; style: "bg" | "ink" } => {
    // the person whose graph it is: always a highlighted line (heavier still when hovered or emphasized)
    if (isoNow?.type === "line" && isoNow.key === l.key)
      return { width: thick.has(l) || emph.has(l) ? HIGHLIGHT_W : 1.8, alpha: 1, strength: emph.has(l) ? 1.6 : 0.7, style: "ink" };
    if (!focus.has(l)) return { width: LINE_W, alpha: lerp(0.55, 0.07, hf), strength: 0, style: "bg" };
    // held lines look just as they do at rest (everything else fades); what's under the mouse is drawn heavier,
    // and heavier still on top of what's held (a held person under the mouse, or a preview of adding someone)
    if (emph.has(l) || thick.has(l)) return { width: HIGHLIGHT_W, alpha: hf, strength: emph.has(l) ? 1.6 : 0.7, style: "ink" };
    if (hovered.has(l)) return { width: 1.8, alpha: hf, strength: 0.7, style: "ink" };
    return { width: LINE_W, alpha: 0.55, strength: 0, style: "bg" };
  };

  // background lines: thin, colored by main role, batched per role
  for (const kind of DRAW_ORDER) {
    ctx.strokeStyle = colors[kind];
    ctx.lineWidth = LINE_W;
    ctx.globalAlpha = lerp(0.55, 0.07, hf);
    ctx.beginPath();
    for (const l of graph.lines) if (l.kind === kind && !isWire(l) && l.films.length > 1 && !focus.has(l) && lineInView(l)) traceLine(l);
    softStroke(colors[kind], LINE_W);
  }
  // (the wire through the films nobody's on: gray, as the background lines)
  for (const l of graph.lines)
    if (isWire(l) && lineInView(l)) {
      ctx.globalAlpha = lerp(0.8, 0.07, hf);
      ctx.beginPath();
      traceLine(l);
      softStroke(colors.muted, LINE_W);
    }
  noGlow();
  ctx.globalAlpha = 1;

  // highlighted lines, under the films (they show through the films' sprocket holes); the hovered part of the
  // set heavier, the rest lighter while something is emphasized
  const ordered = [...focus].sort((a, b) => +emph.has(a) - +emph.has(b) || STYLE[a.kind].order - STYLE[b.kind].order);
  // (a held person under the mouse goes on top)
  for (const l of [...ordered.filter((l) => !thick.has(l)), ...ordered.filter((l) => thick.has(l))]) {
    const s = lineStyle(l);
    ctx.globalAlpha = s.alpha;
    ctx.beginPath();
    traceLine(l);
    if (s.style === "bg") softStroke(lineColor(l), s.width);
    else inkedStroke(lineColor(l), s.width, s.strength);
    noGlow();
  }
  ctx.globalAlpha = 1;

  // films: plates with a sprocket hole where each person's line passes underneath (see drawFilms)
  // Every graph has its own films: a studio's or franchise's, the person's whose graph it is, or the film itself.
  // They're full plates with inverted (black) titles. Any other film where nobody meets (one line through it) is
  // just a small dot on that line (solid if watched, hollow if not), until hovered or held: then the usual plate.
  // (A hovered or clicked zone dims nothing: its films already stand out in the cut-out, with their titles.)
  const isoCo = isoCenter();
  const coFilms: Set<string> | null = // (by id: views copy nodes)
    isoCo?.type === "company"
      ? new Set(companyFilmsAll(isoCo.name).map((n) => n.m.id))
      : isoCo?.type === "line"
        ? new Set((graph.byPerson.get(isoCo.key)?.films ?? []).map((n) => n.m.id))
        : isoCo?.type === "film"
          ? new Set([isoCo.id])
          : null;
  const dotted = (n: FilmNode) =>
    !!coFilms && !coFilms.has(n.m.id) && n.lines.length < 2 &&
    !(hover?.type === "film" && hover.n.m.id === n.m.id) && !held.some((t) => t.type === "film" && t.n.m.id === n.m.id);
  const DOT_R = Math.max(2.2, r * 0.42); // (a dotted film's dot: its outer edge)
  const dimmed = (n: FilmNode) => (anyFocus && !inFocus(n)) || (settings.dim && !n.m.user.played);
  const plated = (n: FilmNode) => inView(n) && !dotted(n);
  if (coFilms) {
    const dr = DOT_R; // (the outer edge, for both: a hollow one's outline is drawn inside it)
    for (const n of graph.nodes) {
      if (!inView(n) || !dotted(n)) continue;
      const x0 = sx(n), seen = n.m.user.played && !n.m.external;
      for (const l of n.lines) {
        const c = screenCurve(l);
        if (c.xs.length < 2) continue;
        const st = lineStyle(l);
        ctx.globalAlpha = (dimmed(n) ? lerp(1, 0.14, hf) : 1) * Math.max(st.alpha, 0.55) * (outsideLibrary(n.m) ? EXTERNAL_ALPHA : 1);
        ctx.beginPath();
        ctx.arc(x0, evalAt(c.xs, c.ys, c.ms, x0), seen ? dr : dr - 0.6, 0, 2 * Math.PI);
        ctx.fillStyle = seen ? colors[l.kind] : colors.bg;
        ctx.fill();
        if (!seen) {
          ctx.strokeStyle = colors[l.kind];
          ctx.lineWidth = 1.2;
          ctx.stroke();
        }
      }
    }
  }
  for (const faded of [true, false]) {
    ctx.globalAlpha = faded ? lerp(1, 0.14, hf) : 1;
    drawFilms(graph.nodes.filter((n) => dimmed(n) === faded && plated(n)), r);
  }
  ctx.globalAlpha = 1;
  /**
   * Each line comes up through its film's hole: it runs under the left half of the plate and over the right half.
   * This redraws the piece from the hole to the plate's right edge, on top, in the line's own style.
   */
  const drawExits = (nodes: FilmNode[], afterLeaders = false) => {
    const reach = r + PLATE_PAD;
    for (const n of nodes) {
      const x0 = sx(n);
      for (const l of n.lines) {
        const c = screenCurve(l);
        const m = c.xs.length;
        if (m < 2) continue;
        // where the line ends, its name's leader (if it has one) carries on, leaving along the line's direction
        const atEnd = x0 >= c.xs[m - 1] - 0.5;
        // (leaders are placed after the first pass, which runs before the labels exist)
        if (atEnd && (!afterLeaders || !labels.hasLeader(l.key, "end"))) continue;
        const y0 = c.ys[m - 1], slope = c.ms[m - 1];
        const st = lineStyle(l);
        if (st.alpha <= 0.01) continue;
        ctx.globalAlpha = st.alpha;
        ctx.strokeStyle = lineColor(l);
        ctx.lineWidth = st.width;
        ctx.lineCap = "butt";
        ctx.beginPath();
        if (atEnd) {
          // straight out along the line's last direction to the plate's edge, where the name's leader picks up
          const len = Math.hypot(1, slope);
          const [ex, ey] = plateExit(n, x0, y0, 1 / len, slope / len, r);
          ctx.moveTo(x0, y0);
          ctx.lineTo(ex, ey);
        } else
          for (let i = 0; i <= 4; i++) {
            const x = x0 + (reach * i) / 4;
            const y = evalAt(c.xs, c.ys, c.ms, x);
            i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
          }
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  };
  drawExits(graph.nodes.filter(plated));

  const labels = new Labeler();
  // a person's line, drawn again as it was (see Labeler.flush: over the tags of people drawn before them)
  labels.redrawLine = (l) => {
    const st = lineStyle(l);
    ctx.globalAlpha = st.alpha;
    ctx.beginPath();
    traceLine(l);
    if (st.style === "bg") softStroke(lineColor(l), st.width);
    else inkedStroke(lineColor(l), st.width, st.strength);
    noGlow();
    ctx.globalAlpha = 1;
  };
  // labels stay hidden while the layout is moving fast and fade in as it settles
  // Labels are placed as soon as a layout starts, then held (same choices, following their anchors) until it
  // settles, then placed afresh. Hovering is never frozen.
  const solving = !!sim && !PRESETTLE && sim.alpha() > sim.alphaMin();
  // (except right after something's clicked to hold it: placed afresh then, with the mouse still over it, so
  // nothing moves when the mouse leaves)
  if (hover && !relabel) labelRecording = false; // replay: labels already showing don't move while you hover
  else if (solving && labelPlan && !relabel) labelRecording = false; // held while the layout solves
  else {
    labelPlan = new Map(); // placed fresh, and remembered for the next hover
    labelRecording = true;
    relabel = false;
  }
  // names: condensed semibold, white on their role's color (see placeAlong)
  const fs = W <= 700 || H <= 500 ? 0.85 : 1; // (phones, either way up: names and titles a size smaller)
  const nameFont = `400 ${10.5 * fs}px ${fonts.mono}`;
  // film titles are set in the panels' button face (condensed, so a size larger than the names)
  const TF = fonts.title;
  const titleFont = `600 ${10 * fs}px ${TF}`;
  const asLine = (line: Line): Target => ({ type: "line", line });
  // a person's name at the start of their line and again at the end, where there's usually more room
  // A person's name at both ends of their line, each on a leader continuing the line's direction (up to 45°).
  // Leader lengths flex to keep names clear of other text and lines.
  const placeName = (l: Line, font: string, color = colors.text, _gap = 5) => {
    if (isWire(l)) return false; // (nobody's: no name)
    const c = screenCurve(l);
    const n = c.xs.length;
    const dir = (m: number) => {
      const k = m || 0;
      const len = Math.hypot(1, k);
      return [1 / len, k / len] as const;
    };
    // leaders are drawn exactly like the line they continue (same width, opacity, glow or ink)
    const ls = lineStyle(l);
    const lAlpha = ls.alpha, lWidth = ls.width;
    const lStyle = ls.style === "bg" ? "bg" : ls.strength;
    // someone in the background while others are highlighted: their tag fades as the films do
    const tAlpha = (anyFocus && !focus.has(l) && !(isoNow?.type === "line" && isoNow.key === l.key) ? lerp(1, 0.14, hf) : 1);
    const cost = (pts: [number, number][]) => {
      let hits = 0;
      for (const [x, y] of pts)
        for (const o of graph.lines) {
          if (o === l) continue;
          const oc = screenCurve(o);
          if (oc.xs.length < 2 || x < oc.xs[0] || x > oc.xs[oc.xs.length - 1]) continue;
          if (Math.abs(evalAt(oc.xs, oc.ys, oc.ms, x) - y) < 5) hits++;
        }
      return hits;
    };
    const lead = colors[l.kind];
    const [f0x, f0y] = dir(n > 1 ? c.ms[0] : 0);
    const placed = labels.placeAlong(l.name, c.xs[0] - (n > 1 ? 0 : r), c.ys[0], f0x, f0y, "start", color, font, asLine(l), lead, cost, l.films[0], lAlpha, lWidth, lStyle, tAlpha);
    if (n > 1) {
      const [f1x, f1y] = dir(c.ms[n - 1]);
      // the leader starts where the line comes out from over its last film's plate (see drawExits), or at the
      // edge of its dot where it ends at one (a film outside a studio's or franchise's view)
      const last = l.films[l.films.length - 1];
      const [ex, ey] = dotted(last) ? [c.xs[n - 1] + f1x * DOT_R, c.ys[n - 1] + f1y * DOT_R] : plateExit(last, c.xs[n - 1], c.ys[n - 1], f1x, f1y, r);
      labels.placeAlong(l.name, ex, ey, f1x, f1y, "end", color, font, asLine(l), lead, cost, l.films[l.films.length - 1], lAlpha, lWidth, lStyle, tAlpha);
    }
    return placed;
  };
  const asFilm = (n: FilmNode): Target => ({ type: "film", n });
  // film titles run diagonally up and to the right from the top of the film's dots
  // Titles run diagonally from the film, up-right or down-right, leaning away from the slope of the film's own
  // lines. If that one would overlap another title, the other direction is tried.
  const placeTitle = (n: FilmNode, color: string, font = titleFont, onTop = false) => {
    if (labels.hasTitle(n.m.id)) return true;
    // inverted while it's hovered, and only then; in a graph with its own films (see coFilms), every title is
    // lettered in full ink
    const inverted = hover?.type === "film" && hover.n.m.id === n.m.id;
    // every view titles only its own films (a film's: just it; a studio's, franchise's or person's: theirs); any
    // other film's title shows only while that film is hovered (whoever else is hovered or isolated)
    if (coFilms && !coFilms.has(n.m.id) && !inverted) return false;
    if (coFilms) color = colors.text;
    const alpha = anyFocus && !inverted && !inFocus(n) ? lerp(1, 0.14, hf) : 1;
    const gap = 7; // clear of the film's backing
    const at = (dir: "up" | "down") => [sx(n) + gap * 0.6, dir === "up" ? sy(n) - plateHalfH(n) - gap : sy(n) + plateHalfH(n) + gap] as const;
    // while the layout is solving, reuse the decision made when it started (see labelPlan)
    const key = `t:${n.m.id}`;
    const planned = labels.noPlan ? undefined : labelPlan?.get(key);
    if (planned === false) return false;
    if (planned === "up" || planned === "down") {
      const [x, y] = at(planned);
      labels.placeDiag(n.m.title, x, y, color, font, asFilm(n), planned, onTop, true, inverted, alpha);
      return true;
    }
    const pref: "up" | "down" = worldSlope(n) < 0 ? "down" : "up";
    const other: "up" | "down" = pref === "up" ? "down" : "up";
    for (const dir of [pref, other]) {
      const [x, y] = at(dir);
      if (labels.placeDiag(n.m.title, x, y, color, font, asFilm(n), dir, onTop, false, inverted, alpha)) {
        if (labelRecording) labelPlan!.set(key, dir);
        return true;
      }
    }
    // no room either way: shown anyway (every film's title always shows), on its usual side
    labels.placeDiag(n.m.title, ...at(pref), color, font, asFilm(n), pref, onTop, true, inverted, alpha);
    if (labelRecording) labelPlan!.set(key, pref);
    return true;
  };
  ctx.textBaseline = "middle";

  // the isolation's subject: always labeled first (a person's name tag on top of everything, like their line)
  const iso = isoCenter();
  if (iso?.type === "film") {
    const n = graph.byFilm.get(iso.id);
    if (n && inView(n)) {
      placeTitle(n, colors.text, `600 ${11.5 * fs}px ${TF}`);
    }
  } else if (iso?.type === "line") {
    const l = graph.byPerson.get(iso.key);
    if (l) {
      labels.topNames = true;
      placeName(l, nameFont, colors.text, 6);
      labels.topNames = false;
    }
  }

  /** The labels shown when nothing is hovered (held in place while you hover in an isolation). */
  const placeBaseLabels = (titles = true) => {
    // a person's graph at rest: their films' titles come first, so they always show (whoever else is named)
    const owner = titles && iso?.type === "line" ? graph.byPerson.get(iso.key) : undefined;
    if (owner) for (const n of owner.films) if (inView(n)) placeTitle(n, colors.muted);
    // names: only the most relevant people, more as you zoom in (see nameBudget / relevance)
    let budget = nameBudget();
    for (const l of rankedLines()) {
      if (budget <= 0) break;
      if (l.films.length < 2 || !lineInView(l)) continue;
      if (placeName(l, nameFont, iso?.type === "line" ? colors.muted : colors.text)) budget--;
    }
    if (!titles) return;
    // titles: a film's isolation titles films sharing 2+ of its people; a company's, its films; a person's, their
    // own films (only at rest: hovering or holding someone shows theirs instead)
    if (iso) {
      const center = iso.type === "film" ? graph.byFilm.get(iso.id) : undefined;
      const company = iso.type === "company" ? new Set(companyFilmsAll(iso.name).map((n) => n.m.id)) : null;
      const titled = center
        ? graph.nodes.filter((n) => n !== center && n.lines.filter((l) => center.lines.includes(l)).length >= 2)
        : company
          ? graph.nodes.filter((n) => company.has(n.m.id)) // a company's view: its films
          : []; // (a person's: placed first, above)
      for (const n of titled) if (inView(n)) placeTitle(n, colors.muted);
    }
  };

  if (studioPinned) {
    // a clicked distributor: titles only for its films, and no other labels (the current film's title or person's
    // name, placed above, stays). Whose films: someone hovered (their name shows too), or everyone on a hovered
    // film, else the isolated person, else everyone's.
    const theirs =
      hover?.type === "line" ? [hover.line] : hover?.type === "film" ? hover.n.lines : iso?.type === "line" ? [graph.byPerson.get(iso.key)].filter((l): l is Line => !!l) : null;
    if (hover?.type === "line") placeName(hover.line, nameFont, colors.text, 6);
    const films = theirs ? [...new Set(theirs.flatMap((l) => l.films))] : graph.nodes;
    for (const n of films) if (inView(n) && studioOf.get(n.m.id) === studioPinned) placeTitle(n, colors.text);
  } else if (anyFocus) {
    // names: in an isolation, the usual names stay where they were (only the highlighted people's, the same in
    // every view); then the highlighted people's
    if (iso) {
      placeBaseLabels(false); // (everyone's, the others' grayed like their lines)
      labels.noPlan = true;
    }
    // titles, the same in every view: one held person's films, or where two or more held people meet (a held film
    // counts as holding everyone on it; in a person's graph, they count as held too as soon as anyone is: holding
    // one other person titles only where the two meet). Hovering shows just what pinning it would (the held, and
    // it), its own title first, in the same size and place as at rest.
    const owner = iso?.type === "line" ? graph.byPerson.get(iso.key) : undefined;
    const linesOf = (ts: Target[]) => [...new Set([...ts.flatMap((t) => (t.type === "line" ? [t.line] : t.n.lines)), ...(owner && ts.length ? [owner] : [])])];
    const meeting = (ls: Line[]) =>
      ls.length === 1
        ? ls[0].films
        : [...new Set(ls.flatMap((l) => l.films))]
            .filter((n) => n.lines.filter((l) => ls.includes(l)).length >= 2)
            .sort((a, b) => a.t - b.t); // (in release order, whatever order they were held in)
    const pinnedToo = hover && !held.some((h) => sameTarget(h, hover!)) ? [...held, hover] : held;
    if (hover?.type === "film" && inView(hover.n)) {
      labels.noPlan = false; // (where its title was at rest)
      placeTitle(hover.n, colors.text, titleFont, true); // (on top of everything, as is its plate: see flush below)
      labels.noPlan = !!iso;
    }
    for (const t of held) if (t.type === "film" && inView(t.n)) placeTitle(t.n, colors.text); // (pinned films' titles first)
    const films = meeting(linesOf(pinnedToo));
    for (const l of [...ordered].reverse()) placeName(l, nameFont, colors.text, 6);
    for (const n of films) if (inView(n)) placeTitle(n, colors.text);
  } else placeBaseLabels();
  // every other film's title too, however crowded or far out (last, so the ones above get the best places; not a
  // clicked distributor's view, which titles only its films, nor a film shown as a dot)
  if (!studioPinned) for (const n of graph.nodes) if (inView(n) && !dotted(n)) placeTitle(n, colors.muted);

  labels.flush(() => {
    // the person whose graph it is: their line (in its usual style) and films go above everyone's names
    const subject = iso?.type === "line" ? graph.byPerson.get(iso.key) : undefined;
    if (subject) {
    const s = lineStyle(subject);
    ctx.globalAlpha = s.alpha;
    ctx.beginPath();
    traceLine(subject);
    if (s.style === "bg") softStroke(colors[subject.kind], s.width);
    else inkedStroke(colors[subject.kind], s.width, s.strength);
    noGlow();
    ctx.globalAlpha = 1;
    const mine = subject.films.filter(plated);
    for (const n of mine) {
      ctx.globalAlpha = dimmed(n) ? lerp(1, 0.14, hf) : 1; // (faded like the other films)
      redrawPlate(n, r);
    }
    ctx.globalAlpha = 1;
    drawExits(mine, true);
    }
    // a hovered film's plate and icon above everything too (its title goes in the top layer, after this)
    if (hover?.type === "film" && plated(hover.n)) {
      drawFilms([hover.n], r);
      drawExits([hover.n], true);
    }
  }, () => {
    // every film's plate over the people's tags and leaders (only where some are, else nothing to cover)
    if (!labelHits.some((h) => h.target.type === "line")) return;
    const films = graph.nodes.filter(plated);
    for (const faded of [true, false]) {
      ctx.globalAlpha = faded ? lerp(1, 0.14, hf) : 1;
      drawFilms(films.filter((n) => dimmed(n) === faded), r);
    }
    ctx.globalAlpha = 1;
    drawExits(films, true);
  });
  if (labelFitSteps > 0) fitLabels(labels);
  if (hoverAnimating()) requestDraw();
}

/** The most a graph's heights are stretched to fill the screen (see fitAll). */
const MAX_ASPECT = 12;
/** The zoom level at which the whole graph fits; label budgets grow as you zoom in past it. */
let fitK = 1;
/** The view fitAll last framed the whole graph in (what a company's large name is sized and placed for). */
let homeView: d3.ZoomTransform | null = null;

/** How many people may be named at once: grows with zoom (roughly with the area you're looking at). */
function nameBudget() {
  // (everyone's named: hiding some freed room nowhere useful. Only the overview, of the most prolific 150 or so,
  // names a few, more as you zoom in.)
  if (isoCenter()) return Infinity;
  const z = Math.max(1, transform.k / fitK);
  return Math.round(12 * Math.min(z, 6));
}

/**
 * People in order of relevance for naming:
 * - person isolation: how many films they share with that person, then how prolific they are
 * - film isolation: their tension weight on that film (role, billing), then how prolific they are
 * - landing: how prolific they are
 */
function rankedLines(): Line[] {
  const iso = isoCenter();
  const center = iso?.type === "line" ? graph.byPerson.get(iso.key) : undefined;
  const film = iso?.type === "film" ? graph.byFilm.get(iso.id) : undefined;
  const shared = new Map<Line, number>();
  if (center) for (const f of center.films) for (const l of f.lines) shared.set(l, (shared.get(l) ?? 0) + 1);
  const score = (l: Line) =>
    center ? (shared.get(l) ?? 0) * 1000 + l.total : film ? (l.weights.get(film.m.id) ?? 0) * 1000 + l.total : l.total;
  return graph.lines.filter((l) => !isWire(l)).sort((a, b) => score(b) - score(a));
}

/** A film's plate drawn again, above the line just redrawn over it (which shows through its sprocket holes), with
 *  the same shadow as every other plate. */
function redrawPlate(n: FilmNode, r: number) {
  ctx.fillStyle = plateFill(n);
  if (settings.glow) {
    ctx.shadowColor = colors.shadow;
    ctx.shadowBlur = 5;
    ctx.shadowOffsetX = 1.5;
    ctx.shadowOffsetY = 2;
  }
  ctx.beginPath();
  platePath(ctx, n, r);
  ctx.fill("nonzero");
  noGlow();
}

/**
 * "Printed" type on the background (company names, year numbers): small light-gray capitals with a little bloom,
 * like ink on paper or a transparency. Sized in reference units so it scales with zoom (`z` = screen px per
 * reference px), and only shown once zoomed in a little: it fades in as the text grows from 8 to 10px on screen.
 * Sets the canvas text style; returns the opacity (0 = don't draw).
 */
const PRINT_SIZE = 7, PRINT_SPACING = 2.6; // reference px
function printStyle(size: number, z: number, color = colors.muted, strength = 0.3, fade = true) {
  const alpha = fade ? strength * Math.min(1, Math.max(0, (PRINT_SIZE * z - 8) / 2)) : strength;
  ctx.font = `600 ${size}px ${fonts.print}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = color;
  ctx.globalAlpha = alpha;
  ctx.shadowColor = color;
  ctx.shadowBlur = 1 * z; // shadows are in screen px: scale with the text
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  return alpha;
}

/**
 * Year marks behind the graph: a faint vertical line at the start of each year (fainter ones at each quarter)
 * that reaches only a little beyond the graph and its labels there, so together their ends trace a soft outline
 * around it, with the year at both ends of labeled lines. The outline is the vertical extent of the lines and
 * labels at each x, widened and smoothed so it reads as one blob.
 */
// ---------- production companies ----------
/**
 * One company per film: its distributor (from Wikidata, see scripts/distributors.mjs), or failing that, of the
 * production companies it lists, the one with the most films in the library.
 */
type DistFile = { byImdb: Record<string, { name: string }>; byTmdb: Record<string, { name: string }> };
const studioOf = new Map<string, string>();
/** Each film's distributor (from Wikidata, when one was reliable enough to use). */
const distributorOf = new Map<string, string>();
/** Production companies per TMDB id, for films whose record doesn't list them (scripts/posters.mjs). */
let companiesByTmdb: Record<string, string[]> = {};
/** IMDb id per TMDB id, for films whose record doesn't carry one (scripts/posters.mjs). */
let imdbByTmdb: Record<string, string> = {};
/** A film's production companies (from its record, or the TMDB list for films not in the corpus). */
const productionOf = (m: Movie) => (m.studios?.length ? m.studios : m.tmdb ? (companiesByTmdb[m.tmdb] ?? []) : []);

/**
 * A studio's films on the chart: those it produced (names compared without case). Distribution isn't counted: it
 * shows as the zones, the same in every view. Built once per studio, from the full graph.
 */
const companyIndex = new Map<string, FilmNode[]>();
let companyIndexGraph: Graph | null = null;
function buildCompanyIndex() {
  companyIndex.clear();
  companyIndexGraph = fullGraph;
  const add = (name: string, n: FilmNode) => {
    const k = name.toLowerCase();
    const list = companyIndex.get(k);
    if (!list) companyIndex.set(k, [n]);
    else if (list[list.length - 1] !== n) list.push(n);
  };
  for (const n of fullGraph.nodes) {
    for (const name of new Set(productionOf(n.m).map(companyFamily))) if (name) add(name, n);
  }
}
/** Franchises (scripts/franchises.mjs -> data/<db>/franchises.json): each a set of TMDB ids. They have views like
 *  studios' (as companies, by name: see companyFilms), and are found by search and Random, not in the sidebar. */
const franchises = new Map<string, Set<string>>();
const isFranchise = (name: string) => franchises.has(name);
type FranchiseFile = {
  franchises: { name: string; films: string[] }[];
  films: Record<string, ExternalFilm & { people: Movie["people"]; runtime?: number | null; poster?: string | null; imdb?: string | null; companies?: string[] }>;
};
function loadFranchises(f: FranchiseFile) {
  for (const fr of f.franchises) franchises.set(fr.name, new Set(fr.films));
  const have = new Set([...lib.movies, ...externals].map((m) => m.tmdb).filter(Boolean));
  // (a franchise's or a listed studio's film, e.g. Happy Madison's, that's already here as a director's: always shown)
  const always = new Set([...f.franchises.flatMap((fr) => fr.films), ...Object.keys(f.films)]);
  for (const m of externals) if (m.tmdb && always.has(m.tmdb)) m.franchise = true;
  for (const x of Object.values(f.films)) {
    if (x.poster) posters[x.tmdb] ??= x.poster;
    if (x.runtime) runtimes[x.tmdb] ??= x.runtime;
    if (x.imdb) imdbByTmdb[x.tmdb] ??= x.imdb;
    if (x.companies?.length) companiesByTmdb[x.tmdb] ??= x.companies;
    if (have.has(x.tmdb) || !x.date) continue;
    externals.push({
      id: `tmdb:${x.tmdb}`, title: x.title, originalTitle: x.originalTitle !== x.title ? x.originalTitle : null,
      year: +x.date.slice(0, 4), premiere: x.date, runtimeMin: x.runtime ?? null, rating: null, community: x.rating || null,
      critic: null, genres: [], tags: [], countries: [], studios: [], people: x.people, overview: x.overview, tagline: null,
      imdb: x.imdb ?? null, tmdb: x.tmdb, external: true, votes: x.votes, franchise: true, hasPoster: !!x.poster,
      user: { played: false, playCount: 0, lastPlayed: null, favorite: false, progress: null },
    });
  }
}
/** Franchises with how many of their films are on the chart. */
const franchiseList = () =>
  [...franchises].map(([name, ids]) => ({ name, count: fullGraph.nodes.filter((n) => n.m.tmdb && ids.has(n.m.tmdb)).length })).filter((f) => f.count > 1);

function companyFilms(name: string): FilmNode[] {
  const fr = franchises.get(name);
  if (fr) return fullGraph.nodes.filter((n) => !!n.m.tmdb && fr.has(n.m.tmdb));
  if (companyIndexGraph !== fullGraph) buildCompanyIndex();
  return companyIndex.get(companyFamily(name).toLowerCase()) ?? [];
}
/** Whether a company is one you can go to (search, random, the Roles menu, links): see companyNames. */
let listedCache: { graph: Graph; set: Set<string>; owners: Map<string, string> } | null = null;
function isListed(name: string) {
  if (listedCache?.graph !== fullGraph) {
    const all = companyNames();
    listedCache = {
      graph: fullGraph,
      set: new Set(all.filter((c) => c.listed || c.owner).map((c) => c.name.toLowerCase())),
      owners: new Map(all.filter((c) => c.owner).map((c) => [c.name.toLowerCase(), c.owner!])),
    };
  }
  return listedCache.set.has(companyFamily(name).toLowerCase());
}
/** The director a director's own company stands for (see companyNames), if it's one. */
function companyOwner(name: string): string | undefined {
  isListed(name);
  return listedCache!.owners.get(companyFamily(name).toLowerCase());
}
/** Every company on the chart, by its most common spelling, with how many films. */
function companyNames(): { name: string; count: number; directors: number; listed: boolean; owner?: string }[] {
  if (companyIndexGraph !== fullGraph) buildCompanyIndex();
  const spell = new Map<string, Map<string, number>>();
  for (const n of fullGraph.nodes)
    for (const name of new Set(productionOf(n.m).map(companyFamily)))
      if (name) {
        const k = name.toLowerCase();
        const m = spell.get(k) ?? spell.set(k, new Map()).get(k)!;
        m.set(name, (m.get(name) ?? 0) + 1);
      }
  // (and how many different directors made its films: a company that only ever worked with one is left out of
  // search and random picks)
  return [...spell].map(([k, m]) => {
    const films = companyIndex.get(k) ?? [];
    const per = new Map<string, number>();
    for (const n of films) for (const d of new Set(n.m.people.filter((p) => p.type === "Director").map((p) => p.id))) per.set(d, (per.get(d) ?? 0) + 1);
    // a company's view only shows people with 2+ of its films, so it's only worth going to if at least two
    // directors made two or more films for it (otherwise its view is one director's line, e.g. Lightstorm)
    const repeat = [...per].filter(([, k]) => k >= 2);
    const listed = films.length >= 5 && repeat.length >= 2;
    // a director's own company (Syncopy, Lightstorm): exactly one director made several of its films. It can still
    // be searched for and followed, but it means that director: going to it goes to them.
    const owner = !listed && repeat.length === 1 ? repeat[0][0] : undefined;
    return { name: [...m].sort((a, b) => b[1] - a[1])[0][0], count: films.length, directors: per.size, listed, owner };
  });
}
function assignStudios(movies: Movie[], dist: DistFile | null) {
  const count = new Map<string, number>();
  // (counted and chosen by family: "Warner Bros. Pictures" and "Warner Bros. Entertainment" are one company here)
  for (const m of movies) for (const s of new Set((m.studios ?? []).map(companyFamily))) count.set(s, (count.get(s) ?? 0) + 1);
  const distOf = (m: Movie) => (m.imdb && dist?.byImdb[m.imdb]) || (m.tmdb && dist?.byTmdb[m.tmdb]) || null;
  // a fallback production company takes the name of a distributor it matches, so films land together
  // ("Warner Bros. Pictures" -> "Warner Bros. Entertainment", "TOHO" -> "Toho", "20th Century Fox" -> "20th Century Studios")
  const STOP = new Set(["pictures", "picture", "films", "film", "entertainment", "studios", "studio", "distribution", "corporation", "company", "productions", "the", "international", "motion", "releasing", "inc", "ltd"]);
  const words = (n: string) => n.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w));
  const distCount = new Map<string, number>();
  for (const m of movies) {
    const d = distOf(m);
    if (d) distCount.set(d.name, (distCount.get(d.name) ?? 0) + 1);
  }
  const dists = [...distCount].sort((a, b) => b[1] - a[1]).map(([n]) => ({ n, w: words(n) })).filter((d) => d.w.length);
  const alias = new Map<string, string>();
  const canonical = (studio: string) => {
    let a = alias.get(studio);
    if (a === undefined) {
      const w = new Set(words(studio));
      a = dists.find((d) => d.w.every((x) => w.has(x)))?.n ?? studio;
      alias.set(studio, a);
    }
    return a;
  };
  for (const m of movies) {
    const d = distOf(m);
    if (d) distributorOf.set(m.id, d.name);
    let best: string | undefined = d ? companyFamily(d.name) : undefined;
    if (!best) {
      for (const s of (m.studios ?? []).map(companyFamily)) if (!best || count.get(s)! > count.get(best)!) best = s;
      if (best) best = companyFamily(canonical(best));
    }
    if (best) studioOf.set(m.id, best);
  }
}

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
const refK = () => 1200 / Math.max(1, worldW);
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
/** The company zone under the pointer (when it isn't over a film or person): its films are highlighted. */
let studioHover: string | null = null;
/** A company zone that was clicked: its films stay highlighted (and only its zones show) until it's clicked again. */
let studioPinned: string | null = null;
/** The company whose films are highlighted: the clicked one, else the hovered one. */
const hitCtx = document.createElement("canvas").getContext("2d")!;
/** The company whose zone is at screen point (mx, my), topmost first (the order they were last drawn). */
let drawnStudios: StudioShape[] = [];
function studioAt(mx: number, my: number): string | null {
  if (!settings.studios || !graph) return null;
  const s = transform.k / refK();
  const x = (mx - transform.x) / s, y = (my - transform.y) / s;
  for (let i = drawnStudios.length - 1; i >= 0; i--) {
    const st = drawnStudios[i].studio;
    if (studioPinned && st !== studioPinned) continue; // (faded out while another is clicked)
    if (hitCtx.isPointInPath(drawnStudios[i].path, x, y)) return st;
  }
  return null;
}

function studioShapes(): StudioShape[] {
  const g0 = graph!;
  // shapes appear once the layout has nearly settled, and are rebuilt once more when it stops (rebuilt every
  // frame while it moved, their edges twitched)
  const a = sim && !PRESETTLE ? sim.alpha() : 0;
  if (a > 0.08) return [];
  const phase = sim && a > sim.alphaMin() ? "near" : "done";
  // traced finer as you zoom in (in steps, so zooming doesn't retrace constantly), so edges stay smooth
  const detail = Math.min(4, Math.max(1, 2 ** Math.round(Math.log2(Math.max(1, transform.k / refK())))));
  // (once settled, the films' positions too, so anything that moves them afterwards retraces the zones)
  let where = "";
  if (phase === "done") {
    let h = 0;
    for (const n of g0.nodes) h = (h * 31 + Math.round(n.x! * 4) * 7 + Math.round(n.y * 4)) | 0;
    where = String(h);
  }
  const key = `${refK()}|${aspect}|${detail}|${phase}|${where}|${studioPinned ?? ""}`;
  if (studioCache && studioCache.graph === g0 && studioCache.key === key) return studioCache.shapes;

  const R = 15, REACH = 2 * R; // a lone film's blob radius (reference px); bumps reach 2R
  const LEVEL = (1 - 1 / 4) ** 2; // a bump's value at distance R: the contour level
  const TUBE = LEVEL / (1 - 0.55 ** 2 / 4) ** 2; // tube weight giving a band ~0.55R wide each side
  const OUTLINE = (1 - ((R + 9) / REACH) ** 2) ** 2; // a lone film's field 9px beyond its edge
  const K = refK();
  const rx = (n: FilmNode) => n.x! * K, ry = (n: FilmNode) => n.y * K * aspect;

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
      if (s === studioPinned) join(a, b);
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
  if (studioPinned) {
    let g = groups.get(studioPinned);
    for (const n of g0.nodes)
      if (studioOf.get(n.m.id) === studioPinned) {
        if (!g) groups.set(studioPinned, (g = { films: new Set(), tube: [], runs: [] }));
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
        if (g === groups.get(studioPinned ?? "")) join(fs[i], fs[j]);
        const n = Math.ceil(d / (R * 0.15));
        for (let k = 1; k < n; k++) g.tube.push([ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n]);
      }
  }

  // connections: a clicked company's pieces all joined up, along timelines where someone's line runs from a film
  // in one piece to a film in another (shortest first), then for any still apart, the shortest straight band
  // between them
  const pg = studioPinned ? groups.get(studioPinned) : undefined;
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

/** A company's name without the generic words ("Warner Bros. Entertainment" -> "Warner Bros."). */
const STUDIO_WORDS = /\b(motion pictures?|pictures?|studios?|entertainment|films?|distribution|distributors?|releasing|corporation|corp\.?|company|co\.|productions?|international|inc\.?|ltd\.?|llc)(?=\W|$)/gi;
function studioLabel(name: string) {
  const short = name.replace(STUDIO_WORDS, " ").replace(/\s*[,&]\s*$/, "").replace(/\s+/g, " ").trim();
  return short.length >= 2 ? short : name;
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

function drawStudios() {
  const now = performance.now();
  // (after a pause between frames, step as if from the previous frame, so an easing starts smoothly)
  const gap = (now - pressAt) / 1000;
  pressStep = pressAt && gap < 0.1 ? gap : 0.016;
  pressAt = now;
  if (!graph?.nodes.length) return;
  // biggest companies first, so smaller shapes lie on top of them where they overlap; but the companies of
  // whatever you're looking at (the hovered film or person, else the isolated one) go on top of everything
  const t = preview() ?? held[held.length - 1] ?? null;
  const c = isoCenter();
  const films: FilmNode[] = t
    ? t.type === "film" ? [t.n] : t.line.films
    : c?.type === "film" ? [graph.byFilm.get(c.id)].filter(Boolean) as FilmNode[] : c?.type === "line" ? graph.byPerson.get(c.key)?.films ?? [] : [];
  const mine = new Set(films.map((n) => studioOf.get(n.m.id)).filter(Boolean));
  const shapes = [...studioShapes()].sort((a, b) => +mine.has(a.studio) - +mine.has(b.studio) || +(a.studio === studioHover) - +(b.studio === studioHover) || b.size - a.size);
  drawnStudios = shapes;
  const focusCo = studioPinned ?? studioHover;
  for (const st of new Set(shapes.map((sh) => sh.studio)))
    zoneVis.set(st, easeToward(zoneVis.get(st) ?? 1, !focusCo || st === focusCo ? 1 : 0));
  const vis = (st: string) => zoneVis.get(st) ?? 1;
  const s = transform.k / refK();
  const big = new Path2D();
  big.rect(-1e6, -1e6, 2e6, 2e6);
  ctx.save();
  ctx.translate(transform.x, transform.y);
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
    const p = pressOf(sh.studio, sh.studio === studioHover || sh.studio === studioPinned);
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
  ctx.translate(transform.x, transform.y);
  ctx.scale(s, s);
  if (printStyle(FONT, s) <= 0.01) shapes.length = 0;
  ctx.font = `500 ${FONT}px ${fonts.display}`;
  ctx.globalAlpha *= studioNamesAlpha(); // (fading out while a company's large name fades in: see drawStudioTitle)
  const nameAlpha = ctx.globalAlpha;
  const titled = nameAlpha <= 0.01;
  const placed: { x: number; y: number; studio: string }[] = [];
  const vx0 = -transform.x / s, vy0 = -transform.y / s, vx1 = (W - transform.x) / s, vy1 = (H - transform.y) / s; // view, in reference px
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
const activeStudio = () => studioPinned;
/** How visible each company's large name is (0-1), eased like the zones' press (see pressOf). */
const titleFade = new Map<string, number>();
/** Where each company's large name is printed, in the graph's own coordinates: the arc's apex (wx, wy), which way
 *  it bows, and its width and type size in background units (kept until it has faded out). */
type TitleSpot = { wx: number; wy: number; top: boolean; arc: number; size: number };
const titleSpot = new Map<string, TitleSpot>();

function drawStudioTitle() {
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
function arcLetters(chars: string[], ax: number, ay: number, arc: number, size: number, top: boolean, z = transform.k / refK()) {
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
  const v = homeView ?? transform;
  const z = v.k / refK();
  const at = (n: FilmNode) => [v.x + v.k * n.x!, v.y + v.k * aspect * n.y] as [number, number];
  const ins = panelInsets();
  const x0 = ins.l + 12, x1 = W - ins.r - 12, y0 = AXIS_H + ins.t + 12, y1 = H - ins.b - 12;
  const pts = films.map(at);
  const fx0 = d3.min(pts, (p) => p[0])!, fx1 = d3.max(pts, (p) => p[0])!;
  const size = Math.min(30, (x1 - x0) / (chars.length * 1.5));
  const arc = Math.min(x1 - x0 - size, Math.max((fx1 - fx0) * 0.75, chars.length * size * 1.4));
  const ax = Math.min(Math.max((fx0 + fx1) / 2, x0 + arc / 2), x1 - arc / 2);
  // every film under the arc, anyone's
  const near = graph.nodes.map(at).filter(([x]) => Math.abs(x - ax) <= arc / 2 + size);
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
  return { wx: (ax - v.x) / v.k, wy: (ay - v.y) / (v.k * aspect), top, arc: arc / z, size: size / z };
}

function drawStudioName(name: string, fade: number) {
  if (!graph?.nodes.length || fade <= 0.01) return;
  const chars = [...studioLabel(name).toUpperCase()];
  let spot = titleSpot.get(name);
  if (!spot) {
    const films = graph.nodes.filter((n) => studioOf.get(n.m.id) === name);
    if (!films.length) return;
    titleSpot.set(name, (spot = placeStudioName(chars, films)));
  }
  // printed on the background: from here on it moves and scales only with the view, like the zones
  const z = transform.k / refK();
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
  for (const l of arcLetters(chars, transform.x + transform.k * spot.wx, transform.y + transform.k * aspect * spot.wy, spot.arc * z, size, spot.top)) {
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
function drawYearGrid() {
  if (!graph) return;
  // printed on the background: lengths and type are in the same reference units as the company shapes, so the
  // marks scale as you zoom
  const z = transform.k / refK();
  const EXT = 26 * z; // how far a year line reaches either side of a timeline it crosses
  const MERGE = 14 * z; // stretches closer than this join up
  /** The stretches of a vertical line at x that lie near timelines. */
  const stretches = (x: number) => {
    const ys: number[] = [];
    for (const l of graph!.lines) {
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
  for (const y of years) {
    const x = sxw(y.x0);
    if (x < -20 || x > W + 20 || x - last < 2) continue;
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

function haloText(s: string, x: number, y: number, color: string) {
  ctx.lineWidth = 3;
  ctx.strokeStyle = colors.bg;
  ctx.strokeText(s, x, y);
  ctx.fillStyle = color;
  ctx.fillText(s, x, y);
}

// ---------- hit testing ----------
function hitTest(mx: number, my: number): Target | null {
  if (!graph) return null; // still loading
  if (my < AXIS_H) return null;
  // names and titles are clickable too
  const label = labelHits.find(({ box, diag, rect }) => {
    if (rect) return inRect(rect, mx, my, 1);
    const [px, py] = diag ? toDiag(mx, my, diag) : [mx, my];
    return px >= box[0] && px <= box[2] && py >= box[1] && py <= box[3];
  });
  if (label) return label.target;
  // bundles: anywhere on the bar
  for (const n of graph.nodes) {
    const h = barHalf(n);
    if (h >= 0.5 && Math.abs(mx - sx(n)) <= 6 && Math.abs(my - sy(n)) <= h + 6) return { type: "film", n };
  }
  const k = transform.k;
  if (quadDirty) rebuildQuadtree();
  const n = quadtree.find((mx - transform.x) / k, (my - transform.y) / k, 7 / k);
  if (n) return { type: "film", n };

  // lines: test the drawn spline itself; a tight tolerance first, then a looser one; stronger roles first
  const candidates = graph.lines
    .filter((l) => !isWire(l) && l.films.length > 1 && mx >= sx(l.films[0]) - 8 && mx <= sx(l.films[l.films.length - 1]) + 8)
    .sort((a, b) => STYLE[b.kind].order - STYLE[a.kind].order);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  try {
    for (const width of [4, 10]) {
      ctx.lineWidth = width;
      for (const l of candidates) {
        const path = new Path2D();
        traceLine(l, path);
        if (ctx.isPointInStroke(path, mx, my)) return { type: "line", line: l };
      }
    }
    // (then the wire through the films nobody's on: hovered for its hint, but nothing to click, see isWire)
    for (const l of graph.lines)
      if (isWire(l)) {
        ctx.lineWidth = 8;
        const path = new Path2D();
        traceLine(l, path);
        if (ctx.isPointInStroke(path, mx, my)) return { type: "line", line: l };
      }
  } finally {
    ctx.restore();
  }
  return null;
}

const swatch = (k: Kind) => `<svg class="swatch" width="18" height="6"><line x1="1" y1="3" x2="17" y2="3" class="sw-${k}" /></svg>`;

// ---------- panel ----------
const panel = $("panel");
const panelBody = $("panelBody");

/** Hold these films and people. The panel keeps showing the view's own page (`details` false: the caller shows
 *  it); someone else's shows only while they're hovered (see previewCard). On a touch screen, with no hover, the
 *  one just tapped is shown instead (their card, until you tap empty space). */
function select(ts: Target[], details = true, picked?: Target) {
  const added = ts.length > held.length;
  held = ts;
  lastPicked = added ? (picked ?? null) : null;
  relabel = true; // labels are placed afresh for what's held (see draw)
  const t = added && touchInput ? (picked ?? held[held.length - 1]) : undefined;
  const c = t ? toIso(t) : isoCenter();
  if (!details) {
    // (shown by the caller)
  } else if (c) showDetails(c);
  else panel.classList.remove("open"); // (an overview: nobody's page to go back to)
  requestDraw();
}


function personLink(_kind: Kind, id: string, name: string) {
  // (people whose roles are hidden are links too: following one switches their role on)
  const l = fullGraph.byPerson.get(id) ?? everyone().byPerson.get(id);
  return l ? `<a href="#" data-line="${l.key}" class="person">${esc(name)}</a>` : esc(name);
}

/** A film's panel header (title, date and runtime, watched; the poster beside it): the panel, and the hover card. */
function filmHead(n: FilmNode, posterSize = "w342", roles = false, credits = "", links = "") {
  const m = n.m;
  // watched or not: just the film-strip icon, at the start of the date line (its title says which)
  const statusIcon = `<span class="status-icon" title="${esc(m.user.played && !m.external ? tips.status.watched : tips.status.unwatched)}">${strip(m.external ? "missing" : m.user.played ? "seen" : "unseen")}</span>`;
  const poster = m.tmdb ? posters[m.tmdb] : undefined;
  // (the hover card also lists who's on it, by role, like the person card's role list)
  const who = roles
    ? `<table class="sheet">${ROLES.map((k) => {
        const names = n.lines.filter((l) => (l.roles.get(m.id) ?? [l.kind]).includes(k)).map((l) => l.name);
        return names.length ? `<tr><td>${swatch(k)}${esc(names.join(", "))}</td></tr>` : "";
      }).join("")}</table>`
    : "";
  return `
    <div class="head">
      <div>
        <h2>${esc(m.title)}</h2>
        <p class="meta">${statusIcon}${[fmtDate(n.t), m.runtimeMin && `${m.runtimeMin} min`, m.rating].filter(Boolean).map((x) => `<span class="nw">${esc(String(x))}</span>`).join(" · ")}${m.user.favorite ? " · ★" : ""}</p>
        ${who}
        ${credits}
      </div>
      <div class="poster-col">
        ${poster ? `<a class="photo-frame" href="https://www.themoviedb.org/movie/${m.tmdb}" target="_blank" rel="noopener" title="TMDB" style="--src:url(https://image.tmdb.org/t/p/${posterSize}${poster})"><img class="photo" alt="" src="https://image.tmdb.org/t/p/${posterSize}${poster}" /></a>` : ""}
        ${links ? `<p class="links under">${links}</p>` : ""}
      </div>
    </div>`;
}

function filmHtml(n: FilmNode) {
  const m = n.m;
  // each person once, under their highest role (director first, producer last), and only people who are in the
  // database (so every name listed can be followed)
  const RANK: Kind[] = ["director", "writer", "actor", "cinematographer", "editor", "composer", "production", "costume", "vfx", "casting", "producer"];
  const placed = new Set<string>();
  const known = (id: string) => fullGraph.byPerson.has(id) || everyone().byPerson.has(id);
  const byRole = new Map<Kind, { id: string; name: string }[]>();
  // a person with several roles on it goes under their main role if it's one of them (Andrew Lloyd Webber:
  // composer, though also writer and producer here), otherwise their highest-ranked one
  const rolesOn = new Map<string, Set<Kind>>();
  for (const p of m.people) for (const k of RANK) if (p.type === ROLE_TYPE[k]) (rolesOn.get(p.id) ?? rolesOn.set(p.id, new Set()).get(p.id)!).add(k);
  const roleFor = (id: string) => {
    const mine = rolesOn.get(id)!;
    const main = (fullGraph.byPerson.get(id) ?? everyone().byPerson.get(id))?.kind;
    if (mine.has("director") && !known(id)) return "director"; // (someone not in the database: shown as director)
    return main && mine.has(main) && main !== "producer" ? main : RANK.find((k) => mine.has(k))!;
  };
  for (const kind of RANK)
    for (const p of m.people) {
      // (directors are always shown, even when they aren't in the database: then just their name, no link)
      if (p.type !== ROLE_TYPE[kind] || placed.has(p.id) || (!known(p.id) && kind !== "director") || roleFor(p.id) !== kind) continue;
      placed.add(p.id);
      (byRole.get(kind) ?? byRole.set(kind, []).get(kind)!).push(p);
    }
  const credits = (kind: Kind, limit: number) =>
    (byRole.get(kind) ?? []).slice(0, limit).map((p) => personLink(kind, p.id, p.name)).join(", ");
  // (no role-color swatches: they took width the names need)
  const row = (_kind: Kind | null, k: string, v: string) => (v ? `<dt>${k}</dt><dd>${v}</dd>` : "");
  // under the title, beside the poster: who directed it and the companies behind it (each once, whether it
  // produced or distributed it), with no labels
  const zone = studioOf.get(m.id);
  const link = (c: string) => (isListed(c) ? `<a href="#" class="person" data-company="${esc(companyFamily(c))}">${esc(c)}</a>` : esc(c));
  const dist = distributorOf.get(m.id);
  const companies: string[] = [];
  // (only companies you can go to: not directors' own companies, which just mean the director, nor ones with
  // too few films here to have a view)
  for (const c of [...productionOf(m), ...(dist ? [dist] : []), ...(zone ? [zone] : [])])
    if (isListed(c) && !companyOwner(c) && !companies.some((x) => companyFamily(x).toLowerCase() === companyFamily(c).toLowerCase())) companies.push(c);
  // the same links for every film, under the companies: TMDB, IMDb when known, and Jellyfin for a film in your library
  const imdbId = m.imdb ?? (m.tmdb ? imdbByTmdb[m.tmdb] : undefined);
  const links = [
    m.tmdb && `<a href="https://www.themoviedb.org/movie/${m.tmdb}" target="_blank" rel="noopener">TMDB</a>`,
    imdbId && `<a href="https://www.imdb.com/title/${imdbId}/" target="_blank" rel="noopener">IMDb</a>`,
    !m.external && lib.server && `<a href="${lib.server}/web/#/details?id=${m.id}" target="_blank" rel="noopener">Jellyfin</a>`,
  ].filter(Boolean).join("");
  // the franchises it's part of (each a link to its view)
  const partOf = m.tmdb ? [...franchises].filter(([, ids]) => ids.has(m.tmdb!)).map(([name]) => name) : [];
  const top = `
    ${credits("director", 4) ? `<p class="who-line">${credits("director", 4)}</p>` : ""}
    ${companies.map((c) => `<p class="who-line co">${link(c)}</p>`).join("")}
    ${links ? `<p class="links under">${links}</p>` : ""}`;
  // everything else below, labeled (scrolls if it doesn't fit, without a scrollbar)
  return `${filmHead(n, "w342", false, top)}
    <div class="scroll scrolls">
    <dl>
      ${row("writer", "Writers", credits("writer", 6))}
      ${row("cinematographer", "Camera", credits("cinematographer", 3))}
      ${row("editor", "Editing", credits("editor", 3))}
      ${row("composer", "Music", credits("composer", 3))}
      ${row("production", "Design", credits("production", 3))}
      ${row("costume", "Costumes", credits("costume", 3))}
      ${row("producer", "Producers", credits("producer", 6))}
      ${row("casting", "Casting", credits("casting", 3))}
      ${row("vfx", "VFX", credits("vfx", 3))}
      ${row("actor", "Cast", credits("actor", 12))}
      ${row(null, "Part of", partOf.map((f) => `<a href="#" class="person" data-company="${esc(f)}">${esc(f)}</a>`).join(", "))}
      ${row(null, "Critics", m.critic != null ? `${m.critic}%` : "")}
    </dl>
    </div>`;
}

/**
 * The key for watched / unwatched / not in the corpus: a one-hole strip of film like the graph's plates (solid
 * when watched, paper when not), half holes where it's cut.
 */
function strip(kind: "seen" | "unseen" | "missing") {
  // (round holes for every kind, like the graph)
  const hole = "M4 5.8 a2.2 2.2 0 1 0 0.001 0 Z";
  const top = "M1.8 0 a2.2 2.2 0 0 0 4.4 0 Z";
  const bottom = "M1.8 16 a2.2 2.2 0 0 1 4.4 0 Z";
  return `<svg class="strip ${kind}" viewBox="0 0 8 16" width="8" height="16" aria-hidden="true"><path fill-rule="evenodd" d="M0 0 H8 V16 H0 Z ${hole} ${top} ${bottom}"/></svg>`;
}

/** A franchise's panel: its name, years and watched tally, and its films in order (oldest first, as a series). */
function franchiseHtml(name: string) {
  const films = [...companyFilmsAll(name)].sort((a, b) => a.t - b.t);
  const watched = films.filter((n) => n.m.user.played && !n.m.external).length;
  const y0 = films[0]?.year, y1 = films[films.length - 1]?.year;
  return `
    <div class="head">
      <div>
        <p class="kind">Franchise</p>
        <h2>${esc(name)}</h2>
        ${y0 ? `<p class="life">${y0}${y1 !== y0 ? ` – ${y1}` : ""}</p>` : ""}
        <p class="meta"><span class="status-icon" title="watched">${strip("seen")}</span>${watched}/${films.length}</p>
      </div>
    </div>
    <div class="scroll scrolls">
      <dl class="filmo">
        ${films
          .map((n) => `<dt>${n.year}</dt><dd>${strip(n.m.user.played && !n.m.external ? "seen" : "unseen")}<a href="#" class="person" data-film="${n.m.id}">${esc(n.m.title)}</a></dd>`)
          .join("")}
      </dl>
    </div>`;
}

/** Details and logos for studios (scripts/studios.mjs -> data/<db>/studios.json), by family name, lowercase. */
type StudioInfo = {
  name: string; tmdb: number | null; logo: string | null; hq: string | null; country: string | null; parent: string | null;
  website: string | null; summary: string | null; founded?: number | null; dissolved?: number | null; founders?: string[]; wiki?: string;
};
let studioInfo: Record<string, StudioInfo> = {};
/** A logo's address: TMDB's image CDN, or Wikimedia Commons for the few TMDB lacks. */
const logoUrl = (logo: string) =>
  logo.startsWith("tmdb:")
    ? `https://image.tmdb.org/t/p/w300${logo.slice(5)}`
    : `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(logo.slice(8))}?width=300`;

/** A studio's panel: its logo, name, years, where it's based, who founded it and who owns it, its links and
 *  watched tally; below, Wikipedia's summary and the films it made, newest first. */
function companyHtml(name: string) {
  if (isFranchise(name)) return franchiseHtml(name);
  const films = [...companyFilmsAll(name)].sort((a, b) => b.t - a.t);
  const watched = films.filter((n) => n.m.user.played && !n.m.external).length;
  const info = studioInfo[companyFamily(name).toLowerCase()];
  const years = info?.founded ? `${info.founded} – ${info.dissolved ?? ""}` : "";
  const facts = [
    info?.hq && esc(info.hq),
    info?.founders?.length && `Founded by ${esc(info.founders.join(", "))}`,
    info?.parent && companyFamily(info.parent) !== companyFamily(name) && `Part of ${isListed(info.parent) ? `<a href="#" class="person" data-company="${esc(companyFamily(info.parent))}">${esc(info.parent)}</a>` : esc(info.parent)}`,
  ].filter(Boolean);
  const links = [
    info?.wiki && `<a href="https://en.wikipedia.org/wiki/${encodeURIComponent(info.wiki)}" target="_blank" rel="noopener">Wikipedia</a>`,
    info?.tmdb && `<a href="https://www.themoviedb.org/company/${info.tmdb}" target="_blank" rel="noopener">TMDB</a>`,
    info?.website && `<a href="${esc(info.website)}" target="_blank" rel="noopener">Website</a>`,
  ].filter(Boolean).join("");
  return `
    <div class="head co-head">
      <div>
        ${info?.logo ? `<img class="co-logo" alt="" src="${logoUrl(info.logo)}" onerror="this.remove()" />` : ""}
        <h2>${esc(name)}</h2>
        ${years ? `<p class="life">${years}</p>` : ""}
        <p class="meta"><span class="status-icon" title="watched">${strip("seen")}</span>${watched}/${films.length}</p>
        ${facts.map((f) => `<p class="who-line co">${f}</p>`).join("")}
        ${links ? `<p class="links under">${links}</p>` : ""}
      </div>
    </div>
    <div class="scroll scrolls">
      ${info?.summary ? `<p class="bio">${esc(info.summary)}</p>` : ""}
      <dl class="filmo">
        ${films
          .map((n) => `<dt>${n.year}</dt><dd>${strip(n.m.user.played && !n.m.external ? "seen" : "unseen")}<a href="#" class="person" data-film="${n.m.id}">${esc(n.m.title)}</a></dd>`)
          .join("")}
      </dl>
    </div>`;
}

/** Birth/death years and photo per person (scripts/people.mjs -> data/<db>/people.json). */
type PersonInfo = { born: number | null; died: number | null; photo: string | null; tmdb?: string };
let peopleInfo: Record<string, PersonInfo> = {};
/** TMDB poster path per film (scripts/posters.mjs -> data/<db>/posters.json). */
let posters: Record<string, string> = {};

/** A person's panel header (name, years, roles, watched; the photo beside it): the panel, and the hover card. */
function personHead(l: Line, photoSize = "w342", links = "") {
  const info = peopleInfo[l.key];
  const all = new Map<string, FilmNode>();
  for (const n of [...l.films, ...(l.extra ?? [])]) all.set(n.m.id, n);
  const films = [...all.values()];
  const watched = films.filter((n) => n.m.user.played).length;
  const perRole = new Map<Kind, number>();
  for (const n of films) for (const k of l.roles.get(n.m.id) ?? [l.kind]) perRole.set(k, (perRole.get(k) ?? 0) + 1);
  const roles = [...perRole].sort((a, b) => b[1] - a[1]);
  const life = info && (info.born || info.died) ? `${info.born ?? "?"} – ${info.died ?? ""}` : "";
  return `
    <div class="head">
      <div>
        <h2>${esc(l.name)}</h2>
        ${life ? `<p class="life">${life}</p>` : ""}
        <p class="meta"><span class="status-icon" title="watched">${strip("seen")}</span>${watched}/${films.length}</p>
        <p class="who-line roles-line">${roles.map(([k, n]) => `<span class="nw">${swatch(k)}${ROLE_LABEL[k]} (${n})</span>`).join("<br>")}</p>
        ${links ? `<p class="links under">${links}</p>` : ""}
      </div>
      ${info?.photo ? `<a class="photo-frame" ${info.tmdb ? `href="https://www.themoviedb.org/person/${info.tmdb}" target="_blank" rel="noopener" title="TMDB"` : ""} style="--src:url(https://image.tmdb.org/t/p/${photoSize}${info.photo})"><img class="photo" alt="" src="https://image.tmdb.org/t/p/${photoSize}${info.photo}" /></a>` : ""}
    </div>`;
}

function lineHtml(l: Line) {
  const info = peopleInfo[l.key];
  // the external link under their roles, as a film's are under its companies
  const links = info?.tmdb ? `<a href="https://www.themoviedb.org/person/${info.tmdb}" target="_blank" rel="noopener">TMDB</a>` : "";
  // their films below, newest first: year, title (each a link), and their role on it when they have several
  const all = new Map<string, FilmNode>();
  for (const n of [...l.films, ...(l.extra ?? [])]) all.set(n.m.id, n);
  const films = [...all.values()].sort((a, b) => b.t - a.t);
  const multi = new Set(films.flatMap((n) => l.roles.get(n.m.id) ?? [l.kind])).size > 1;
  return `${personHead(l, "w342", links)}
    <div class="scroll scrolls">
    <dl class="filmo">
      ${films
        .map((n) => {
          const roles = (l.roles.get(n.m.id) ?? [l.kind]).map((k) => ROLE_LABEL[k]).join(", ");
          return `<dt>${n.year}</dt><dd>${strip(n.m.user.played && !n.m.external ? "seen" : "unseen")}${fullGraph.byFilm.has(n.m.id) ? `<a href="#" class="person" data-film="${n.m.id}">${esc(n.m.title)}</a>` : esc(n.m.title)}${multi ? ` <span class="role">${esc(roles)}</span>` : ""}</dd>`;
        })
        .join("")}
    </dl>
    </div>`;
}

panelBody.addEventListener("click", (e) => {
  const co = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[data-company]");
  if (co) {
    e.preventDefault();
    goCompany(co.dataset.company!);
    return;
  }
  const a = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[data-line], a[data-film]");
  if (!a) return;
  e.preventDefault();
  const t = panelTarget(a);
  // (someone or something not in this graph: nothing to pin, so it's opened instead)
  if (!t) return openPanelLink(a);
  // a second tap on what's pinned opens it (phones don't reliably send double-clicks: see hitAt)
  if (touchInput && lastPicked && sameTarget(lastPicked, t) && allPinned(t)) return openPanelLink(a);
  // pinned (or let go) as clicking it in the graph does; the panel stays as it is
  studioPinned = null;
  select(togglePin(t), false, t);
});
// Names and films in the panel act as in the graph: hovering one highlights it there, clicking pins it,
// double-clicking opens its graph.
/** A panel link's film or person in the current graph (null if they aren't in it). */
function panelTarget(a: HTMLElement): Target | null {
  if (a.dataset.line) {
    const line = graph.byPerson.get(a.dataset.line);
    return line ? { type: "line", line } : null;
  }
  const n = a.dataset.film ? graph.byFilm.get(a.dataset.film) : undefined;
  return n ? { type: "film", n } : null;
}
function openPanelLink(a: HTMLElement) {
  if (a.dataset.line) goPerson(a.dataset.line);
  else go({ type: "film", n: filmNode(a.dataset.film!)! });
}
panelBody.addEventListener("dblclick", (e) => {
  const a = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[data-line], a[data-film]");
  if (a) openPanelLink(a);
});
panelBody.addEventListener("pointerdown", (e) => (touchInput = e.pointerType === "touch"));
panelBody.addEventListener("mouseover", (e) => {
  const a = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[data-line], a[data-film]");
  requestHover(a ? panelTarget(a) : null);
});
panelBody.addEventListener("mouseleave", () => requestHover(null));

/** Panel for the isolation's center, always drawn from the full graph so it lists complete credits. */
function showDetails(c: IsoCenter | null) {
  previewing = null;
  panel.classList.remove("temp");
  if (c?.type === "company") {
    panelBody.innerHTML = companyHtml(c.name);
    panel.classList.add("open");
    markOverflow();
    return;
  }
  const n = c?.type === "film" ? filmNode(c.id) : undefined;
  const l = c?.type === "line" ? personLine(c.key) : undefined;
  if (!n && !l) return; // nothing to show: keep showing the last one
  panelBody.innerHTML = n ? filmHtml(n) : lineHtml(l!);
  panel.classList.add("open");
  panelBody.scrollTop = 0;
  markOverflow();
}
/** Whose card the panel is showing in place of the view's own, while they're hovered on the graph. */
let previewing: string | null = null;
/** Show a hovered film's or person's card in the panel for as long as they're hovered (lifted on a heavier shadow,
 *  as it's only for the moment), then the view's own page again. */
function previewCard(t: Target | null) {
  const key = t ? isoKey(toIso(t)) : null;
  if (key === previewing) return;
  const cur = isoCenter();
  if (!t || (cur && isoKey(cur) === key)) {
    if (previewing !== null) showDetails(cur);
    return;
  }
  const n = t.type === "film" ? filmNode(t.n.m.id) : undefined;
  const l = t.type === "line" ? personLine(t.line.key) : undefined;
  if (!n && !l) return;
  panelBody.innerHTML = n ? filmHtml(n) : lineHtml(l!);
  panel.classList.add("open", "temp");
  panelBody.scrollTop = 0;
  markOverflow();
  previewing = key;
}
/** The panel fades out at the bottom only when there's more of it than fits. */
function markOverflow() {
  const sc = panelBody;
  // fades at whichever ends have more text past them (the bottom one goes once you scroll to the end; a top one
  // appears once you've scrolled down)
  const more = sc.scrollHeight > sc.clientHeight + 1;
  sc.classList.toggle("overflowing", more && sc.scrollTop + sc.clientHeight < sc.scrollHeight - 1);
  sc.classList.toggle("scrolled", more && sc.scrollTop > 1);
}
panelBody.addEventListener("scroll", markOverflow, true);
new ResizeObserver(markOverflow).observe(panel);
// the text below the header is a link to the film's or person's TMDB page; links inside it (people, companies)
// still go where they point, and everything above it works as usual
panel.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  if (t.closest("a") || !t.closest(".scroll.linky")) return;
  const a = panelBody.querySelector<HTMLAnchorElement>(".links a");
  if (a) window.open(a.href, "_blank", "noopener");
});

// ---------- zoom & pointer ----------
const zoom = d3
  .zoom<HTMLCanvasElement, unknown>()
  .scaleExtent([0.02, 60])
  .clickDistance(6) // (a click that moves a few pixels is still a click, not a tiny drag)
  // shift+wheel is reserved for vertical stretch
  .filter((e) => (!e.ctrlKey || e.type === "wheel") && !e.button && !(e.type === "wheel" && e.shiftKey))
  .on("zoom", (e) => {
    transform = e.transform;
    if (e.sourceEvent) (userMoved = true), (labelFitSteps = 0);
    requestDraw();
  });

function setView(t: d3.ZoomTransform, duration = 0, onEnd?: () => void) {
  const sel = d3.select(canvas);
  if (duration) sel.transition().duration(duration).call(zoom.transform as any, t).on("end", () => onEnd?.());
  else {
    sel.call(zoom.transform as any, t);
    onEnd?.();
  }
}

/**
 * Labels are sized in pixels, so the fit can't know their extent up front. After a fit, the next frames
 * measure how far labels stick out beyond the films on each side, and the fit reserves that much room from
 * then on (so the automatic fit while settling agrees with it instead of fighting it). It only refits when
 * the needed room changes noticeably.
 */
let labelFitSteps = 0;
let fitMargins = { l: 20, r: 20, t: 12, b: 12 };
function resetFitMargins() {
  fitMargins = trail.length ? { l: 190, r: 190, t: 60, b: 60 } : { l: 40, r: 40, t: 44, b: 44 };
  capFitMargins(fitMargins);
}
/** Room kept for labels: at most 35% of the width each side and 30% of the height (on a phone, much less: the
 *  graph comes first there, and labels near the edges can be panned to). */
function capFitMargins(m: typeof fitMargins) {
  const ins = panelInsets();
  const narrow = W <= 700 || H <= 500; // (phones, either way up: see style.css)
  const w = narrow ? W * 0.1 : W * 0.35, h = narrow ? (H - ins.t - ins.b) * 0.1 : H * 0.3;
  m.l = Math.min(m.l, w); m.r = Math.min(m.r, w); m.t = Math.min(m.t, h); m.b = Math.min(m.b, h);
}
function fitLabels(labels: Labeler) {
  labelFitSteps--;
  const PAD = 40; // extra breathing room beyond the measured labels (labels shift a little once it settles)
  let nx0 = Infinity, nx1 = -Infinity, ny0 = Infinity, ny1 = -Infinity;
  const ys = graph.nodes.map((n) => n.y).sort((p, q) => p - q);
  const lo = trail.length ? -Infinity : d3.quantileSorted(ys, 0.02)!, hi = trail.length ? Infinity : d3.quantileSorted(ys, 0.98)!;
  for (const n of graph.nodes) {
    if (n.y < lo || n.y > hi) continue;
    const x = sx(n), y = sy(n);
    nx0 = Math.min(nx0, x); nx1 = Math.max(nx1, x); ny0 = Math.min(ny0, y); ny1 = Math.max(ny1, y);
  }
  if (!isFinite(nx0)) return;
  let lx0 = nx0, lx1 = nx1, ly0 = ny0, ly1 = ny1;
  for (const r of [...labels.nameRects, ...labels.titleRects]) {
    const ex = Math.abs(r.hw * r.c) + Math.abs(r.hh * r.s), ey = Math.abs(r.hw * r.s) + Math.abs(r.hh * r.c);
    lx0 = Math.min(lx0, r.cx - ex); lx1 = Math.max(lx1, r.cx + ex);
    ly0 = Math.min(ly0, r.cy - ey); ly1 = Math.max(ly1, r.cy + ey);
  }
  const m = { l: PAD + nx0 - lx0, r: PAD + lx1 - nx1, t: PAD + ny0 - ly0, b: PAD + ly1 - ny1 };
  capFitMargins(m);
  const changed = (["l", "r", "t", "b"] as const).some((k) => Math.abs(m[k] - fitMargins[k]) > 6);
  if (!changed) {
    labelFitSteps = 0;
    return;
  }
  fitMargins = m;
  fitAll(200, true);
}

/** Vertical extent; with `robust`, ignore the outermost 2% so a few stray chains don't squash the rest. */
function yExtent(films: FilmNode[], robust = false) {
  const ys = films.map((n) => n.y).sort((a, b) => a - b);
  const p = robust && ys.length > 50 ? 0.02 : 0;
  const y0 = d3.quantileSorted(ys, p)!;
  const y1 = d3.quantileSorted(ys, 1 - p)!;
  return { mid: (y0 + y1) / 2, h: Math.max(1, y1 - y0) };
}

/** Fit the whole timeline: width sets the zoom, then vertical stretch is chosen so the height fills the screen. */
/**
 * The parts of the canvas covered by the floating panels (px from each edge), so fitting frames the graph in the
 * open area: the sidebar on the right (or along the bottom on narrow screens) and the search row along the top,
 * and (beside a sidebar on the right) the hint's bottom line along the bottom (see .hint: hidden on touch screens and
 * narrow ones).
 */
const HINT_ROOM = 14 + 25; // (its bottom margin, and one line)
function panelInsets() {
  const side = document.querySelector(".sidebar")!.getBoundingClientRect();
  const top = document.querySelector(".top")!.getBoundingClientRect();
  const beside = side.top < H / 2; // sidebar to the right (wide) or below (narrow)
  // (a phone on its side: the graph fills the screen, under the card, which folds out of the way)
  const under = matchMedia("(max-height: 500px)").matches;
  return {
    l: 0,
    r: beside && !under ? Math.max(0, W - side.left) : 0,
    t: Math.max(0, top.bottom),
    b: beside ? (matchMedia("(hover: none), (max-width: 700px)").matches ? 0 : HINT_ROOM) : Math.max(0, H - side.top),
  };
}

function fitAll(duration = 0, fromLabels = false) {
  if (!graph?.nodes.length) return;
  // reserve room around the films for their labels (measured by fitLabels), and for the panels over the canvas
  const ins = panelInsets();
  const l = fitMargins.l + ins.l, r = fitMargins.r + ins.r, t = fitMargins.t + ins.t, b = fitMargins.b + ins.b;
  const k = Math.max(1e-4, (W - l - r) / worldW);
  fitK = k;
  const { mid, h } = yExtent(graph.nodes, !trail.length);
  // heights stretched to fill the space, but only so far: a graph that's nearly flat (its lines all within a few
  // units of each other) would otherwise be stretched dozens of times over, magnifying every small wobble into a
  // spike. (Usual views stretch 5-11 times.) One that doesn't fill the space is centered in it.
  const room = H - AXIS_H - t - b;
  aspect = Math.min(MAX_ASPECT, Math.max(1e-3, room / (h * k)));
  slotW = slotGap(k) / (k * aspect);
  syncPathOff();
  rebuildQuadtree();
  const x0 = Math.min(...graph.nodes.map((n) => n.x!));
  const spare = Math.max(0, room - h * k * aspect) / 2;
  const view = d3.zoomIdentity.translate(l - k * x0, AXIS_H + t + spare - k * aspect * (mid - h / 2)).scale(k);
  homeView = view;
  setView(view, duration, () => {
    // then measure the labels (see fitLabels) — only once the layout has (nearly) settled, so the view
    // doesn't keep re-zooming while things move
    if (!fromLabels) labelFitSteps = 2;
    requestDraw();
  });
}

/** Select something and frame everything it connects to. */
function isolate(t: Target) {
  select([t]);
  zoomToFilms([...new Set([...focusOf(t)].flatMap((l) => l.films))], true);
}

function zoomToFilms(films: FilmNode[], allowZoomOut = false) {
  const [x0, x1] = d3.extent(films, (n) => n.x!) as [number, number];
  const { mid, h } = yExtent(films);
  // frame them in the open area between the panels
  const ins = panelInsets();
  const vw = W - ins.l - ins.r, vh = H - ins.t - ins.b;
  const k = Math.max(allowZoomOut ? 0 : transform.k, Math.min(12, (vw * 0.7) / Math.max(1, x1 - x0), (vh * 0.6) / (h * aspect)));
  userMoved = true;
  setView(d3.zoomIdentity.translate(ins.l + vw / 2 - (k * (x0 + x1)) / 2, ins.t + vh / 2 - k * aspect * mid).scale(k), 650);
}

// shift+wheel: stretch vertically around the cursor
canvas.addEventListener(
  "wheel",
  (e) => {
    if (!e.shiftKey) return;
    e.preventDefault();
    const my = e.clientY - canvas.getBoundingClientRect().top;
    const wy = (my - transform.y) / (transform.k * aspect);
    aspect = Math.max(0.05, Math.min(40, aspect * Math.exp(-(e.deltaY || e.deltaX) * 0.002)));
    rebuildQuadtree();
    userMoved = true;
    setView(new d3.ZoomTransform(transform.k, transform.x, my - transform.k * aspect * wy));
  },
  { passive: false },
);

// Touch: no hover (a finger's touch is a tap or a drag); taps find what's nearby, being less precise than a
// pointer; and tapping what's already selected opens its graph (as double-clicking does: phones don't
// reliably send double-clicks).
let touchInput = false;
canvas.addEventListener("pointerdown", (e) => (touchInput = e.pointerType === "touch"));
/** What's under a click, or near a tap (the nearest of a ring of points around it, if nothing's right there). */
function hitAt(x: number, y: number): Target | null {
  const t = hitTest(x, y);
  if (t || !touchInput) return t;
  for (const r of [8, 16])
    for (let a = 0; a < 8; a++) {
      const u = hitTest(x + r * Math.cos((a * Math.PI) / 4), y + r * Math.sin((a * Math.PI) / 4));
      if (u) return u;
    }
  return null;
}

let pending: PointerEvent | null = null;
canvas.addEventListener("pointermove", (e) => {
  if (e.buttons || e.pointerType === "touch") return; // dragging, or a finger (no hover)
  if (!pending)
    requestAnimationFrame(() => {
      const ev = pending!;
      pending = null;
      const r = canvas.getBoundingClientRect();
      const t = hitTest(ev.clientX - r.left, ev.clientY - r.top);
      // over a company zone (and nothing else): highlight that company's films
      const st = t ? null : studioAt(ev.clientX - r.left, ev.clientY - r.top);
      if (st !== studioHover) {
        studioHover = st;
        requestDraw();
      }
      requestHover(t);
      canvas.style.cursor = (t && !(t.type === "line" && isWire(t.line))) || st ? "pointer" : "grab";
      previewCard(t);
    });
  pending = e;
});
canvas.addEventListener("pointerleave", () => {
  requestHover(null);
  studioHover = null;
  previewCard(null);
  requestDraw();
});
canvas.addEventListener("click", (e) => {
  const r = canvas.getBoundingClientRect();
  let t = hitAt(e.clientX - r.left, e.clientY - r.top);
  if (t?.type === "line" && isWire(t.line)) t = null; // (the wire's nobody's: like empty space)
  if (t && touchInput && lastPicked && sameTarget(lastPicked, t) && allPinned(t)) {
    isolateCenter(t); // (a second tap: see hitAt)
    return;
  }
  if (t) {
    // clicking a person holds their highlight, and a film everyone on it, adding them to whatever's held;
    // clicking it again lets go. (A clicked distributor zone is let go: holding someone is the usual isolation,
    // not filtered by distributor.)
    studioPinned = null;
    select(togglePin(t), true, t);
  } else if (!t && held.length) select([]); // empty space lets go of everything
  else if (!t) {
    // clicking a company zone holds its highlight (clicking it again, or empty space, lets go)
    const st = studioAt(e.clientX - r.left, e.clientY - r.top);
    studioPinned = st && st !== studioPinned ? st : null;
    requestDraw();
  }
});
// double-clicking a film or person re-solves the graph around it (the panel always shows the current one)
canvas.addEventListener("dblclick", (e) => {
  const r = canvas.getBoundingClientRect();
  const t = hitTest(e.clientX - r.left, e.clientY - r.top);
  if (t && !(t.type === "line" && isWire(t.line))) isolateCenter(t);
});

// ---------- isolation ----------
// Re-simulate a subgraph around one film or person (see isolateGraph in graph.ts). The full graph keeps its own
// positions while you're isolated. Isolations nest as a breadcrumb trail, and the trail lives in the URL so
// browser Back/Forward step through it.
let fullGraph: Graph; // everyone who qualifies; isolations are built from this
let landing: Graph; // level 0: the most prolific people only
/** How many recent views are kept (shown at the top, and remembered in the link). */
const RECENT = 20;
let trail: IsoCenter[] = []; // recent views, oldest first
let fullView: { t: d3.ZoomTransform; aspect: number } | null = null;

const isoKey = (c: IsoCenter) =>
  c.type === "film" ? `film=${c.id}` : c.type === "company" ? `company=${encodeURIComponent(c.name)}` : `person=${encodeURIComponent(c.key)}`;
const isoCenter = () => trail[trail.length - 1] ?? null;
const toIso = (t: Target): IsoCenter => (t.type === "film" ? { type: "film", id: t.n.m.id } : { type: "line", key: t.line.key });
// (a person's graph exists whatever roles are switched off: they're kept on it, see buildFull)
const personLine = (key: string) => fullGraph.byPerson.get(key) ?? everyone().byPerson.get(key);
const isoExists = (c: IsoCenter) =>
  c.type === "film" ? !!isoGraph(c) : c.type === "company" ? companyFilms(c.name).length > 0 || !!isoGraph(c) : !!personLine(c.key);
const isoName = (c: IsoCenter) =>
  c.type === "film" ? filmNode(c.id)!.m.title : c.type === "company" ? studioLabel(c.name) : personLine(c.key)!.name;

/** Whose graph is showing, if a person's: they keep their line, in all their roles, whatever roles are switched
 *  off (so switching off their own role hides only the others in it: who an actor worked with, other actors aside) */
const viewedPerson = () => {
  const c = isoCenter();
  return c?.type === "line" ? c.key : null;
};
let builtFor: string | null = null;
/** The full graph (and the landing's) for the current settings, keeping whoever's graph is showing. */
function buildFull() {
  builtFor = viewedPerson();
  fullGraph = buildGraph(allMovies(), {
    roles: settings.roles,
    billing: settings.billing,
    billingWeight: settings.billingWeight,
    pinned: pinnedPeople,
    keep: builtFor ? new Set([builtFor]) : undefined,
  });
  landing = landingGraph(fullGraph, settings.landing);
}

/** Display the graph for the end of the trail (or the full graph) and simulate it. */
function showLevel(push: boolean, keepPhysics = false) {
  studioPinned = null; // a clicked company zone is let go when the view changes
  if (!keepPhysics) resetPhysics(); // (every graph starts from the default tension and stiffness; not a reloaded one)
  const fromLanding = graph === landing;
  // another person's graph, with a role switched off: the one kept on the graph changes (see viewedPerson)
  if (viewedPerson() !== builtFor && ROLES.some((k) => !settings.roles[k].on)) buildFull();
  const c = isoCenter();
  const sub = c ? isoGraph(c) : null;
  if (fromLanding && sub) fullView = { t: transform, aspect };
  graph = sub ?? landing;
  resetFitMargins(); // a new view's labels get measured afresh
  cancelHover();
  select([], false);
  if (sub) {
    userMoved = false; // follow the new layout while it settles
    // solve from scratch: starting from full-graph heights let the hidden films' arrangement linger
    startSimulation(new Map(), 1);
    fitAll();
  } else {
    const simulated = landing.nodes.some((n) => n.y !== 0);
    startSimulation(simulated ? new Map(landing.nodes.map((n) => [n.m.id, n.y])) : new Map(), simulated ? 0.1 : 1);
    if (simulated && fullView) {
      aspect = fullView.aspect;
      rebuildQuadtree();
      setView(fullView.t);
      userMoved = true;
    } else {
      userMoved = false;
      fitAll();
    }
  }
  renderTrail();
  writeHash(push);
  syncCollab();
  updateRoleCounts();
  showDetails(isoCenter());
}

function isolateCenter(t: Target) {
  isolateIso(toIso(t));
}
function isolateIso(c: IsoCenter) {
  const cur = isoCenter();
  if (!cur || isoKey(cur) !== isoKey(c)) {
    // each film or person appears once in the recent views: going back to one moves it to the end
    trail = [...trail.filter((x) => isoKey(x) !== isoKey(c)), c].slice(-RECENT);
    showLevel(true); // (which shows its page)
  } else showDetails(c);
}


/**
 * A dropdown menu: its button (and any `also`) opens and closes it, filled afresh by `fill` each time; choosing an
 * option (an element with data-pick) closes it and calls `pick` with the value; a click anywhere outside the
 * menu's box closes it (another menu's button included). `align`: the options' text lines up with the button's
 * own text (Random and History). Returns `refresh`, to refill it while it's open.
 */
function dropdown(o: { btn: HTMLElement; menu: HTMLElement; fill: () => string; pick: (v: string) => void; also?: HTMLElement[]; align?: boolean }) {
  const box = o.menu.parentElement!;
  const close = () => {
    o.menu.hidden = true;
    o.btn.setAttribute("aria-expanded", "false");
  };
  const toggle = () => {
    if (!o.menu.hidden) return close();
    o.menu.innerHTML = o.fill();
    if (o.align) {
      const pad = (el: Element) => parseFloat(getComputedStyle(el).paddingLeft) || 0;
      const first = o.menu.querySelector("button");
      const x = o.btn.getBoundingClientRect().left + pad(o.btn) - box.getBoundingClientRect().left;
      o.menu.style.left = `${x - (first ? pad(first) : 0)}px`;
    }
    o.menu.hidden = false;
    o.btn.setAttribute("aria-expanded", "true");
  };
  for (const b of [o.btn, ...(o.also ?? [])]) b.addEventListener("click", toggle);
  o.menu.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-pick]");
    if (!b) return;
    close();
    o.pick(b.dataset.pick!);
  });
  addEventListener("click", (e) => {
    if (!o.menu.hidden && !box.contains(e.target as Node)) close();
  });
  return { refresh: () => !o.menu.hidden && (o.menu.innerHTML = o.fill()) };
}

function renderTrail() {
  // "Previous ▾": Previous goes to the view before this one; the arrow lists them all
  $("trail").hidden = trail.length < 2;
  historyMenu?.refresh();
}
/** The Back menu: recent films, people and studios, newest (the current view) first, each with what it is;
 *  choosing one goes to it just as if chosen afresh (it moves to the top; nothing is dropped). "Back:" itself goes
 *  to the one before the current view. */
let historyMenu: { refresh: () => unknown } | undefined;
function bindHistory() {
  const kind = (c: IsoCenter) =>
    c.type === "film"
      ? "Film"
      : c.type === "company"
        ? isFranchise(c.name) ? "Franchise" : "Studio"
        : ROLE_LABEL[personLine(c.key)!.kind].replace(/\b[a-z]/g, (x) => x.toUpperCase());
  const goTo = (i: number) => {
    const c = trail[i];
    if (!c) return;
    if (c.type === "company") return goCompany(c.name);
    if (c.type === "line") return isolateIso(c); // (whatever roles are off: see viewedPerson)
    if (filmNode(c.id)) isolateCenter({ type: "film", n: filmNode(c.id)! });
  };
  $("historyLabel").addEventListener("click", () => goTo(trail.length - 2));
  historyMenu = dropdown({
    btn: $("historyBtn"),
    menu: $("historyMenu"),
    align: true,
    fill: () =>
      trail
        .map((c, i) => `<li><button type="button" data-pick="${i}" ${i === trail.length - 1 ? 'aria-current="true"' : ""}>${esc(isoName(c))}<span class="n">${kind(c)}</span></button></li>`)
        .reverse()
        .join(""),
    pick: (v) => goTo(+v),
  });
}

function go(t: Target) {
  isolateCenter(t);
}

/** Go to a company's view (as if chosen afresh: it moves to the end of the recent list). */
function goCompany(name: string) {
  if (!isFranchise(name)) name = companyFamily(name);
  // a director's own company goes to the director
  const owner = companyOwner(name);
  if (owner) return goPerson(owner);
  const c: IsoCenter = { type: "company", name };
  const cur = isoCenter();
  if (cur && isoKey(cur) === isoKey(c)) return;
  if (!companyFilms(name).length) return;
  trail = [...trail.filter((x) => isoKey(x) !== isoKey(c)), c].slice(-RECENT);
  showLevel(true);
}


// ---------- URL state ----------
// #iso=film=<id>|person=<key>;sel=film=<id>  (both parts optional)

function parseKey(s: string): IsoCenter | null {
  const m = s.match(/^(film|person|company)=(.+)$/);
  if (!m) return null;
  if (m[1] === "company") return { type: "company", name: decodeURIComponent(m[2]) };
  // older links used "role:personId"
  return m[1] === "film" ? { type: "film", id: m[2] } : { type: "line", key: decodeURIComponent(m[2]).replace(/^[a-z]+:/, "") };
}

function parseHash(hash: string): { trail: IsoCenter[]; sel: IsoCenter | null } {
  const out: { trail: IsoCenter[]; sel: IsoCenter | null } = { trail: [], sel: null };
  for (const part of hash.replace(/^#/, "").split(";")) {
    if (part.startsWith("iso=")) out.trail = part.slice(4).split("|").map(parseKey).filter((c): c is IsoCenter => !!c);
    else if (part.startsWith("sel=")) out.sel = parseKey(part.slice(4));
    else if (/^(film|person)=/.test(part)) out.sel = parseKey(part); // older links
  }
  return out;
}

/** What a history entry keeps besides the views in its URL: the settings and hand-set collaborator thresholds, so
 *  Back and Forward put back exactly what was on screen (roles, spread, stiffness and all). */
type HistState = { settings: string; collab: [string, number][] };
const histState = (): HistState => ({ settings: JSON.stringify(settings), collab: [...collabFor] });

function writeHash(push = false) {
  const parts: string[] = [];
  if (trail.length) parts.push(`iso=${trail.map(isoKey).join("|")}`);
  const hash = parts.length ? `#${parts.join(";")}` : "";
  const st = histState();
  const prev = history.state as HistState | null;
  if (hash === location.hash && prev?.settings === st.settings && JSON.stringify(prev.collab) === JSON.stringify(st.collab)) return;
  const url = location.pathname + location.search + hash;
  // (a new entry only when something actually changed since the current one)
  push && (hash !== location.hash || prev) ? history.pushState(st, "", url) : history.replaceState(st, "", url);
}

addEventListener("popstate", () => {
  const h = parseHash(location.hash);
  const st = history.state as HistState | null;
  if (st) {
    collabFor.clear();
    for (const [k, v] of st.collab) collabFor.set(k, v);
  }
  if (st && st.settings !== JSON.stringify(settings)) {
    Object.assign(settings, JSON.parse(st.settings));
    save();
    syncControls();
    trail = h.trail.slice(-RECENT);
    rebuild("none");
    return;
  }
  const next = h.trail.filter(isoExists).slice(-RECENT);
  if (next.map(isoKey).join("|") !== trail.map(isoKey).join("|") || st) {
    trail = next;
    showLevel(false);
  }
});

// ---------- search ----------
const q = $<HTMLInputElement>("q");
const results = $("results");
let matches: (Target | { type: "company"; name: string; count: number; directors: number; listed: boolean; owner?: string; franchise?: boolean })[] = [];
let active = 0;

function renderResults() {
  const s = q.value.trim().toLowerCase();
  if (!s) {
    results.hidden = true;
    return;
  }
  // (everyone, including people whose roles are hidden: choosing one switches their role on)
  const lines = everyone().lines
    .filter((l) => l.name.toLowerCase().includes(s))
    .sort((a, b) => +b.name.toLowerCase().startsWith(s) - +a.name.toLowerCase().startsWith(s) || b.films.length - a.films.length)
    .slice(0, 8);
  const films = fullGraph.nodes
    .filter((n) => n.m.title.toLowerCase().includes(s) || n.m.originalTitle?.toLowerCase().includes(s))
    .slice(0, 6);
  // companies with 5+ films on the chart (studios, distributors, production companies)
  const companies = companyNames()
    .filter((c) => (c.listed || (c.owner && c.count >= 3)) && c.name.toLowerCase().includes(s))
    .sort((a, b) => +b.name.toLowerCase().startsWith(s) - +a.name.toLowerCase().startsWith(s) || b.count - a.count)
    .slice(0, 4);
  const frs = franchiseList()
    .filter((f) => f.name.toLowerCase().includes(s))
    .sort((a, b) => +b.name.toLowerCase().startsWith(s) - +a.name.toLowerCase().startsWith(s) || b.count - a.count)
    .slice(0, 4);
  matches = [
    ...lines.map((line) => ({ type: "line", line }) as Target),
    ...films.map((n) => ({ type: "film", n }) as Target),
    ...frs.map((f) => ({ type: "company" as const, name: f.name, count: f.count, directors: 0, listed: true, franchise: true })),
    ...companies.map((c) => ({ type: "company" as const, ...c })),
  ];
  active = 0;
  results.innerHTML = matches.length
    ? matches
        .map((m, i) =>
          m.type === "company"
            ? `<li data-i="${i}" class="${i === active ? "active" : ""}"><i class="dot co"></i>${esc(m.name)} <small>${m.owner ? `→ ${esc(everyone().byPerson.get(m.owner)?.name ?? "director")}` : `${m.franchise ? "Franchise" : "Studio"} · ${m.count} films`}</small></li>`
            : m.type === "line"
            ? `<li data-i="${i}" class="${i === active ? "active" : ""}">${swatch(m.line.kind)}${esc(m.line.name)} <small>${ROLE_LABEL[m.line.kind]} · ${m.line.films.length} films</small></li>`
            : `<li data-i="${i}" class="${i === active ? "active" : ""}"><i class="dot"></i>${esc(m.n.m.title)} <small>${m.n.year}</small></li>`,
        )
        .join("")
    : `<li class="none">No matches on the chart</li>`;
  results.hidden = false;
}

function choose(i: number) {
  const m = matches[i];
  if (!m) return;
  results.hidden = true;
  q.value = ""; // chosen: clear the box for the next search
  q.blur();
  if (m.type === "company") goCompany(m.name);
  else if (m.type === "line") goPerson(m.line.key);
  else go(m);
}

q.addEventListener("input", renderResults);
q.addEventListener("focus", renderResults);
q.addEventListener("blur", () => setTimeout(() => (results.hidden = true), 150));
q.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    active = (active + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % Math.max(1, matches.length);
    results.querySelectorAll("li").forEach((li, i) => li.classList.toggle("active", i === active));
  } else if (e.key === "Enter") choose(active);
  else if (e.key === "Escape") q.blur();
});
results.addEventListener("mousedown", (e) => {
  const li = (e.target as HTMLElement).closest<HTMLElement>("li[data-i]");
  if (li) choose(+li.dataset.i!);
});

addEventListener("keydown", (e) => {
  const tag = document.activeElement?.tagName;
  if (tag === "INPUT" || tag === "SELECT") return;
  if (e.key === "Escape" && held.length) select([]);
  if (e.key === "/") {
    e.preventDefault();
    q.focus();
  }
  if (e.key === "f") fitAll(500);
});

// ---------- controls ----------
function save() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(settings));
  } catch {}
}
/** Whether this page load put back the settings from before a reload (see restore). */
let restored = false;
function restore() {
  // a reload puts back what was on screen: the browser keeps each history entry's state (see writeHash) across a
  // refresh. A fresh visit has none, so it starts with the default four roles and a random director.
  const st = history.state as HistState | null;
  restored = !!st?.settings;
  if (st?.settings) {
    try {
      Object.assign(settings, JSON.parse(st.settings));
      for (const [k, v] of st.collab ?? []) collabFor.set(k, v);
    } catch {}
  } else for (const k of ROLES) settings.roles[k].min = defaultRoles()[k].min; // everyone with 3+ credits in a role; actors within the top 5 billed
  applySpread();
  // debug: ?set=repulsion:100,minDist:20 overrides numeric settings for this page load
  for (const pair of (new URLSearchParams(location.search).get("set") ?? "").split(",")) {
    const [k, v] = pair.split(":");
    if (k in settings && typeof (settings as Record<string, unknown>)[k] === "number" && !Number.isNaN(+v))
      (settings as Record<string, unknown>)[k] = +v;
  }
}

/** Tension and repulsion from the one Spread control (10, tightest: tension 70; 100, loosest: tension 25; the
 *  default, 30: tension 60, repulsion 12). */
function applySpread() {
  settings.tension = 75 - settings.spread / 2;
  settings.repulsion = (settings.spread + 10) * 0.3;
}
/** Back to the physics controls' starting points (for a new graph). */
function resetPhysics() {
  settings.spread = SPREAD_DEFAULT;
  settings.straightness = STRAIGHT_DEFAULT;
  applySpread();
  syncTension();
}

/** The Tension gauge: where the spread sits between its ends (10, tightest, and 100, loosest), and the buttons
 *  off at either end. */
function syncTension() {
  $("tensionFill").style.width = `${((100 - settings.spread) / 90) * 100}%`;
  $<HTMLButtonElement>("tighter").disabled = settings.spread <= 10;
  $<HTMLButtonElement>("looser").disabled = settings.spread >= 100;
  $("stiffFill").style.width = `${settings.straightness}%`;
  $<HTMLButtonElement>("stiffLess").disabled = settings.straightness <= 0;
  $<HTMLButtonElement>("stiffMore").disabled = settings.straightness >= 100;
}

/** The sidebar's controls showing the current settings (after Back or Forward has put earlier ones back). */
function syncControls() {
  for (const k of ROLES) document.querySelector(`#roleRows [data-role="${k}"]`)?.setAttribute("aria-pressed", String(settings.roles[k].on));
  syncTension();
}

/** Collaborator threshold chosen by hand for a person's view, by view (otherwise automatic: see isolateGraph). */
const collabFor = new Map<string, number>();
const collabOf = (c: IsoCenter | null) => (c ? collabFor.get(isoKey(c)) : undefined);
/** The Collaborations control shows the current person view's threshold (automatic or chosen); off elsewhere. */
function syncCollab() {
  const min = (graph as Graph & { minShared?: number })?.minShared;
  $<HTMLButtonElement>("collabLess").disabled = min === undefined || min <= 2;
  $<HTMLButtonElement>("collabMore").disabled = min === undefined || min >= 12;
  $("collabValue").textContent = min === undefined ? "–" : `${min}+${collabOf(isoCenter()) === undefined ? " · auto" : ""}`;
}

/**
 * Everyone who'd have a line with every role switched on: search and the panels' links find people through this,
 * so a person whose roles are hidden can still be found (choosing them switches their role on: see goPerson).
 */
let everyoneGraph: Graph | null = null;
let everyoneKey = "";
function everyone(): Graph {
  const key = `${settings.billing}|${allMovies().length}`;
  if (!everyoneGraph || everyoneKey !== key) {
    const roles = Object.fromEntries(ROLES.map((k) => [k, { ...settings.roles[k], on: true }])) as typeof settings.roles;
    everyoneGraph = buildGraph(allMovies(), { roles, billing: settings.billing, billingWeight: settings.billingWeight, pinned: pinnedPeople });
    everyoneKey = key;
  }
  return everyoneGraph;
}

/** Go to a person, switching on their role first if it's hidden (so their line exists). */
function goPerson(key: string) {
  if (!fullGraph.byPerson.has(key)) {
    const l = everyone().byPerson.get(key);
    if (!l) return;
    // switch on the roles they qualify in (their main role first)
    const qualifies = ROLES.filter((k) => l.credits[k] >= settings.roles[k].min || k === l.kind);
    for (const k of qualifies) {
      if (settings.roles[k].on) continue;
      settings.roles[k].on = true;
      document.querySelector(`#roleRows [data-role="${k}"]`)?.setAttribute("aria-pressed", "true");
    }
    save();
    rebuild("push");
  }
  const line = fullGraph.byPerson.get(key);
  if (line) isolateCenter({ type: "line", line });
}

/**
 * Build the graphs afresh for the current settings and show the current view again. `url`: a settings change
 * adds a history entry ("push", so Back undoes it), others just update the current one; "none" when it's Back
 * or Forward itself that changed them.
 */
function rebuild(url: "push" | "replace" | "none" = "replace", simulate = true) {
  const prevY = new Map(graph?.nodes.map((n) => [n.m.id, n.y]));
  const heldKeys = held.map((t) => (t.type === "film" ? t.n.m.id : t.line.key));
  buildFull();
  // views that no longer exist (e.g. a film whose only people's roles were just switched off) drop out of the history;
  // if none is left, somewhere new at random (never the bare overview, with no history and no warm-up)
  const had = trail.length;
  trail = trail.filter(isoExists);
  if (had && !trail.length && fullGraph.lines.length) {
    const t = randomStart();
    if (t) trail = [toIso(t)];
  }
  const c = isoCenter();
  graph = (c && isoGraph(c)) || landing;
  cancelHover();
  select(
    heldKeys.flatMap((k): Target[] => {
      const again = graph.byFilm.get(k) ?? graph.byPerson.get(k);
      return !again ? [] : "m" in again ? [{ type: "film", n: again }] : [{ type: "line", line: again }];
    }),
    false, // (the view's page is shown below)
  );
  if (simulate) startSimulation(prevY);
  updateRoleCounts();
  renderTrail();
  syncCollab();
  showDetails(isoCenter());
  if (url !== "none") writeHash(url === "push");
}


const hasData = new Map<Kind, boolean>();
/** A role as a lowercase noun, plural unless n is 1. */
function roleNoun(k: Kind, n: number): string {
  const w = ROLE_LABEL[k].toLowerCase();
  return n === 1 ? w : w + "s";
}

/** Whether k is the one role switched on. */
const onlyRoleOn = (k: Kind) => ROLES.every((r) => r === k || !settings.roles[r].on);
/** A franchise's or studio's films, everyone on them whatever roles are on (companyFilms: only those someone's on
 *  with the roles that are). */
function companyFilmsAll(name: string): FilmNode[] {
  // (cached per everyone-on graph: drawing asks every frame)
  const ev = everyone();
  if (allFilmsCache.ev !== ev) allFilmsCache = { ev, by: new Map() };
  let out = allFilmsCache.by.get(name);
  if (!out) {
    const fr = franchises.get(name);
    const fam = companyFamily(name).toLowerCase();
    out = fr
      ? ev.nodes.filter((n) => !!n.m.tmdb && fr.has(n.m.tmdb))
      : ev.nodes.filter((n) => productionOf(n.m).some((p) => companyFamily(p).toLowerCase() === fam));
    allFilmsCache.by.set(name, out);
  }
  return out;
}
let allFilmsCache: { ev: Graph | null; by: Map<string, FilmNode[]> } = { ev: null, by: new Map() };
/** A film by id: in the graph of the roles switched on, else (nobody on it in those) the everyone-on one. */
const filmNode = (id: string) => fullGraph.byFilm.get(id) ?? everyone().byFilm.get(id);

// ---------- who's shown: picked per role, by how connected they are (the role-counts experiment) ----------
// Connected means through the graph's own films (a studio's or franchise's, a person's, or the film itself): in
// each role, + brings in whoever is on the most of them, then, among those on as many (and once everyone on any of
// them is in), whoever is on the most of the graph's other, unlabeled films. − takes out the least connected
// (whoever shares the fewest of those with someone else in the graph). ★ adds as many more, in that order, as it
// takes to join two fragments of the graph's own films (see starTarget). At most MAX_PEOPLE in all. A film's graph starts with everyone who made it (in the roles shown by
// default); the others start with START_PEOPLE people, in any role.

/** How many people a graph starts with (only people on two or more of its own films, but a film's; more, if others
 *  in a role are on as many as its least connected one in, up to MAX_PEOPLE). */
const START_PEOPLE = 10;
/** The most people a graph shows at once (its subject aside): past it, − one role to + another. */
const MAX_PEOPLE = 50;
/** A candidate for a graph: their line (everyone-on), the role they'd have in it (the one they're most credited in
 *  on its own films; their main role, if on none), and how many of its own films they're on. */
type Cand = { l: Line; role: Kind; own: number };
type Ranking = { cands: Map<string, Cand>; byRole: Map<Kind, Cand[]>; own: Set<string>; initial: string[]; subject?: Line };
let rankCache: { ev: Graph | null; by: Map<string, Ranking> } = { ev: null, by: new Map() };
const careerOf = (l: Line) => (l.extra ? [...l.films, ...l.extra] : l.films);
/** How connected someone is to a graph, as one number to sort by: on the most of its own films, then by role (see
 *  ROLE_PRECEDENCE), then on the most of its unlabeled ones, then (a tie, even at none: say, the only way to a film
 *  nobody else is on) the most prolific, by films in the library. */
const connScore = (own: number, role: Kind, unlabeled: number, l: Line) =>
  own * 1e10 + (ROLE_PRECEDENCE.length - ROLE_PRECEDENCE.indexOf(role)) * 1e8 + Math.min(9999, unlabeled) * 1e4 + Math.min(9999, careerOf(l).length);
/** Among people on as many of a graph's own films, the roles shown first (before more unlabeled films). */
const ROLE_PRECEDENCE: Kind[] = ["director", "actor", "writer", "producer", "composer", "cinematographer", "editor", "costume", "vfx", "production", "casting"];
/** The role a person has most on these films (their main role, if none of them). */
function roleOn(l: Line, ids: Iterable<string>): Kind {
  const n = new Map<Kind, number>();
  for (const id of ids) for (const k of l.roles.get(id) ?? []) n.set(k, (n.get(k) ?? 0) + 1);
  let best: Kind = l.kind, most = 0;
  for (const [k, v] of n) if (v > most || (v === most && k === l.kind)) (best = k), (most = v);
  return best;
}
/** Everyone on a graph's own films (see Cand), and whom it starts with. */
function ranking(c: IsoCenter): Ranking {
  const ev = everyone();
  if (rankCache.ev !== ev) rankCache = { ev, by: new Map() };
  const key = isoKey(c);
  const hit = rankCache.by.get(key);
  if (hit) return hit;
  let subject: Line | undefined;
  let ownIds: string[] = [];
  if (c.type === "line") {
    subject = ev.byPerson.get(c.key);
    if (subject) ownIds = careerOf(subject).map((n) => n.m.id);
  } else if (c.type === "company") ownIds = companyFilmsAll(c.name).map((n) => n.m.id);
  else if (ev.byFilm.has(c.id)) ownIds = [c.id];
  const own = new Set(ownIds);
  const on = new Map<Line, string[]>();
  for (const id of own) for (const l of ev.byFilm.get(id)?.lines ?? []) if (l !== subject) (on.get(l) ?? on.set(l, []).get(l)!).push(id);
  const cands = new Map<string, Cand>();
  for (const [l, ids] of on) cands.set(l.key, { l, role: roleOn(l, ids), own: ids.length });
  let initial: string[] = [];
  if (c.type === "film") initial = [...cands.values()].filter((x) => settings.roles[x.role].on).map((x) => x.l.key).slice(0, MAX_PEOPLE);
  else {
    // then one at a time: on the most own films, then by role (see ROLE_PRECEDENCE), then the most unlabeled films
    // of those picked so far, then the most prolific
    const seen = new Set(own), shared = new Map<string, number>();
    const addFilms = (l: Line) => {
      for (const f of careerOf(l))
        if (!seen.has(f.m.id)) {
          seen.add(f.m.id);
          for (const p of f.lines) shared.set(p.key, (shared.get(p.key) ?? 0) + 1);
        }
    };
    if (subject) addFilms(subject);
    for (const k of initial) addFilms(cands.get(k)!.l);
    const picked = new Set(initial);
    while (initial.length < START_PEOPLE) {
      let best: Cand | null = null, bestScore = -1;
      for (const x of cands.values()) {
        if (picked.has(x.l.key) || x.own < 2) continue; // (to start, nobody on just one of its films)
        const s = connScore(x.own, x.role, shared.get(x.l.key) ?? 0, x.l);
        if (s > bestScore) (best = x), (bestScore = s);
      }
      if (!best) break;
      initial.push(best.l.key);
      picked.add(best.l.key);
      addFilms(best.l);
    }
    // then, in each role, whoever's on as many own films as its least connected one in (a tie isn't cut off
    // arbitrarily), up to MAX_PEOPLE
    const least = new Map<Kind, number>();
    for (const k of initial) {
      const x = cands.get(k)!;
      least.set(x.role, Math.min(least.get(x.role) ?? Infinity, x.own));
    }
    for (const x of [...cands.values()].sort((a, b) => b.own - a.own)) {
      if (initial.length >= MAX_PEOPLE) break;
      if (!picked.has(x.l.key) && x.own === least.get(x.role)) (initial.push(x.l.key), picked.add(x.l.key));
    }
  }
  const byRole = new Map<Kind, Cand[]>(ROLES.map((k) => [k, []]));
  for (const x of cands.values()) byRole.get(x.role)!.push(x);
  for (const list of byRole.values()) list.sort((a, b) => b.own - a.own);
  const out = { cands, byRole, own, initial, subject };
  rankCache.by.set(key, out);
  return out;
}

/** Who's picked in each role, by view (and before a role's name was clicked to empty it; and roles starred). */
type Picks = { by: Map<Kind, string[]>; prev: Map<Kind, string[]> };
const picksFor = new Map<string, Picks>();
function picks(c: IsoCenter): Picks {
  const key = isoKey(c);
  let p = picksFor.get(key);
  if (!p) {
    const r = ranking(c);
    p = { by: new Map(ROLES.map((k) => [k, []])), prev: new Map() };
    for (const k of r.initial) {
      const x = r.cands.get(k);
      if (x) p.by.get(x.role)!.push(k);
    }
    picksFor.set(key, p);
  }
  return p;
}

/** For a graph: how many of its unlabeled films (not its own, see ranking) each person is on (`out`), and each of
 *  its people shares with someone else in it (`held`). */
type Shared = { out: Map<string, number>; held: Map<string, number> };
const sharedCache = new WeakMap<Graph, Shared>();
function sharedFilms(g: Graph, own: Set<string>): Shared {
  const hit = sharedCache.get(g);
  if (hit) return hit;
  const ev = everyone();
  const out = new Map<string, number>(), held = new Map<string, number>();
  for (const n of g.nodes) {
    if (own.has(n.m.id)) continue;
    for (const l of ev.byFilm.get(n.m.id)?.lines ?? []) out.set(l.key, (out.get(l.key) ?? 0) + 1);
    const here = n.lines.filter((l) => !isWire(l));
    if (here.length > 1) for (const l of here) held.set(l.key, (held.get(l.key) ?? 0) + 1);
  }
  const s = { out, held };
  sharedCache.set(g, s);
  return s;
}
/** Whom + could bring in, in role k, most connected first: on the most own films, then unlabeled ones (people on
 *  none of its own films: by their main role). */
type PoolCand = Cand & { score: number; links: number };
function pool(c: IsoCenter, k: Kind, g: Graph = graph): PoolCand[] {
  const p = picks(c), r = ranking(c), ev = everyone();
  const taken = new Set([...p.by.values()].flat());
  if (r.subject) taken.add(r.subject.key);
  const sh = sharedFilms(g, r.own);
  // (links: how many of the graph's films they'd join it on, own and unlabeled)
  const list: PoolCand[] = r.byRole.get(k)!.filter((x) => !taken.has(x.l.key)).map((x) => {
    const n = sh.out.get(x.l.key) ?? 0;
    return { ...x, score: connScore(x.own, x.role, n, x.l), links: x.own + n };
  });
  for (const [key, n] of sh.out) {
    if (taken.has(key) || r.cands.has(key)) continue;
    const l = ev.byPerson.get(key);
    if (l && l.kind === k) list.push({ l, role: k, own: 0, score: connScore(0, k, n, l), links: n });
  }
  return list.sort((a, b) => b.score - a.score);
}
/** How many of the graph's films a person in it joins it on: their own films in it, and unlabeled ones they share
 *  with someone else in it (what − would take away). */
function heldLinks(c: IsoCenter, key: string): number {
  const r = ranking(c);
  return (r.cands.get(key)?.own ?? 0) + (sharedFilms(graph, r.own).held.get(key) ?? 0);
}
/** The connections a button shows for someone: how many of the graph's own films they're on, or, on none of
 *  those, how many unlabeled ones (ext): in the graph (picked), or that they'd join it on (a candidate, see pool). */
function linkCount(c: IsoCenter, key: string, cand?: PoolCand): { n: number; ext: boolean } {
  const own = ranking(c).cands.get(key)?.own ?? 0;
  if (own) return { n: own, ext: false };
  return { n: cand ? cand.links : heldLinks(c, key), ext: true };
}
/** A role's picks, least connected last (by own films, then unlabeled ones shared with someone else in the graph,
 *  then the least prolific). */
const sortPicks = (c: IsoCenter, keys: string[]) => {
  const r = ranking(c), sh = sharedFilms(graph, r.own), ev = everyone();
  const score = (key: string) => {
    const l = ev.byPerson.get(key);
    return l ? connScore(r.cands.get(key)?.own ?? 0, r.cands.get(key)?.role ?? l.kind, sh.held.get(key) ?? 0, l) : 0;
  };
  return keys.sort((a, b) => score(b) - score(a));
};
/** Film ids in fragments (union-find), joined by whoever's added on two of them. */
function fragments(ids: Iterable<string>) {
  const parent = new Map<string, string>();
  for (const id of ids) parent.set(id, id);
  let count = parent.size;
  const find = (id: string): string => {
    let r = id;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(id, r);
    return r;
  };
  const add = (filmIds: Iterable<string>) => {
    let first: string | null = null;
    for (const id of filmIds) {
      if (!parent.has(id)) continue;
      const r = find(id);
      if (first === null) first = r;
      else if (r !== first) (parent.set(r, first), count--);
    }
  };
  return { add, get count() { return count; } };
}
/** The graph's own films in fragments: joined only directly, by someone in the graph on two of them (not through
 *  unlabeled films). */
function ownFragments(c: IsoCenter, g: Graph = graph) {
  const fr = fragments(ranking(c).own);
  for (const l of g.lines) if (!isWire(l)) fr.add(l.films.map((f) => f.m.id));
  return fr;
}
/** What ★ does in role k: add, in +'s order, up to the first who'd join two fragments of the graph's own films
 *  (directly, on films in both). Null if nobody would. */
function starTarget(c: IsoCenter, k: Kind): { add: number; from: number; to: number } | null {
  const fr = ownFragments(c);
  const from = fr.count;
  if (from < 2) return null;
  const left = pool(c, k).filter((x) => x.own > 0);
  for (let i = 0; i < left.length; i++) {
    fr.add(careerOf(left[i].l).map((f) => f.m.id));
    if (fr.count < from) return { add: i + 1, from, to: fr.count };
  }
  return null;
}
/** How many people the graph's picks hold, and how many more it has room for (see MAX_PEOPLE). */
const roomFor = (c: IsoCenter) => MAX_PEOPLE - [...picks(c).by.values()].reduce((n, keys) => n + keys.length, 0);
/** Who + would bring in, in role k: the most connected (see pool). */
function nextPick(c: IsoCenter, k: Kind, g: Graph = graph): { cand: PoolCand } | null {
  const left = pool(c, k, g);
  return left.length ? { cand: left[0] } : null;
}

/**
 * The graph around a center: its subject (a person's line, a film, or a studio's or franchise's films, all of
 * them, even those nobody in it is on: two or more of those are joined by the gray wire, see addWire), and the
 * people picked in each role (see picks), each in that role.
 */
function isoGraph(c: IsoCenter): Graph | null {
  const ev = everyone();
  const r = ranking(c), p = picks(c);
  const lines: Line[] = [];
  if (c.type === "line") {
    if (!r.subject) return null;
    lines.push(r.subject);
  }
  for (const [k, keys] of p.by)
    for (const key of keys) {
      const l = ev.byPerson.get(key);
      if (l) lines.push(l.kind === k ? l : { ...l, kind: k });
    }
  const extra = c.type === "company" ? companyFilmsAll(c.name) : c.type === "film" ? [ev.byFilm.get(c.id)].filter((n): n is FilmNode => !!n) : [];
  if (!lines.length && !extra.length) return null;
  const subj = r.subject;
  const g = subgraph(ev, lines, (l) => (l.key === subj?.key && l.extra ? [...l.films, ...l.extra].sort((a, b) => a.t - b.t) : l.films), extra);
  addWire(g);
  return g;
}

/** Films in a graph that nobody in it is on: two or more, one piece of their own, joined in release order by a
 *  gray wire that's nobody's (one alone just sits there). */
function addWire(g: Graph) {
  const lone = g.nodes.filter((n) => !n.lines.length);
  if (lone.length < 2) return;
  const { line, links } = chainLine(lone, WIRE_KEY);
  g.lines.push(line);
  g.links.push(...links);
}

function updateRoleCounts() {
  // the studio box: the studio whose view this is (with its film count), else how many are in its menu
  const co = document.getElementById("companyCount"), coLabel = document.getElementById("companyLabel");
  if (co && coLabel && fullGraph) {
    const c = isoCenter();
    const cur = c?.type === "company" && !isFranchise(c.name) ? companyNames().find((x) => x.name === c.name) : undefined;
    // (the one showing: "Studio:" underlined before its name)
    coLabel.innerHTML = cur ? `<span class="kind-pre">Studio:</span> ${esc(cur.name)}` : "Studio";
    co.textContent = String(cur ? cur.count : companyNames().filter((x) => x.listed).length);
  }
  // the franchise box likewise
  const fr = document.getElementById("franchiseCount"), frLabel = document.getElementById("franchiseLabel");
  if (fr && frLabel && fullGraph) {
    const c = isoCenter();
    const all = franchiseList();
    const cur = c?.type === "company" ? all.find((x) => x.name === c.name) : undefined;
    frLabel.innerHTML = cur ? `<span class="kind-pre">Franchise:</span> ${esc(cur.name)}` : "Franchise";
    fr.textContent = String(cur ? cur.count : all.length);
  }
  // each role's count is about the current view: for a role that's on, how many of its people have a line here;
  // for one that's off, how many people switching it on would add, as "+N" (see wouldAdd)
  for (const k of ROLES) {
    if (!hasData.has(k)) hasData.set(k, lib.movies.some((m) => m.people.some((p) => p.type === ROLE_TYPE[k])));
    const el = document.querySelector<HTMLElement>(`[data-count="${k}"]`)!;
    el.classList.toggle("nodata", !hasData.get(k));
    if (!hasData.get(k)) {
      el.textContent = "no data";
      continue;
    }
    const row = el.closest<HTMLElement>(".role-row")!;
    const btn = (act: string) => row.querySelector<HTMLButtonElement>(`[data-act="${act}"]`)!;
    const n = graph.lines.filter((l) => hasRole(l, k)).length;
    el.textContent = String(n);
    const c = isoCenter();
    if (!c) {
      // (the overview: built from the roles switched on, no picks)
      row.setAttribute("aria-pressed", String(settings.roles[k].on));
      for (const act of ["less", "more", "star"]) btn(act).disabled = true;
      btn("less").textContent = "−";
      btn("more").textContent = "+";
      btn("less").classList.remove("ext");
      btn("more").classList.remove("ext");
      btn("star").setAttribute("aria-pressed", "false");
      btn("star").classList.remove("can");
      continue;
    }
    const p = picks(c);
    // (each button with how many connections, films in the graph, it would take away or bring: see heldLinks, pool)
    const last = lastPick(c, k), next = nextPick(c, k);
    btn("less").disabled = !last;
    // (films of the graph's own while there are any, else unlabeled ones, grayed: see linkCount)
    const lc = last ? linkCount(c, last.key) : null, nc = next ? linkCount(c, next.cand.l.key, next.cand) : null;
    // (grayed: nobody in it in the graph, and the next would add no connection to the graph's own films either)
    row.setAttribute("aria-pressed", String(n > 0 || (pool(c, k)[0]?.own ?? 0) > 0));
    btn("less").textContent = lc ? `−${lc.n}` : "−";
    btn("less").classList.toggle("ext", !!lc?.ext);
    const room = roomFor(c);
    btn("more").disabled = !next || room <= 0;
    btn("more").textContent = nc ? `+${nc.n}` : "+";
    btn("more").classList.toggle("ext", !!nc?.ext);
    const st = starTarget(c, k);
    btn("star").disabled = !st || st.add > room;
    btn("star").classList.toggle("can", !!st && st.add <= room);
  }
  if (sideHover) updateSideHint(); // (the counts in it too)
}

/** Show the current graph again after its picks changed (see picks): everyone else stays where they are. */
function repick() {
  const c = isoCenter();
  if (!c) return;
  const prevY = new Map(graph.nodes.map((n) => [n.m.id, n.y]));
  const heldKeys = held.map((t) => (t.type === "film" ? t.n.m.id : t.line.key));
  graph = isoGraph(c) || landing;
  cancelHover();
  select(
    heldKeys.flatMap((k): Target[] => {
      const again = graph.byFilm.get(k) ?? graph.byPerson.get(k);
      return !again ? [] : "m" in again ? [{ type: "film", n: again }] : [{ type: "line", line: again }];
    }),
    false,
  );
  startSimulation(prevY);
  updateRoleCounts();
  showDetails(c);
}

/** A role's least connected pick (whom − would take out), if any. */
function lastPick(c: IsoCenter, k: Kind): Line | null {
  const keys = sortPicks(c, [...picks(c).by.get(k)!]);
  const key = keys[keys.length - 1];
  return key ? (everyone().byPerson.get(key) ?? null) : null;
}

function buildRoleRows() {
  // a stack of name tags, one per role, each with − its count + and ★ (see picks)
  const stack = $("roleRows");
  stack.innerHTML = ROLES.map(
    // each a name tag like the graph's: outlined in the role's line color, lettered in its readable shade
    (k) => `<div class="role-btn tag ctl-tag role-row" data-role="${k}" aria-pressed="true" style="--line-c:${colors[k]};--tag:${tagColor(colors[k])}">
      <span class="label" data-act="toggle">${ROLE_LABEL[k].replace(/ (designer|supervisor)$/i, "")}</span>
      <span class="stepper">
        <button type="button" data-act="less" aria-label="One ${ROLE_LABEL[k].toLowerCase()} fewer">−</button>
        <span class="end num" data-count="${k}"></span>
        <button type="button" data-act="more" aria-label="One ${ROLE_LABEL[k].toLowerCase()} more">+</button>
        <button type="button" data-act="star" class="star" aria-label="Add ${ROLE_LABEL[k].toLowerCase()}s until they join the separate pieces of the graph they can">★</button>
      </span>
    </div>`,
  ).join("");

  let t: number | undefined;
  const later = (fn: () => void) => {
    clearTimeout(t);
    t = window.setTimeout(fn, 250);
  };
  // hovering a role highlights all its lines
  stack.addEventListener("pointerover", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-role]");
    const k = b && graph.lines.some((l) => hasRole(l, b.dataset.role as Kind)) ? (b.dataset.role as Kind) : null;
    if (k !== roleHover) {
      roleHover = k;
      requestDraw();
    }
  });
  stack.addEventListener("pointerleave", () => {
    roleHover = null;
    requestDraw();
  });
  stack.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-role]");
    if (!b) return;
    const k = b.dataset.role as Kind;
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    const c = isoCenter();
    if (!c) {
      // the overview: the role's name switches it on or off (the last one stays on, see updateSideHint)
      if (act !== "toggle") return;
      if (settings.roles[k].on && onlyRoleOn(k)) return;
      settings.roles[k].on = !settings.roles[k].on;
      b.setAttribute("aria-pressed", String(settings.roles[k].on));
      roleHover = settings.roles[k].on ? k : null;
      later(() => rebuild("push"));
      save();
      return;
    }
    const p = picks(c);
    const mine = p.by.get(k)!;
    if (act === "less") {
      const l = lastPick(c, k);
      if (!l) return;
      mine.splice(mine.indexOf(l.key), 1);
      p.prev.delete(k);
    } else if (act === "more") {
      const next = nextPick(c, k);
      if (!next || roomFor(c) <= 0) return;
      mine.push(next.cand.l.key);
      p.prev.delete(k);
    } else if (act === "star") {
      // (as many +'s as it takes to join the fragments it can, see starTarget)
      const st = starTarget(c, k);
      if (!st || st.add > roomFor(c)) return;
      mine.push(...pool(c, k).slice(0, st.add).map((x) => x.l.key));
      p.prev.delete(k);
    } else if (act === "toggle") {
      // the name: empties the role, or brings back who was in it (or, never having had anyone, one person)
      if (mine.length) {
        p.prev.set(k, [...mine]);
        mine.length = 0;
      } else if (p.prev.get(k)?.length) {
        if (roomFor(c) <= 0) return;
        mine.push(...p.prev.get(k)!.slice(0, roomFor(c)));
        p.prev.delete(k);
      } else {
        const next = nextPick(c, k);
        if (!next || roomFor(c) <= 0) return;
        mine.push(next.cand.l.key);
      }
    } else return;
    roleHover = mine.length ? k : null;
    repick();
  });
}

/** The hints (messages in tooltips.json), lettered in the name tags' mono; whatever they name looks as it does
 *  elsewhere: a person in their name tag, "film(s)" on a film's title label, a role underlined like the Random
 *  button's choice, a studio or franchise inverted like its picker. */
const fillHint = (tpl: string, vars: Record<string, string>) =>
  esc(tpl)
    .replace(/(?<!\{)\b(films?)\b(?!\})/gi, '<span class="hint-film">$1</span>') // (not a {film} placeholder)
    // ("Studio" and "Franchise" underlined, like the roles they stand beside)
    .replace(/\b(Studio|Franchise)\b/g, '<span class="hint-pick">$1</span>')
    // ("the {name}" when the name starts with "The" itself: just the name, "The Addams Family franchise")
    .replace(/\bthe \{(\w+)\}/gi, (m, k: string) => (/^the\s/i.test((vars[k] ?? "").replace(/<[^>]*>/g, "")) ? `{${k}}` : m))
    // ("{role}s": the plural, when there's one, so it's underlined whole)
    .replace(/\{(\w+)\}(s?)/g, (_, k: string, s: string) => (s && vars[k + "s"] !== undefined ? vars[k + "s"] : (vars[k] ?? "") + s))
    .replace(/\n/g, "<br>")
    // (a name ending in a period, "Warner Bros.", ends the sentence too: not "Bros..")
    .replace(/\.(<\/span>)\./g, ".$1")
    // (punctuation stays on the line of the tag or label before it: never a comma starting a line)
    .replace(/(<span class="(?:tag hint-tag|hint-studio|hint-film|hint-pick)"[^>]*>[^<]*<\/span>)([,.;:!?]|'s)/g, '<span class="nw">$1$2</span>');
const hintPerson = (l: Line) =>
  `<span class="tag hint-tag" style="--line-c:${colors[l.kind]};--tag:${tagColor(colors[l.kind])}">${esc(l.name)}</span>`;
const hintStudio = (name: string) => `<span class="hint-studio">${esc(name)}</span>`;
const hintRole = (label: string) => `<span class="hint-pick">${esc(label)}</span>`;
/** The watched and unwatched icons. */
const hintIcons = {
  get watched() {
    return `<span class="status-icon">${strip("seen")}</span>`;
  },
  get unwatched() {
    return `<span class="status-icon">${strip("unseen")}</span>`;
  },
};
/** People by name: "A, B and C". */
const hintNames = (ls: Line[]) => {
  const each = ls.map(hintPerson);
  return each.length > 1 ? `${each.slice(0, -1).join(", ")} and ${each[each.length - 1]}` : (each[0] ?? "");
};
/** People with their roles: "Director A, Actor B and Writer C". */
const hintPeople = (ls: Line[]) => {
  // each role once, plural for more than one: "Director A, Actors B and C, and Writer D"
  const byRole = new Map<Kind, Line[]>();
  for (const l of ls) byRole.set(l.kind, [...(byRole.get(l.kind) ?? []), l]);
  const and = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}` : (xs[0] ?? ""));
  const groups = [...byRole].map(([k, g]) => `${hintRole(ROLE_LABEL[k] + (g.length > 1 ? "s" : ""))} ${and(g.map(hintPerson))}`);
  // (a comma before the last group when a group already has its own "and": "Actors B and C, and Director A")
  if (groups.length > 1 && [...byRole.values()].some((g) => g.length > 1)) return `${groups.slice(0, -1).join(", ")}, and ${groups[groups.length - 1]}`;
  return and(groups);
};

/** Everyone isolated (held people, and everyone on a held film). */
const isolatedPeople = () => [...new Set(heldPeople().flatMap((t) => (t.type === "line" ? [t.line] : [])))];
/** Whom clicking this would add to the isolation. */
const hoverAdds = (t: Target) => (t.type === "line" ? [t.line] : peopleOn(t.n)).filter((l) => !isolatedPeople().includes(l));
/** The graph's films with these people (isolated), in one sentence with the graph's subject: on a person's graph
 *  them first ("Films with Director A and Actor B"), a film's or a studio's or franchise's named before them. */
function isolationHint(iso: Line[]) {
  const c = isoCenter();
  const v = { ...hintIcons, ...subjectVars(c) };
  const line = c?.type === "line" ? personLine(c.key) : undefined;
  if (line) return fillHint(tips.isolated, { ...v, isolated: hintPeople([line, ...iso.filter((l) => l.key !== line.key)]) });
  if (c?.type === "film") return fillHint(tips.isolatedFilm, { ...v, isolated: hintPeople(iso) });
  if (c?.type === "company") return fillHint(isFranchise(c.name) ? tips.isolatedFranchise : tips.isolatedStudio, { ...v, isolated: hintPeople(iso) });
  return fillHint(tips.isolated, { ...v, isolated: hintPeople(iso) });
}

/** The graph's subject, for the messages: {subjectPerson} and {subjectRole}, {subjectFilm}, {studio} or {franchise}. */
function subjectVars(c: IsoCenter | null): Record<string, string> {
  if (c?.type === "line") {
    const l = personLine(c.key);
    return l ? { subjectPerson: hintPerson(l), subjectRole: hintRole(ROLE_LABEL[l.kind]) } : {};
  }
  if (c?.type === "film") {
    const n = filmNode(c.id);
    return n ? { subjectFilm: hintFilm(n.m.title) } : {};
  }
  if (c?.type === "company") return isFranchise(c.name) ? { franchise: hintStudio(c.name) } : { studio: hintStudio(studioLabel(c.name)) };
  return {};
}
const hintFilm = (title: string) => `<span class="hint-film">${esc(title)}</span>`;
/** The messages for the input in use: a touch screen's (tips.touch) in place of the mouse's. */
const hoverTips = () => (touchInput ? { ...tips.hover, ...tips.touch.hover } : tips.hover);
const sideTips = () => (touchInput ? { ...tips.sidebar, ...tips.touch.sidebar } : tips.sidebar);

/** The hint at the bottom left of the graph: what's under the mouse, or the Random button while it's hovered,
 *  or else what the view is (and who's isolated in it). */
let randomHover = false;
let hintShown = "";
function updateHint() {
  const fill = fillHint;
  const H = hoverTips();
  const c = isoCenter();
  const subj = subjectVars(c);
  // (the hovered person or film)
  const who = (l: Line) => ({ person: hintPerson(l), role: hintRole(ROLE_LABEL[l.kind]) });
  const what = (n: FilmNode) => {
    const m = n.m;
    return {
      film: hintFilm(m.title),
      icon: `<span class="status-icon">${strip(m.external ? "missing" : m.user.played ? "seen" : "unseen")}</span>`,
      status: esc(outsideLibrary(m) ? tips.status.missing : m.user.played && !m.external ? tips.status.watched : tips.status.unwatched),
    };
  };
  const named = (t: Target) => (t.type === "line" ? who(t.line) : what(t.n));
  let html: string;
  // (a studio's or franchise's films that nobody in the graph is on, hovered, or the wire joining them: which
  // roles switched on would connect them, see wouldAdd)
  const unlinked = (films: FilmNode[]) => {
    const ids = new Set(films.map((n) => n.m.id));
    // (roles with someone not yet in the graph who's on them, see ranking)
    const r = c ? ranking(c) : null;
    const taken = c ? new Set([...picks(c).by.values()].flat()) : new Set<string>();
    const ks = !r ? [] : ROLES.filter((k) => r.byRole.get(k)!.some((x) => !taken.has(x.l.key) && x.l.films.some((f) => ids.has(f.m.id))));
    const roles = ks.map((k) => hintRole(ROLE_LABEL[k] + "s"));
    return roles.length
      ? fill(H.unlinkedRoles, { roles: roles.length > 1 ? `${roles.slice(0, -1).join(", ")} or ${roles[roles.length - 1]}` : roles[0], them: films.length > 1 ? "them" : "it" })
      : "";
  };
  const fr = c?.type === "company" && isFranchise(c.name);
  if (randomHover) html = fill(tips.random, { role: `<span class="hint-pick">${esc($("randomRole").textContent ?? "")}</span>` });
  else if (hover?.type === "line" && isWire(hover.line) && c?.type === "company") {
    const more = unlinked(hover.line.films);
    html = fill(fr ? H.wireFranchise : H.wireStudio, subj) + (more ? "<br>" + more : "");
  } else if (hover?.type === "film" && c?.type === "company" && !peopleOn(hover.n).length) {
    const more = unlinked([hover.n]);
    html = fill(fr ? H.filmUnlinkedFranchise : H.filmUnlinkedStudio, { ...subj, ...what(hover.n) }) + (more ? " " + more : "") + "<br>" + fill(H.unlinkedActions, what(hover.n));
  }
  // the graph's own subject: just that
  else if (hover && c && (hover.type === "line" ? c.type === "line" && c.key === hover.line.key : c.type === "film" && c.id === hover.n.m.id))
    html = fill(hover.type === "line" ? H.subjectPerson : H.subjectFilm, named(hover));
  // (on a touch screen, what was just tapped: tapping again loads its graph, see the canvas's click)
  else if (hover && touchInput && lastPicked && sameTarget(lastPicked, hover) && allPinned(hover))
    html = isolationHint(isolatedPeople()) + "<br>" + fill(hover.type === "line" ? tips.touch.hover.againPerson : tips.touch.hover.againFilm, named(hover));
  // something hovered while people are isolated, that clicking would add: what the isolation would then be (as its
  // titles already show), and what clicking and double-clicking do
  else if (hover && held.length && hoverAdds(hover).length)
    html = isolationHint([...new Set([...isolatedPeople(), ...hoverAdds(hover)])]) + "<br>" + fill(hover.type === "line" ? H.addPerson : H.addFilm, named(hover));
  // or that clicking would let go of (see togglePin): the isolation as it is, and that (or that it ends it)
  else if (hover && held.length) {
    const end = !togglePin(hover).length;
    const tpl = hover.type === "line" ? (end ? H.endPerson : H.removePerson) : end ? H.endFilm : H.removeFilm;
    html = isolationHint(isolatedPeople()) + "<br>" + fill(tpl, named(hover));
  } else if (hover?.type === "line") {
    // on someone else's graph, described with them; a studio's or franchise's, its films with them; a film's, their
    // role on it
    const v = { ...hintIcons, ...subj, ...who(hover.line) };
    html = fill(
      c?.type === "line" ? H.personWith : c?.type === "company" ? (isFranchise(c.name) ? H.personFranchise : H.personStudio) : c?.type === "film" ? H.personFilm : H.person,
      v,
    );
  } else if (hover?.type === "film") {
    // what it is to the graph: one of its own (made by its studio, in its franchise, by its person), or else (dotted
    // until hovered) why it's in the graph, i.e. who made it
    const m = hover.n.m;
    const v = {
      ...subj,
      ...what(hover.n),
      // (with their roles: whom clicking isolates; on a person's graph, them first)
      people: hintPeople(c?.type === "line" ? peopleOn(hover.n).sort((a, b) => +(b.key === c.key) - +(a.key === c.key)) : peopleOn(hover.n)),
      s: peopleOn(hover.n).length === 1 ? "" : "s", // ("collaborator{s}")
    };
    let tpl = H.film;
    if (c?.type === "company") {
      const own = companyFilmsAll(c.name).some((n) => n.m.id === m.id);
      tpl = isFranchise(c.name) ? (own ? H.filmOwnFranchise : H.filmFranchise) : own ? H.filmOwnStudio : H.filmStudio;
    } else if (c?.type === "film") tpl = H.filmFilm;
    else if (c?.type === "line") {
      const subject = personLine(c.key);
      const own = !!subject && (subject.films.some((n) => n.m.id === m.id) || !!subject.extra?.some((n) => n.m.id === m.id));
      tpl = own ? H.filmOwnPerson : H.filmWithout;
    }
    html = fill(tpl, v);
  } else {
    const iso = isolatedPeople();
    // (the watched and unwatched icons, explained)
    const v = { ...hintIcons, ...subj };
    html = !c
      ? fill(tips.view.overview, v)
      : fill(c.type === "line" ? tips.view.person : c.type === "film" ? tips.view.film : isFranchise(c.name) ? tips.view.franchise : tips.view.studio, v);
    // (and the faded icon, when there are films not in the library)
    if (graph.nodes.some((n) => outsideLibrary(n.m))) html += " " + fill(tips.view.missing, { missing: `<span class="status-icon" style="opacity:${EXTERNAL_ALPHA}">${strip("missing")}</span>` });
    // then, with anyone isolated, that instead (see isolationHint), and how to let go
    if (iso.length) html = isolationHint(iso) + "<br>" + fill(touchInput ? tips.touch.isolatedActions : tips.isolatedActions, {});
  }
  if (html === hintShown) return;
  hintShown = html;
  placeHints();
  $("hint").innerHTML = html;
}

/** Whose graph it is, with what they are: "Director [A]", "the [Riddick] Franchise" ("[The Addams Family]
 *  Franchise"), "Studio [Searchlight]", "[The Master]". */
function hintSubject(c: IsoCenter): string {
  const v = subjectVars(c);
  if (c.type === "line") return v.subjectPerson ? `${v.subjectRole} ${v.subjectPerson}` : "";
  if (c.type === "film") return v.subjectFilm ?? "";
  if (v.franchise) return `${/^the\s/i.test(c.name) ? "" : "the "}${v.franchise} ${hintRole("Franchise")}`;
  return `${hintRole("Studio")} ${v.studio}`;
}

/** Both hints span the room left of the sidebar, wherever it is (--hint-right: from the window's right edge to the
 *  gap before it). */
function placeHints() {
  const side = document.querySelector(".sidebar")?.getBoundingClientRect();
  if (side) document.documentElement.style.setProperty("--hint-right", `${Math.max(16, innerWidth - side.left + 14)}px`);
}
addEventListener("resize", placeHints);

/** The sidebar's hint, at the bottom right beside it: what the control under the mouse does (tips.sidebar). */
let sideHover: HTMLElement | null = null;
function updateSideHint() {
  const el = $("sideHint");
  const t = sideHover;
  const s = sideTips();
  let html = "";
  const c = isoCenter();
  const subjectName = c ? hintSubject(c) : "";
  const subject = c?.type === "line" ? personLine(c.key) : undefined;
  // (a role's row, or one of its buttons: see buildRoleRows)
  const row = t?.closest<HTMLElement>("[data-role]");
  const k = row?.dataset.role as Kind | undefined;
  if (k) {
    const act = t!.dataset.act;
    const n = graph.lines.filter((l) => hasRole(l, k)).length;
    // ("{role}s": plural unless there's just one)
    // ("{role}s": the plural; "{count} {roles}", plural unless there's just one: see counted)
    const role = hintRole(ROLE_LABEL[k]);
    const vars: Record<string, string> = { role, roles: hintRole(ROLE_LABEL[k] + "s"), count: String(n), subject: subjectName };
    const counted = (m: number) => ({ ...vars, count: String(m), roles: hintRole(ROLE_LABEL[k] + (m === 1 ? "" : "s")) });
    // (someone as they'd be in the graph: in the role they're picked in)
    const as = (l: Line) => hintPerson(l.kind === k ? l : { ...l, kind: k });
    const conns = ({ n: m, ext }: { n: number; ext: boolean }) => `${m} ${ext ? "unlabeled " : ""}connection${m === 1 ? "" : "s"}`;
    if (!c) {
      // the overview: roles switched on or off (the one on can't be switched off: see the role stack's click)
      const on = settings.roles[k].on;
      html = fillHint(on && onlyRoleOn(k) ? s.roleLast : !on ? s.roleOffLanding : n ? s.roleOnLanding : s.roleNoneLanding, vars);
    } else {
      const p = picks(c);
      const next = nextPick(c, k);
      if (act === "less") {
        const l = lastPick(c, k);
        html = fillHint(l ? s.roleLess : s.roleLessNone, { ...vars, person: l ? as(l) : "", links: l ? conns(linkCount(c, l.key)) : "" });
      } else if (act === "more") {
        const tpl = !next
          ? s.roleMoreNone
          : roomFor(c) <= 0
            ? s.roleMoreFull
          : c.type === "film"
              ? next.cand.own
                ? s.roleMoreOwn
                : s.roleMoreFilm
              : next.cand.own
                ? s.roleMore
                : s.roleMoreGraph;
        html = fillHint(tpl, { ...vars, person: next ? as(next.cand.l) : "", links: next ? conns(linkCount(c, next.cand.l.key, next.cand)) : "", max: String(MAX_PEOPLE) });
      } else if (act === "star") {
        const st = starTarget(c, k);
        const v = st ? { ...counted(n + st.add), add: String(st.add), from: String(st.from), to: String(st.to), max: String(MAX_PEOPLE) } : vars;
        html = fillHint(!st ? s.roleStarNone : st.add > roomFor(c) ? s.roleStarFull : s.roleStar, v);
      }
      else if (!n) {
        const back = p.prev.get(k)?.length ?? 0;
        html = back
          ? fillHint(s.roleRowBack, counted(back))
          : next
            ? fillHint(s.roleRowNone, { ...vars, person: as(next.cand.l) })
            : fillHint(s.roleRowEmpty, vars);
      } else if (subject && subject.kind === k) {
        // (a person's graph, in their own role: they stay when it's emptied, see the role stack's click)
        html = fillHint(n > 1 ? s.roleRowSubject : next ? s.roleRowSubjectOnly : s.roleRowSubjectAlone, counted(n - 1));
      } else html = fillHint(c.type === "film" ? s.roleRowFilm : s.roleRow, counted(n));
    }
  } else if (t) {
    const id = t.id || t.dataset.hint || "";
    const co = c?.type === "company" ? c.name : null;
    if (id === "companyBtn")
      html = co && !isFranchise(co)
        ? fillHint(s.studioActive, { studio: hintStudio(studioLabel(co)), role: hintRole("Studio") })
        : fillHint(s.studio, { role: hintRole("Studio"), count: String(companyNames().filter((x) => x.listed).length) });
    else if (id === "franchiseBtn")
      html = co && isFranchise(co)
        ? fillHint(s.franchiseActive, { franchise: hintStudio(co), role: hintRole("Franchise") })
        : fillHint(s.franchise, { role: hintRole("Franchise"), count: String(franchiseList().length) });
    else if (id === "collab" || id === "collabLess" || id === "collabMore") {
      // (a film's graph has everyone who made it; the buttons: the threshold it would go to)
      const min = (graph as Graph & { minShared?: number })?.minShared;
      const tpl = id === "collab" ? s.collaborations : id === "collabLess" ? s.collaborationsLess : s.collaborationsMore;
      html =
        c?.type === "film"
          ? fillHint(s.collaborationsFilm, { subject: subjectName })
          : min === undefined || !subjectName
            ? fillHint(s.collaborationsOff, {})
            : fillHint(tpl, { subject: subjectName, count: String(id === "collab" ? min : min + (id === "collabLess" ? -1 : 1)) });
    } else if (id === "looser") html = fillHint(s.tensionLess, {});
    else if (id === "tighter") html = fillHint(s.tensionMore, {});
    else if (id === "stiffLess") html = fillHint(s.stiffnessLess, {});
    else if (id === "stiffMore") html = fillHint(s.stiffnessMore, {});
    else if (id === "tension") html = fillHint(s.tension, {});
    else if (id === "stiffness") html = fillHint(s.stiffness, {});
    else if (id === "fit") html = fillHint(s.fit, {});
  }
  placeHints();
  if (el.innerHTML !== html) el.innerHTML = html;
  // (while it shows, the graph's hint is hidden: see .side-hinting)
  document.body.classList.toggle("side-hinting", !!html);
}

function bindControls() {
  buildRoleRows();
  // the sidebar's hint follows the control under the mouse; between controls (the gaps, a row's padding) it keeps
  // the last one's, until the mouse reaches another or leaves the controls (off the sidebar, or onto the card)
  const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
  sidebar.addEventListener("pointerover", (e) => {
    const el = e.target as HTMLElement;
    const t = el.closest("#panel")
      ? null
      : (el.closest<HTMLElement>(".role-row [data-act]:not(.label), .roles-free [data-role], #companyBtn, #franchiseBtn, .stepper button, [data-hint], #fit") ?? sideHover);
    if (t === sideHover) return;
    sideHover = t;
    updateSideHint();
  });
  sidebar.addEventListener("pointerleave", () => ((sideHover = null), updateSideHint()));
  for (const id of ["randomPerson", "randomRole"]) {
    $(id).addEventListener("pointerenter", () => ((randomHover = true), updateHint()));
    $(id).addEventListener("pointerleave", () => ((randomHover = false), updateHint()));
  }

  // spread: tighter pulls each person's films together harder, looser pushes unrelated films further apart
  const nudge = (d: number) => {
    settings.spread = Math.min(100, Math.max(10, settings.spread + d));
    applySpread();
    syncTension();
    reheat(0.3);
    save();
    writeHash();
  };
  $("tighter").addEventListener("click", () => nudge(-10));
  $("looser").addEventListener("click", () => nudge(10));

  // collaborators: step this view's threshold by hand (−: fewer shared films needed, so more people)
  const step = (d: number) => {
    const c = isoCenter();
    const min = (graph as Graph & { minShared?: number }).minShared;
    if (!c || c.type === "film" || min === undefined) return; // people's and companies' views
    collabFor.set(isoKey(c), Math.min(12, Math.max(2, min + d)));
    showLevel(false);
  };
  $("collabLess").addEventListener("click", () => step(-1));
  $("collabMore").addEventListener("click", () => step(1));

  // stiffness: how strongly each line is pulled straight between its films
  const stiffen = (d: number) => {
    settings.straightness = Math.min(100, Math.max(0, settings.straightness + d));
    syncTension();
    reheat(0.3);
    save();
    writeHash();
  };
  $("stiffLess").addEventListener("click", () => stiffen(-10));
  $("stiffMore").addEventListener("click", () => stiffen(10));
  syncTension();
  $("fit").addEventListener("click", () => fitAll(500));
  // (phones: fold the card down to its name, or back; the graph refits to the room it leaves, unless moved by hand)
  $("cardToggle").addEventListener("click", () => {
    const folded = document.body.classList.toggle("card-collapsed");
    $("cardToggle").setAttribute("aria-expanded", String(!folded));
    $("cardToggle").setAttribute("aria-label", folded ? "Unfold the card" : "Fold the card");
    if (!userMoved) {
      resetFitMargins();
      fitAll(300);
    }
  });
  // (narrow screens: Controls shows the roles and layout controls in the details panel's place, and back)
  $("controlsBtn").addEventListener("click", () => {
    const on = document.body.classList.toggle("controls");
    $("controlsBtn").setAttribute("aria-expanded", String(on));
  });
  // random person, optionally of a chosen role: "Random [person ▾]"
  // "Random [person ▾]": the button picks someone (of the chosen role); the menu, in the button's own style,
  // picks a role and immediately someone with it
  const roleBtn = $<HTMLButtonElement>("randomRole");
  const roleMenu = $("roleMenu");
  // (in title case: "Random: Production Designer")
  const roleName = (k: string) =>
    (k === "company" ? "Studio" : k === "franchise" ? "Franchise" : k === "film" ? "Film" : k ? ROLE_LABEL[k as Kind] : "Person").replace(/\b[a-z]/g, (c) => c.toUpperCase());
  const showRole = () => (roleBtn.textContent = roleName(settings.randomRole));
  showRole();
  // film first, then anyone, each role, and last a company (one with 5+ films on the chart); each with how many
  // there are to pick from (as the studio menu has its films), counted when it opens
  const pool = (k: string) =>
    k === "film"
      ? fullGraph.nodes.filter((n) => !n.m.external && n.lines.length >= 4).length
      : k === "company"
        ? companyNames().filter((c) => c.listed).length
        : k === "franchise"
          ? franchiseList().length
        : k
          ? everyone().lines.filter((l) => l.credits[k as Kind] >= 3).length // (a role that's off is switched on to pick)
          : fullGraph.lines.filter((l) => l.total >= 3).length;
  const fillRoleMenu = () =>
    ["film", "", ...ROLES, "company", "franchise"]
      .map((k) => `<li><button type="button" data-pick="${k}">${roleName(k)}<span class="n">${pool(k)}</span></button></li>`)
      .join("");
  const pick = () => {
    if (settings.randomRole === "film") {
      const t = randomFilm();
      if (t) isolateCenter(t);
      return;
    }
    if (settings.randomRole === "franchise") {
      const cur = isoCenter();
      const frs = franchiseList().filter((f) => !(cur?.type === "company" && cur.name === f.name));
      if (frs.length) goCompany(frs[Math.floor(Math.random() * frs.length)].name);
      return;
    }
    if (settings.randomRole === "company") {
      const cur = isoCenter();
      const cos = companyNames().filter((c) => c.listed && !(cur?.type === "company" && cur.name.toLowerCase() === c.name.toLowerCase()));
      if (cos.length) goCompany(cos[Math.floor(Math.random() * cos.length)].name);
      return;
    }
    const role = (settings.randomRole || undefined) as Kind | undefined;
    // a role that's switched off has no one on the chart: switch it on first (as if pressed in the Roles panel)
    if (role && !settings.roles[role].on) {
      settings.roles[role].on = true;
      document.querySelector(`#roleRows [data-role="${role}"]`)?.setAttribute("aria-pressed", "true");
      save();
      rebuild("push");
    }
    const t = randomPerson(role);
    if (t) isolateCenter(t);
  };
  dropdown({
    btn: roleBtn,
    menu: roleMenu,
    align: true,
    fill: fillRoleMenu,
    pick: (v) => {
      settings.randomRole = v;
      save();
      showRole();
      pick();
    },
  });
  $("randomPerson").addEventListener("click", pick);
  // the wordmark starts over: the default roles, and a director at random with no history behind them
  $("home").addEventListener("click", () => {
    collabFor.clear();
    settings.randomRole = "director"; // (Random goes on as it started: another director)
    showRole();
    const roles = defaultRoles();
    if (ROLES.some((k) => settings.roles[k].on !== roles[k].on)) {
      settings.roles = roles;
      save();
      syncControls();
      trail = [];
      rebuild("none"); // (the people with the default roles, to choose from)
    }
    const t = randomStart();
    if (!t) return;
    trail = [toIso(t)];
    showLevel(true);
  });
  bindHistory();

  // the Roles panel's studio and franchise rows: each a menu (studios as in search: 5+ films, 2+ directors, most
  // films first; franchises A to Z); choosing one opens its view
  const picker = (btnId: string, menuId: string, list: () => { name: string; count: number }[]) =>
    dropdown({
      btn: $(btnId),
      menu: $(menuId),
      fill: () => list().map((c) => `<li><button type="button" data-pick="${esc(c.name)}">${esc(c.name)}<span class="n">${c.count}</span></button></li>`).join(""),
      pick: goCompany,
    });
  // (studios with several repeat directors; a single director's studio is found by searching, and leads to them)
  picker("companyBtn", "companyMenu", () => companyNames().filter((c) => c.listed).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)));
  picker("franchiseBtn", "franchiseMenu", () => franchiseList().sort((a, b) => a.name.replace(/^(The|A) /, "").localeCompare(b.name.replace(/^(The|A) /, ""))));
}

/** Whether a film's or person's graph would show more than the one person (with the roles now switched on). */
function viable(t: Target) {
  const c = toIso(t);
  const r = ranking(c);
  return c.type === "line" ? !!r.subject && r.initial.length >= 1 : r.initial.length >= 2;
}
/** One of `pool` at random whose graph shows more than one person (any, if a few dozen tries find none). */
function randomViable(all: Target[]): Target | null {
  // (never one of the recent views, the current one included)
  const recent = new Set(trail.map(isoKey));
  const pool = all.filter((t) => !recent.has(isoKey(toIso(t))));
  if (!pool.length) return null;
  for (let i = 0; i < 40; i++) {
    const t = pool[Math.floor(Math.random() * pool.length)];
    if (viable(t)) return t;
  }
  return pool[Math.floor(Math.random() * pool.length)];
}
/** A film with a few people on it, or someone with a career here, at random. */
function randomFilm(): Target | null {
  const cur = isoCenter();
  const films = fullGraph.nodes.filter((n) => !n.m.external && n.lines.length >= 4 && !(cur?.type === "film" && cur.id === n.m.id));
  return randomViable(films.map((n) => ({ type: "film", n })));
}
/** Someone with a career here; with a role, someone with 3+ credits in it. */
function randomPerson(role?: Kind): Target | null {
  const cur = isoCenter();
  // (never the person already showing: picking them again would look like nothing happened)
  // (only people with 3+ covered films: lines can come from uncovered films alone, but random picks don't)
  const people = fullGraph.lines.filter((l) => (role ? l.credits[role] >= 3 : l.total >= 3) && !(cur?.type === "line" && cur.key === l.key));
  // (never someone whose graph would be just them)
  return randomViable(people.map((line) => ({ type: "line", line })));
}

/** Where a visit starts when the link names nowhere: someone who's mainly a director, with 3+ films here
 *  (anyone, if there are none). */
function randomStart(): Target | null {
  const ds = fullGraph.lines.filter((l) => l.kind === "director" && l.credits.director >= 3);
  return ds.length ? randomViable(ds.map((line) => ({ type: "line", line }))) : randomPerson();
}

const initialHash = location.hash; // captured before the first rebuild clears the selection
function restoreSelection() {
  const h = parseHash(initialHash);
  trail = h.trail.filter(isoExists).slice(-RECENT);
  // nothing in the link: start on a director at random
  if (!trail.length) {
    const t = randomStart();
    if (t) trail = [toIso(t)];
  }
  if (trail.length) showLevel(false, restored);
  else {
    startSimulation(new Map());
    fitAll();
  }
}

// ---------- films not in the library ----------
// Directors' complete filmographies from TMDB (scripts/tmdb-directors.mjs -> data/external.json).
type ExternalFilm = { tmdb: string; title: string; originalTitle: string; date: string | null; overview: string | null; votes: number; rating: number };
type ExternalFile = {
  directors: Record<string, { name: string; films: ExternalFilm[]; pinned?: boolean }>;
  /** full credits per missing film (people use Jellyfin ids where the name matched, else "tmdb-<id>") */
  films?: Record<string, ExternalFilm & { people: { id: string; name: string; type: string }[] }>;
  /** pinned directors' regular collaborators, shown like the directors themselves */
  pinnedPeople?: string[];
};
let externals: Movie[] = [];
/** people shown even though the corpus has few or none of their films: pinned directors (external.json marks them
 *  `pinned`) and their regular collaborators (`pinnedPeople`) */
const pinnedPeople = new Set<string>();

/** Directors' films not in the corpus that are major for them, whatever their vote count: at least a fifth of the
 *  votes of the director's own best known film (and 50 at least). A flat count (settings.external) left out the
 *  smaller, often non-American directors' key films, e.g. Mike Leigh's Topsy-Turvy. */
const notableExternal = new Set<string>();
function loadExternals(ext: ExternalFile) {
  const have = new Set(lib.movies.map((m) => m.tmdb).filter(Boolean));
  const today = new Date().toISOString().slice(0, 10);
  // (forthcoming films count, with a release date up to six months ahead: notable, though few have voted yet)
  const horizon = new Date(Date.now() + 182 * 864e5).toISOString().slice(0, 10);
  const byId = new Map<string, Movie>();
  for (const id of ext.pinnedPeople ?? []) pinnedPeople.add(id);
  for (const [personId, d] of Object.entries(ext.directors)) {
    if (d.pinned) pinnedPeople.add(personId);
    const top = Math.max(0, ...d.films.map((f) => f.votes ?? 0));
    for (const f of d.films)
      if ((f.votes ?? 0) >= Math.max(50, Math.min(settings.external, top * 0.2)) || (f.date && f.date > today && f.date <= horizon))
        notableExternal.add(f.tmdb);
    for (const f of d.films) {
      if (have.has(f.tmdb) || !f.date || f.date > horizon) continue;
      let m = byId.get(f.tmdb);
      if (!m)
        byId.set(
          f.tmdb,
          (m = {
            id: `tmdb:${f.tmdb}`,
            title: f.title,
            originalTitle: f.originalTitle !== f.title ? f.originalTitle : null,
            year: +f.date.slice(0, 4),
            premiere: f.date,
            runtimeMin: null,
            rating: null,
            community: f.rating || null,
            critic: null,
            genres: [],
            tags: [],
            countries: [],
            studios: [],
            people: [],
            overview: f.overview,
            tagline: null,
            imdb: null,
            tmdb: f.tmdb,
            external: true,
            votes: f.votes,
            hasPoster: false,
            user: { played: false, playCount: 0, lastPlayed: null, favorite: false, progress: null },
          }),
        );
      const full = ext.films?.[f.tmdb];
      if (full) m.people = full.people; // full credits: connects to everyone's lines
      else if (!m.people.some((p) => p.id === personId)) m.people.push({ id: personId, name: d.name, type: "Director" });
    }
  }
  externals = [...byId.values()];
}

/** Shorts (40 minutes or less, the Academy's line) stay out of the graph. */
let runtimes: Record<string, number> = {};
const SHORT_MAX = 40;
const isShort = (m: Movie) => {
  const min = m.runtimeMin ?? (m.tmdb ? runtimes[m.tmdb] : undefined);
  return !!min && min <= SHORT_MAX;
};

/** The corpus plus directors' other films with at least the chosen number of TMDB votes, without shorts. */
function allMovies(): Movie[] {
  // (franchise films are always on: a franchise's view is all of it)
  const ext = externals.filter((m) => m.franchise || (settings.external >= 0 && ((m.votes ?? 0) >= settings.external || notableExternal.has(m.tmdb!))));
  return [...lib.movies, ...ext].filter((m) => !isShort(m));
}

// ---------- boot ----------
/** Films' credits as site/ ships them (scripts/pack.mjs: [person, type] index pairs into tables of people and
 *  types) turned back into { id, name, type }. Files without the tables (data/ served as is) pass through. */
type Packed = { credits?: { people: [string, string][]; types: string[] } };
function unpack(d: Packed | null, films: (d: any) => { people: unknown }[]) {
  if (!d?.credits) return d;
  const { people, types } = d.credits;
  for (const f of films(d)) f.people = (f.people as [number, number][]).map(([p, t]) => ({ id: people[p][0], name: people[p][1], type: types[t] }));
  delete d.credits;
  return d;
}

/** One of the corpus's files (null if it's missing or broken). */
const getData = (name: string) =>
  fetch(`${DB}/${name}.json`) // (relative: the site may live in a subfolder, as on GitHub Pages)
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);

async function init() {
  restore();
  readColors();
  readFonts();
  // (the canvas measures labels in these faces: redraw once they've arrived)
  document.fonts.ready.then(() => {
    labelPlan = null;
    relabel = true;
    requestDraw();
  });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", readColors);
  try {
    // every file the graph needs at once (only movies.json is required); then each loaded in the order they depend
    // on. What only the card shows (imdb, posters, people, studios) follows once the graph is up: on a phone that's
    // a fifth of the download not standing between the page and its graph.
    const [movies, ext, co, rt, frs, dist] = await Promise.all(["movies", "external", "companies", "runtimes", "franchises", "distributors"].map(getData));
    if (!movies) throw new Error(`no ${DB}/movies.json`);
    unpack(movies, (d) => d.movies);
    unpack(ext, (d) => Object.values(d.films));
    unpack(frs, (d) => Object.values(d.films));
    lib = movies;
    if (ext) loadExternals(ext);
    if (co) companiesByTmdb = co;
    if (rt) runtimes = rt;
    if (frs) loadFranchises(frs);
    assignStudios([...lib.movies, ...externals], dist);
  } catch (e) {
    console.error(e); // (don't swallow it: a failure here leaves the page without a graph or working controls)
    $<HTMLInputElement>("q").placeholder = `Couldn’t load data/${DB}/movies.json`;
    return;
  }
  if (lib.name) document.title = `Antimony · ${lib.name}`;
  bindControls();
  syncControls(); // (the roles and gauges as restored)
  resize();
  // (not simulated yet: the view restoreSelection opens is simulated instead; the whole corpus's overview, the
  // slowest of all to solve, only if that's what it opens)
  rebuild("replace", false);
  d3.select(canvas).call(zoom).on("dblclick.zoom", null);
  restoreSelection();
  new ResizeObserver(resize).observe(canvas);
  loadCardData();
}

/** The files only the card reads, fetched after the graph is drawn; the card is redrawn once they're in. */
async function loadCardData() {
  const [im, pst, ppl, sti] = await Promise.all(["imdb", "posters", "people", "studios"].map(getData));
  // (the files win, as they did when they loaded first; franchises.json only filled their gaps)
  if (im) imdbByTmdb = { ...imdbByTmdb, ...im };
  if (pst) posters = { ...posters, ...pst };
  if (ppl) peopleInfo = ppl;
  if (sti) studioInfo = sti;
  if (previewing !== null) return;
  const top = panelBody.scrollTop;
  showDetails(isoCenter());
  panelBody.scrollTop = top;
}
init();
