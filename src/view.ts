// The view: what's under the pointer, zooming and fitting, and clicks, taps and drags on the graph.
import * as d3 from "d3";
import { type FilmNode, type Kind, ROLES } from "./graph";
import { allPinned, AXIS_H, canvas, colors, ctx, peopleOn, S, sameTarget, STYLE, sx, sy, type Target, togglePin } from "./base";
import { py, rebuildQuadtree, syncPathOff } from "./layout";
import { barHalf, draw, focusOf, inRect, type Labeler, labelHits, MAX_ASPECT, requestDraw, requestHover, slotGap, toDiag, traceLine } from "./draw";
import { studioAt } from "./zones";
import { previewCard, select, showDetails } from "./panel";
import { isolateCenter, q, toIso } from "./nav";
import { isWire } from "./model";
import { MOBILE } from "./device";
export function resize() {
  // (where the top bar ends: a phone's Filters open below it, see style.css)
  const top = document.querySelector(".top")?.getBoundingClientRect().bottom;
  if (top) document.documentElement.style.setProperty("--top-bottom", `${Math.round(top)}px`);
  const r = canvas.getBoundingClientRect();
  S.dpr = window.devicePixelRatio || 1;
  const big = S.W > 0 && (Math.abs(r.width - S.W) > S.W * 0.2 || Math.abs(r.height - S.H) > S.H * 0.2);
  S.W = r.width;
  S.H = r.height;
  canvas.width = Math.round(S.W * S.dpr);
  canvas.height = Math.round(S.H * S.dpr);
  // framed afresh for the new size, unless you've panned or zoomed yourself (but always when it changes a lot:
  // a phone turned on its side)
  if (S.graph && (!S.userMoved || big)) {
    resetFitMargins();
    fitAll();
  }
  draw(); // resizing clears the canvas, so repaint immediately rather than on the next frame
}

export function readColors() {
  const cs = getComputedStyle(document.documentElement);
  for (const k of ["bg", "surface", "panel", "cutout", "shadow", "ink", "text", "muted", "grid", "grid-faint", "axis", "unseen", ...ROLES])
    colors[k] = cs.getPropertyValue(`--c-${k}`).trim();
  requestDraw();
}

