// What every part shares: small helpers, the settings, the canvas and its colors and fonts, and the state the
// parts change (S).
import * as d3 from "d3";
import { type FilmNode, type Graph, type IsoCenter, type Kind, type Line, ROLES, type YearSlot } from "./graph";
import type { Control } from "./layout";
import { isWire } from "./model";
import { MOBILE } from "./device";


// ---------- helpers ----------
export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]);
export const fmtDate = (t: number) =>
  new Date(t).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });

export const AXIS_H = 0; // no top axis any more: years are marked behind the graph (drawYearGrid)

/** Line styling per role. Hues alone can't separate five roles for every viewer, so each also gets a dash pattern. */
/** Draw order per role (later = on top). Lines are told apart by color alone; dashes slid around as lines moved. */
export const STYLE: Record<Kind, { order: number }> = {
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
export const DRAW_ORDER = [...ROLES].sort((a, b) => STYLE[a].order - STYLE[b].order);

/** The physics controls' starting points (every new graph starts from them: see showLevel). */
const SPREAD_DEFAULT = 55, STRAIGHT_DEFAULT = 50; // (both gauges half full)
export const settings = {
  /** the one physics control: tight (people's films pull together) to loose (unrelated films push apart) */
  tension: 75 - SPREAD_DEFAULT / 2, // how strongly each person's consecutive films pull together
  repulsion: (SPREAD_DEFAULT + 10) * 0.3, // how strongly unrelated films push each other apart
  straightness: STRAIGHT_DEFAULT, // the Stiffness control (0-100): how strongly each film is pulled onto the straight path between its line neighbors
  glow: true, // cel-style glow on lines and drop shadows on films
  studios: !MOBILE, // production-company blobs behind the graph (not on a phone: no room, and no distributors)
  dim: false,
  randomRole: "director", // the category Random picks from ("" = anyone; "film", "company", "franchise"): set to the one a visit starts on
};

export type Target = { type: "film"; n: FilmNode } | { type: "line"; line: Line };

/** What the app's parts share and change: the graph showing, the view, what's hovered and held, the trail. */
export const S = {
  graph: undefined as unknown as Graph,
  years: [] as YearSlot[],
  worldW: 1,
  sim: undefined as unknown as d3.Simulation<FilmNode, undefined> | undefined,
  transform: d3.zoomIdentity,
  aspect: 1, // vertical stretch relative to horizontal
  userMoved: false,
  frameOnSettle: false, // a selection restored from the URL is framed once the layout settles
  hover: null as Target | null,
  /** People clicked to hold their highlight (hovering shows it for a moment; clicking keeps it, and adds to what's
   *  already held). Clicking a film holds everyone on it: the film itself is never held (see togglePin). */
  held: [] as Target[],
  /** What was last clicked or tapped to hold it (a second tap on it opens its graph: phones don't reliably send
   *  double-clicks). */
  lastPicked: null as Target | null,
  relabel: false,
  quadtree: undefined as unknown as d3.Quadtree<FilmNode>,
  quadDirty: true, // films have moved since the quadtree was built (it's rebuilt when next used)
  W: 0,
  H: 0,
  dpr: 1, // device pixels per CSS pixel
  /** Screen y of inactive films, computed from the drawn curves each frame (see placeInactiveScreen). */
  inactiveSY: new Map<FilmNode, number>(),
  /** World units between connection points in a film's bundle: the gap they're drawn at (fixed in pixels, see
   *  slotGap) as it measures in the whole-graph view, so the physics straightens each line through the point where
   *  it's actually drawn (set by fitAll). Slots themselves are kept in these units: 0 the middle, ±1 the next... */
  slotW: 3,
  controls: [] as Control[],
  /** Held label decisions while a layout solves: "t:<film>" -> title direction, "n:<person>:<side>" -> leader length
   *  and the name's shift up or down. */
  labelPlan: null as Map<string, "up" | "down" | [number, number] | false> | null,
  labelRecording: false, // debug: settle before drawing
  /** A role hovered in the sidebar: every line of that role is highlighted, as if all were hovered at once. */
  roleHover: null as Kind | null,
  /** The zoom level at which the whole graph fits; label budgets grow as you zoom in past it. */
  fitK: 1,
  /** The view fitAll last framed the whole graph in (what a company's large name is sized and placed for). */
  homeView: null as d3.ZoomTransform | null,
  /** The company zone under the pointer (when it isn't over a film or person): its films are highlighted. */
  studioHover: null as string | null,
  /** A company zone that was clicked: its films stay highlighted (and only its zones show) until it's clicked again. */
  studioPinned: null as string | null,
  // Touch: no hover (a finger's touch is a tap or a drag); taps find what's nearby, being less precise than a
  // pointer; and tapping what's already selected opens its graph (as double-clicking does: phones don't
  // reliably send double-clicks).
  touchInput: false,
  trail: [] as IsoCenter[], // recent views, oldest first
};
/** The people a film or person stands for when clicked. */
/** The wire joining a graph's films that nobody in it is on (see isoGraph): a line, but nobody's. */
/** The people on a film (its lines, but the wire). */
export const peopleOn = (n: FilmNode) => n.lines.filter((l) => !isWire(l));
/** A line's color: its person's main role's, the wire's gray. */
export const lineColor = (l: Line) => (isWire(l) ? colors.muted : colors[l.kind]);
const pinPeople = (t: Target): Line[] => (t.type === "line" ? [t.line] : peopleOn(t.n));
const isPinned = (l: Line) => S.held.some((h) => h.type === "line" && h.line.key === l.key);
/** Whether clicking it again would let go: everyone it stands for is held. */
export const allPinned = (t: Target) => pinPeople(t).every(isPinned);
/** What's held after clicking a film or person: their people added, or, if they're all held already, let go. */
export function togglePin(t: Target): Target[] {
  const ps = pinPeople(t);
  if (allPinned(t)) return S.held.filter((h) => !(h.type === "line" && ps.some((l) => l.key === h.line.key)));
  return [...S.held, ...ps.filter((l) => !isPinned(l)).map((line): Target => ({ type: "line", line }))];
}
/** Whether a film or person is one of those held (a person on a held film counts: holding a film holds everyone on it). */
export const isHeld = (t: Target | null) =>
  !!t && S.held.some((h) => sameTarget(h, t) || (t.type === "line" && h.type === "film" && peopleOn(h.n).some((l) => l.key === t.line.key)));
/** What's held, as people: a held film stands for everyone on it. */
export const heldPeople = (): Target[] => S.held.flatMap((t): Target[] => (t.type === "line" ? [t] : peopleOn(t.n).map((line) => ({ type: "line", line }))));
export const sameTarget = (a: Target, b: Target) => (a.type === "film" ? b.type === "film" && a.n.m.id === b.n.m.id : b.type === "line" && a.line.key === b.line.key);

// ---------- canvas & view ----------
export const canvas = $<HTMLCanvasElement>("canvas");
export const ctx = canvas.getContext("2d")!;

export const sx = (n: FilmNode) => S.transform.x + S.transform.k * n.x!;
export const sy = (n: FilmNode) => S.inactiveSY.get(n) ?? S.transform.y + S.transform.k * S.aspect * n.y;
export const sxw = (wx: number) => S.transform.x + S.transform.k * wx;

export const colors: Record<string, string> = {};
/** The typefaces the canvas draws with, read from the page's font variables (so CSS and canvas always agree). */
export const fonts = {
  display: `"bodega-serif", Georgia, serif`, // studio names on the background (and the panels' headings)
  mono: `"Courier Prime", "courier-std", "Courier New", ui-monospace, monospace`, // name tags
  title: `"futura-pt", Futura, "Century Gothic", system-ui, sans-serif`, // film titles
  print: `"bodega-serif", Georgia, serif`, // year numbers
};
export function readFonts() {
  const cs = getComputedStyle(document.documentElement);
  for (const k of Object.keys(fonts) as (keyof typeof fonts)[]) fonts[k] = cs.getPropertyValue(`--${k}`).trim() || fonts[k];
}

