// Drawing the graph: lines, films, names and titles, highlights.
import * as d3 from "d3";
import type { FilmNode, Kind, Line } from "./graph";
import { evalAt, tangents, tracePath as traceCurve } from "./curve";
import { AXIS_H, colors, ctx, DRAW_ORDER, fonts, heldPeople, isHeld, lineColor, peopleOn, S, sameTarget, settings, STYLE, sx, sy, type Target } from "./base";
import { isKey, keyFilms, pathPts, PRESETTLE, reach, slots } from "./layout";
import { drawStudios, drawStudioTitle, drawYearGrid, haloText } from "./zones";
import { fitLabels, labelFitSteps } from "./view";
import { isoCenter } from "./nav";
import { updateHint } from "./controls";
import { companyFilms, studioOf } from "./library";
import { isWire } from "./model";
// ---------- drawing ----------
let drawQueued = false;
export function requestDraw() {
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
export function screenCurve(l: Line) {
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
  S.inactiveSY = new Map();
  for (const l of S.graph.lines) {
    const k = keyFilms.get(l);
    if (!k || k.length === l.films.length) continue;
    const c = screenCurve(l);
    for (const n of l.films) if (!isKey(n, l)) S.inactiveSY.set(n, evalAt(c.xs, c.ys, c.ms, sx(n)));
  }
}

/** Dot radius at the current zoom. */
const dotR = (k = S.transform.k) => Math.max(1.4, Math.min(4.5, 1.6 * Math.sqrt(k)));
/** Screen gap between connection points: fixed in pixels so films stay compact at any zoom or stretch. */
export const slotGap = (k = S.transform.k) => 2 * dotR(k) + 1.2;
/** Screen y of where line l passes through film n (its connection point in the film's bundle). */
const slotY = (n: FilmNode, l: Line) => sy(n) + (slots.get(n)?.get(l) ?? 0) * slotGap();
/** Screen half-height of a film's bundle. */
export const barHalf = (n: FilmNode) => ((n.lines.length - 1) / 2) * slotGap();

export function traceLine(l: Line, p: CanvasRenderingContext2D | Path2D = ctx) {
  const c = screenCurve(l);
  if (c.xs.length > 1) traceCurve(p, c.xs, c.ys, c.ms);
}

export function focusOf(t: Target | null): Set<Line> {
  if (!t) return new Set();
  return new Set(t.type === "line" ? [t.line] : peopleOn(t.n));
}

/**
 * What's isolated: a selection locks its lines in place; without one, hovering previews.
 * `emph` is the part of the isolated set under the cursor, drawn heavier.
 */
/** Whether someone is in a graph in a role (the role they were picked in, see picks). */
export const hasRole = (l: Line, k: Kind) => !isWire(l) && l.kind === k;



/** The hover, unless it's over something already held (which changes nothing but its line's width: see thick). */
export const preview = () => (S.hover && !isHeld(S.hover) ? S.hover : null);

function focusState() {
  // `thick`: a held person under the mouse; only their line (and its leaders) is drawn heavier
  // (and the person whose graph it is, under the mouse)
  const c = isoCenter();
  const thick = new Set<Line>(S.hover?.type === "line" && (isHeld(S.hover) || (c?.type === "line" && c.key === S.hover.line.key)) ? [S.hover.line] : []);
  if (S.roleHover && !S.hover && !S.held.length)
    return { focus: new Set(S.graph.lines.filter((l) => hasRole(l, S.roleHover!))), emph: new Set<Line>(), thick };
  // everything held, plus the hover (a preview of adding it); with something held, the hovered part stands out
  const focus = new Set<Line>();
  const emph = new Set<Line>();
  const p = preview();
  const hp = heldPeople();
  for (const t of p ? [...hp, p] : hp) for (const l of focusOf(t)) focus.add(l);
  if (S.held.length && p) for (const l of focusOf(p)) emph.add(l);
  return { focus, emph, thick };
}

const LINE_W = 1; // every line is thin; only an isolated person's own line is drawn heavy
/** An emphasized line (hovered while something is held). */
const HIGHLIGHT_W = 2.6;

/** Labels drawn last frame and what they point at, so names and titles can be hovered and clicked.
 *  Diagonal (film title) boxes are stored in a frame rotated 45°, where they're axis-aligned. */
export let labelHits: { box: [number, number, number, number]; target: Target; diag?: "up" | "down"; rect?: Rect }[] = [];

/** An oriented label rectangle: center, direction (cos, sin) of the text, half width and half height. */
type Rect = { cx: number; cy: number; c: number; s: number; hw: number; hh: number };
export const inRect = (r: Rect, x: number, y: number, m = 0) => {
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
export function tagColor(c: string) {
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
export const toDiag = (x: number, y: number, dir: "up" | "down" = "up") =>
  dir === "up" ? ([(x - y) * SQ, (x + y) * SQ] as const) : ([(x + y) * SQ, (y - x) * SQ] as const);

/** Greedy label placement: draws a label only if its box doesn't overlap one already drawn. */
export class Labeler {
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
    const planned = this.noPlan ? undefined : S.labelPlan?.get(key);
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
    if (S.labelRecording) S.labelPlan!.set(key, best ? [best.L, best.dy] : false);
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
    if (x > S.W || x + w * SQ < 0 || Math.max(y, y + dy * w * SQ) < AXIS_H || Math.min(y, y + dy * w * SQ) > S.H) return false;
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
    if (box[2] < 0 || box[0] > S.W || box[3] < AXIS_H || box[1] > S.H) return false;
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

export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;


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
export function cancelHover() {
  clearTimeout(hoverTimer);
  S.hover = null;
  hoverPaused = false; // (the graph is about to start a layout of its own)
}
/** The layout holds still while something's hovered (so it doesn't slide out from under the mouse), and carries on
 *  from where it was once nothing is. */
let hoverPaused = false;
function pauseForHover() {
  if (!S.sim) return;
  if (S.hover && !hoverPaused && S.sim.alpha() > S.sim.alphaMin()) {
    S.sim.stop();
    hoverPaused = true;
  } else if (!S.hover && hoverPaused) {
    hoverPaused = false;
    S.sim.restart();
  }
}
export function requestHover(t: Target | null) {
  clearTimeout(hoverTimer);
  if (sameT(t, S.hover)) return;
  hoverTimer = window.setTimeout(() => {
    if (sameT(t, S.hover)) return;
    S.hover = t;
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
export function noGlow() {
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

export function draw() {
  if (!S.graph) return;
  updateHint();
  curveCache = new Map();
  placeInactiveScreen();
  ctx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0);
  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, S.W, S.H);
  drawYearGrid(); // printed on the background, so the company cut-outs knock it out
  if (settings.studios) drawStudios();
  drawStudioTitle();

  const { focus, emph, thick } = focusState();
  const anyFocus = focus.size > 0;
  // highlight strength: hover highlights fade in and out (a selection is always full strength)
  const hf = !anyFocus ? 0 : S.held.length || !S.hover ? 1 : hoverFade();
  const r = dotR();
  const visibleX = (x: number) => x > -40 && x < S.W + 40;
  const lineInView = (l: Line) => sx(l.films[l.films.length - 1]) > -40 && sx(l.films[0]) < S.W + 40;
  const inView = (n: FilmNode) => {
    const x = sx(n);
    const y = sy(n);
    return visibleX(x) && y > AXIS_H - 10 && y < S.H + 10;
  };
  const isoNow = isoCenter();
  const inFocus = (n: FilmNode) => n.lines.some((l) => focus.has(l));
  // One style per line, shared by the line and the leaders at its ends so they always match.
  const hovered = focusOf(S.hover);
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
    for (const l of S.graph.lines) if (l.kind === kind && !isWire(l) && l.films.length > 1 && !focus.has(l) && lineInView(l)) traceLine(l);
    softStroke(colors[kind], LINE_W);
  }
  // (the wire through the films nobody's on: gray, as the background lines)
  for (const l of S.graph.lines)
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
      ? new Set(companyFilms(isoCo.name).map((n) => n.m.id))
      : isoCo?.type === "line"
        ? new Set((S.graph.byPerson.get(isoCo.key)?.films ?? []).map((n) => n.m.id))
        : isoCo?.type === "film"
          ? new Set([isoCo.id])
          : null;
  const dotted = (n: FilmNode) =>
    !!coFilms && !coFilms.has(n.m.id) && n.lines.length < 2 &&
    !(S.hover?.type === "film" && S.hover.n.m.id === n.m.id) && !S.held.some((t) => t.type === "film" && t.n.m.id === n.m.id);
  const DOT_R = Math.max(2.2, r * 0.42); // (a dotted film's dot: its outer edge)
  const dimmed = (n: FilmNode) => (anyFocus && !inFocus(n)) || (settings.dim && !n.m.user.played);
  const plated = (n: FilmNode) => inView(n) && !dotted(n);
  if (coFilms) {
    const dr = DOT_R; // (the outer edge, for both: a hollow one's outline is drawn inside it)
    for (const n of S.graph.nodes) {
      if (!inView(n) || !dotted(n)) continue;
      const x0 = sx(n), seen = n.m.user.played && !n.m.external;
      for (const l of n.lines) {
        const c = screenCurve(l);
        if (c.xs.length < 2) continue;
        const st = lineStyle(l);
        ctx.globalAlpha = (dimmed(n) ? lerp(1, 0.14, hf) : 1) * Math.max(st.alpha, 0.55);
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
    drawFilms(S.graph.nodes.filter((n) => dimmed(n) === faded && plated(n)), r);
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
  drawExits(S.graph.nodes.filter(plated));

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
  const solving = !!S.sim && !PRESETTLE && S.sim.alpha() > S.sim.alphaMin();
  // (except right after something's clicked to hold it: placed afresh then, with the mouse still over it, so
  // nothing moves when the mouse leaves)
  if (S.hover && !S.relabel) S.labelRecording = false; // replay: labels already showing don't move while you hover
  else if (solving && S.labelPlan && !S.relabel) S.labelRecording = false; // held while the layout solves
  else {
    S.labelPlan = new Map(); // placed fresh, and remembered for the next hover
    S.labelRecording = true;
    S.relabel = false;
  }
  // names: condensed semibold, white on their role's color (see placeAlong)
  const fs = S.W <= 700 || S.H <= 500 ? 0.85 : 1; // (phones, either way up: names and titles a size smaller)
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
        for (const o of S.graph.lines) {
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
    const inverted = S.hover?.type === "film" && S.hover.n.m.id === n.m.id;
    // every view titles only its own films (a film's: just it; a studio's, franchise's or person's: theirs); any
    // other film's title shows only while that film is hovered (whoever else is hovered or isolated)
    if (coFilms && !coFilms.has(n.m.id) && !inverted) return false;
    if (coFilms) color = colors.text;
    const alpha = anyFocus && !inverted && !inFocus(n) ? lerp(1, 0.14, hf) : 1;
    const gap = 7; // clear of the film's backing
    const at = (dir: "up" | "down") => [sx(n) + gap * 0.6, dir === "up" ? sy(n) - plateHalfH(n) - gap : sy(n) + plateHalfH(n) + gap] as const;
    // while the layout is solving, reuse the decision made when it started (see labelPlan)
    const key = `t:${n.m.id}`;
    const planned = labels.noPlan ? undefined : S.labelPlan?.get(key);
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
        if (S.labelRecording) S.labelPlan!.set(key, dir);
        return true;
      }
    }
    // no room either way: shown anyway (every film's title always shows), on its usual side
    labels.placeDiag(n.m.title, ...at(pref), color, font, asFilm(n), pref, onTop, true, inverted, alpha);
    if (S.labelRecording) S.labelPlan!.set(key, pref);
    return true;
  };
  ctx.textBaseline = "middle";

  // the isolation's subject: always labeled first (a person's name tag on top of everything, like their line)
  const iso = isoCenter();
  if (iso?.type === "film") {
    const n = S.graph.byFilm.get(iso.id);
    if (n && inView(n)) {
      placeTitle(n, colors.text, `600 ${11.5 * fs}px ${TF}`);
    }
  } else if (iso?.type === "line") {
    const l = S.graph.byPerson.get(iso.key);
    if (l) {
      labels.topNames = true;
      placeName(l, nameFont, colors.text, 6);
      labels.topNames = false;
    }
  }

  /** The labels shown when nothing is hovered (held in place while you hover in an isolation). */
  const placeBaseLabels = (titles = true) => {
    // a person's graph at rest: their films' titles come first, so they always show (whoever else is named)
    const owner = titles && iso?.type === "line" ? S.graph.byPerson.get(iso.key) : undefined;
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
      const center = iso.type === "film" ? S.graph.byFilm.get(iso.id) : undefined;
      const company = iso.type === "company" ? new Set(companyFilms(iso.name).map((n) => n.m.id)) : null;
      const titled = center
        ? S.graph.nodes.filter((n) => n !== center && n.lines.filter((l) => center.lines.includes(l)).length >= 2)
        : company
          ? S.graph.nodes.filter((n) => company.has(n.m.id)) // a company's view: its films
          : []; // (a person's: placed first, above)
      for (const n of titled) if (inView(n)) placeTitle(n, colors.muted);
    }
  };

  if (S.studioPinned) {
    // a clicked distributor: titles only for its films, and no other labels (the current film's title or person's
    // name, placed above, stays). Whose films: someone hovered (their name shows too), or everyone on a hovered
    // film, else the isolated person, else everyone's.
    const theirs =
      S.hover?.type === "line" ? [S.hover.line] : S.hover?.type === "film" ? S.hover.n.lines : iso?.type === "line" ? [S.graph.byPerson.get(iso.key)].filter((l): l is Line => !!l) : null;
    if (S.hover?.type === "line") placeName(S.hover.line, nameFont, colors.text, 6);
    const films = theirs ? [...new Set(theirs.flatMap((l) => l.films))] : S.graph.nodes;
    for (const n of films) if (inView(n) && studioOf.get(n.m.id) === S.studioPinned) placeTitle(n, colors.text);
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
    const owner = iso?.type === "line" ? S.graph.byPerson.get(iso.key) : undefined;
    const linesOf = (ts: Target[]) => [...new Set([...ts.flatMap((t) => (t.type === "line" ? [t.line] : t.n.lines)), ...(owner && ts.length ? [owner] : [])])];
    const meeting = (ls: Line[]) =>
      ls.length === 1
        ? ls[0].films
        : [...new Set(ls.flatMap((l) => l.films))]
            .filter((n) => n.lines.filter((l) => ls.includes(l)).length >= 2)
            .sort((a, b) => a.t - b.t); // (in release order, whatever order they were held in)
    const pinnedToo = S.hover && !S.held.some((h) => sameTarget(h, S.hover!)) ? [...S.held, S.hover] : S.held;
    if (S.hover?.type === "film" && inView(S.hover.n)) {
      labels.noPlan = false; // (where its title was at rest)
      placeTitle(S.hover.n, colors.text, titleFont, true); // (on top of everything, as is its plate: see flush below)
      labels.noPlan = !!iso;
    }
    for (const t of S.held) if (t.type === "film" && inView(t.n)) placeTitle(t.n, colors.text); // (pinned films' titles first)
    const films = meeting(linesOf(pinnedToo));
    for (const l of [...ordered].reverse()) placeName(l, nameFont, colors.text, 6);
    for (const n of films) if (inView(n)) placeTitle(n, colors.text);
  } else placeBaseLabels();
  // every other film's title too, however crowded or far out (last, so the ones above get the best places; not a
  // clicked distributor's view, which titles only its films, nor a film shown as a dot)
  if (!S.studioPinned) for (const n of S.graph.nodes) if (inView(n) && !dotted(n)) placeTitle(n, colors.muted);

  labels.flush(() => {
    // the person whose graph it is: their line (in its usual style) and films go above everyone's names
    const subject = iso?.type === "line" ? S.graph.byPerson.get(iso.key) : undefined;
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
    if (S.hover?.type === "film" && plated(S.hover.n)) {
      drawFilms([S.hover.n], r);
      drawExits([S.hover.n], true);
    }
  }, () => {
    // every film's plate over the people's tags and leaders (only where some are, else nothing to cover)
    if (!labelHits.some((h) => h.target.type === "line")) return;
    const films = S.graph.nodes.filter(plated);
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
export const MAX_ASPECT = 12;

/** How many people may be named at once: grows with zoom (roughly with the area you're looking at). */
function nameBudget() {
  // (everyone's named: hiding some freed room nowhere useful)
  return Infinity;
}

/**
 * People in order of relevance for naming:
 * - person isolation: how many films they share with that person, then how prolific they are
 * - film isolation: their tension weight on that film (role, billing), then how prolific they are
 * - otherwise: how prolific they are
 */
function rankedLines(): Line[] {
  const iso = isoCenter();
  const center = iso?.type === "line" ? S.graph.byPerson.get(iso.key) : undefined;
  const film = iso?.type === "film" ? S.graph.byFilm.get(iso.id) : undefined;
  const shared = new Map<Line, number>();
  if (center) for (const f of center.films) for (const l of f.lines) shared.set(l, (shared.get(l) ?? 0) + 1);
  const score = (l: Line) =>
    center ? (shared.get(l) ?? 0) * 1000 + l.total : film ? (l.weights.get(film.m.id) ?? 0) * 1000 + l.total : l.total;
  return S.graph.lines.filter((l) => !isWire(l)).sort((a, b) => score(b) - score(a));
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
export const PRINT_SIZE = 7, PRINT_SPACING = 2.6; // reference px
export function printStyle(size: number, z: number, color = colors.muted, strength = 0.3, fade = true) {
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