// ---------- hit testing ----------
function hitTest(mx: number, my: number): Target | null {
  if (!S.graph) return null; // still loading
  if (my < AXIS_H) return null;
  // names and titles are clickable too
  const label = labelHits.find(({ box, diag, rect }) => {
    if (rect) return inRect(rect, mx, my, 1);
    const [px, py] = diag ? toDiag(mx, my, diag) : [mx, my];
    return px >= box[0] && px <= box[2] && py >= box[1] && py <= box[3];
  });
  if (label) return label.target;
  // bundles: anywhere on the bar
  for (const n of S.graph.nodes) {
    const h = barHalf(n);
    if (h >= 0.5 && Math.abs(mx - sx(n)) <= 6 && Math.abs(my - sy(n)) <= h + 6) return { type: "film", n };
  }
  const k = S.transform.k;
  if (S.quadDirty) rebuildQuadtree();
  const n = S.quadtree.find((mx - S.transform.x) / k, (my - S.transform.y) / k, 7 / k);
  if (n) return { type: "film", n };

  // lines: test the drawn spline itself; a tight tolerance first, then a looser one; stronger roles first
  const candidates = S.graph.lines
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
    for (const l of S.graph.lines)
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

export const swatch = (k: Kind) => `<svg class="swatch" width="18" height="6"><line x1="1" y1="3" x2="17" y2="3" class="sw-${k}" /></svg>`;

// ---------- zoom & pointer ----------
export const zoom = d3
  .zoom<HTMLCanvasElement, unknown>()
  .scaleExtent([0.02, 60])
  .clickDistance(6) // (a click that moves a few pixels is still a click, not a tiny drag)
  // shift+wheel is reserved for vertical stretch
  .filter((e) => (!e.ctrlKey || e.type === "wheel") && !e.button && !(e.type === "wheel" && e.shiftKey))
  .on("zoom", (e) => {
    S.transform = e.transform;
    if (e.sourceEvent) (S.userMoved = true), (labelFitSteps = 0);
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
export let labelFitSteps = 0;
let fitMargins = { l: 20, r: 20, t: 12, b: 12 };
export function resetFitMargins() {
  fitMargins = S.trail.length ? { l: 190, r: 190, t: 60, b: 60 } : { l: 40, r: 40, t: 44, b: 44 };
  capFitMargins(fitMargins);
}
/** Room kept for labels: at most 35% of the width each side and 30% of the height (on a phone, much less: the
 *  graph comes first there, and labels near the edges can be panned to). */
function capFitMargins(m: typeof fitMargins) {
  const ins = panelInsets();
  const narrow = S.W <= 700 || S.H <= 500; // (phones, either way up: see style.css)
  const w = narrow ? S.W * 0.1 : S.W * 0.35, h = narrow ? (S.H - ins.t - ins.b) * 0.1 : S.H * 0.3;
  m.l = Math.min(m.l, w); m.r = Math.min(m.r, w); m.t = Math.min(m.t, h); m.b = Math.min(m.b, h);
}
export function fitLabels(labels: Labeler) {
  labelFitSteps--;
  const PAD = 40; // extra breathing room beyond the measured labels (labels shift a little once it settles)
  let nx0 = Infinity, nx1 = -Infinity, ny0 = Infinity, ny1 = -Infinity;
  const ys = S.graph.nodes.map((n) => n.y).sort((p, q) => p - q);
  const lo = S.trail.length ? -Infinity : d3.quantileSorted(ys, 0.02)!, hi = S.trail.length ? Infinity : d3.quantileSorted(ys, 0.98)!;
  for (const n of S.graph.nodes) {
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
export function panelInsets() {
  const side = document.querySelector(".sidebar")!.getBoundingClientRect();
  const top = document.querySelector(".top")!.getBoundingClientRect();
  const beside = side.top < S.H / 2; // sidebar to the right (wide) or below (narrow)
  // (a phone on its side: the graph fills the screen, under the card, which folds out of the way)
  const under = matchMedia("(max-height: 500px)").matches;
  return {
    l: 0,
    r: beside && !under ? Math.max(0, S.W - side.left) : 0,
    t: Math.max(0, top.bottom),
    b: beside ? (matchMedia("(hover: none), (max-width: 700px)").matches ? 0 : HINT_ROOM) : Math.max(0, S.H - side.top),
  };
}

export function fitAll(duration = 0, fromLabels = false) {
  if (!S.graph?.nodes.length) return;
  // reserve room around the films for their labels (measured by fitLabels), and for the panels over the canvas
  const ins = panelInsets();
  const l = fitMargins.l + ins.l, r = fitMargins.r + ins.r, t = fitMargins.t + ins.t, b = fitMargins.b + ins.b;
  const k = Math.max(1e-4, (S.W - l - r) / S.worldW);
  S.fitK = k;
  const { mid, h } = yExtent(S.graph.nodes, !S.trail.length);
  // heights stretched to fill the space, but only so far: a graph that's nearly flat (its lines all within a few
  // units of each other) would otherwise be stretched dozens of times over, magnifying every small wobble into a
  // spike. (Usual views stretch 5-11 times.) One that doesn't fill the space is centered in it.
  const room = S.H - AXIS_H - t - b;
  S.aspect = Math.min(MAX_ASPECT, Math.max(1e-3, room / (h * k)));
  S.slotW = slotGap(k) / (k * S.aspect);
  syncPathOff();
  rebuildQuadtree();
  const x0 = Math.min(...S.graph.nodes.map((n) => n.x!));
  const spare = Math.max(0, room - h * k * S.aspect) / 2;
  const view = d3.zoomIdentity.translate(l - k * x0, AXIS_H + t + spare - k * S.aspect * (mid - h / 2)).scale(k);
  S.homeView = view;
  setView(view, duration, () => {
    // then measure the labels (see fitLabels) — only once the layout has (nearly) settled, so the view
    // doesn't keep re-zooming while things move
    if (!fromLabels) labelFitSteps = 2;
    requestDraw();
  });
}

/** Select something and frame everything it connects to. */
export function isolate(t: Target) {
  select([t]);
  zoomToFilms([...new Set([...focusOf(t)].flatMap((l) => l.films))], true);
}

function zoomToFilms(films: FilmNode[], allowZoomOut = false) {
  const [x0, x1] = d3.extent(films, (n) => n.x!) as [number, number];
  const { mid, h } = yExtent(films);
  // frame them in the open area between the panels
  const ins = panelInsets();
  const vw = S.W - ins.l - ins.r, vh = S.H - ins.t - ins.b;
  const k = Math.max(allowZoomOut ? 0 : S.transform.k, Math.min(12, (vw * 0.7) / Math.max(1, x1 - x0), (vh * 0.6) / (h * S.aspect)));
  S.userMoved = true;
  setView(d3.zoomIdentity.translate(ins.l + vw / 2 - (k * (x0 + x1)) / 2, ins.t + vh / 2 - k * S.aspect * mid).scale(k), 650);
}

// shift+wheel: stretch vertically around the cursor
canvas.addEventListener(
  "wheel",
  (e) => {
    if (!e.shiftKey) return;
    e.preventDefault();
    const my = e.clientY - canvas.getBoundingClientRect().top;
    const wy = (my - S.transform.y) / (S.transform.k * S.aspect);
    S.aspect = Math.max(0.05, Math.min(40, S.aspect * Math.exp(-(e.deltaY || e.deltaX) * 0.002)));
    rebuildQuadtree();
    S.userMoved = true;
    setView(new d3.ZoomTransform(S.transform.k, S.transform.x, my - S.transform.k * S.aspect * wy));
  },
  { passive: false },
);

canvas.addEventListener("pointerdown", (e) => (S.touchInput = e.pointerType === "touch"));
/** What's under a click, or near a tap (the nearest of a ring of points around it, if nothing's right there). */
function hitAt(x: number, y: number): Target | null {
  const t = hitTest(x, y);
  if (t || !S.touchInput) return t;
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
      if (st !== S.studioHover) {
        S.studioHover = st;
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
  S.studioHover = null;
  previewCard(null);
  requestDraw();
});
/** Whether a tap lands on (or within a finger's reach of, as hitAt looks) this film or person: on a phone, tapping
 *  what's highlighted lets go even where other lines run close beside it. */
function tapNear(x: number, y: number, want: Target) {
  const at = (dx: number, dy: number) => {
    const u = hitTest(x + dx, y + dy);
    return !!u && sameTarget(u, want);
  };
  if (at(0, 0)) return true;
  for (const r of [8, 16]) for (let a = 0; a < 8; a++) if (at(r * Math.cos((a * Math.PI) / 4), r * Math.sin((a * Math.PI) / 4))) return true;
  return false;
}
/** On a phone, the film or person last tapped (see the click handler). */
let tapped: Target | null = null;
canvas.addEventListener("click", (e) => {
  const r = canvas.getBoundingClientRect();
  let t = hitAt(e.clientX - r.left, e.clientY - r.top);
  if (t?.type === "line" && isWire(t.line)) t = null; // (the wire's nobody's: like empty space)
  // (a phone: tapping a film or person highlights just them and shows their card, with a link to their graph;
  // tapping them again, or the background, lets go and goes back to the graph's own card)
  if (MOBILE) {
    const again = !!tapped && S.held.length > 0 && tapNear(e.clientX - r.left, e.clientY - r.top, tapped);
    if (t && !again) {
      tapped = t;
      select(t.type === "line" ? [t] : peopleOn(t.n).map((line): Target => ({ type: "line", line })), false, t);
      showDetails(toIso(t), true);
    } else {
      tapped = null;
      select([]);
    }
    return;
  }
  if (t && S.touchInput && S.lastPicked && sameTarget(S.lastPicked, t) && allPinned(t)) {
    isolateCenter(t); // (a second tap: see hitAt)
    return;
  }
  if (t) {
    // clicking a person holds their highlight, and a film everyone on it, adding them to whatever's held;
    // clicking it again lets go. (A clicked distributor zone is let go: holding someone is the usual isolation,
    // not filtered by distributor.)
    S.studioPinned = null;
    select(togglePin(t), true, t);
  } else if (!t && S.held.length) select([]); // empty space lets go of everything
  else if (!t) {
    // clicking a company zone holds its highlight (clicking it again, or empty space, lets go)
    const st = studioAt(e.clientX - r.left, e.clientY - r.top);
    S.studioPinned = st && st !== S.studioPinned ? st : null;
    requestDraw();
  }
});
// double-clicking a film or person re-solves the graph around it (the panel always shows the current one)
canvas.addEventListener("dblclick", (e) => {
  const r = canvas.getBoundingClientRect();
  const t = hitTest(e.clientX - r.left, e.clientY - r.top);
  if (t && !(t.type === "line" && isWire(t.line))) isolateCenter(t);
});

