import * as d3 from "d3";
import {
  buildGraph,
  layoutX,
  ROLE_LABEL,
  ROLE_TYPE,
  ROLES,
  type FilmNode,
  type Graph,
  type Kind,
  type Line,
  type Link,
  type RoleParams,
  type YearSlot,
} from "./graph";
import type { Library } from "./types";

// ---------- helpers ----------
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]);
const fmtDate = (t: number) =>
  new Date(t).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
const span = (l: Line) => {
  const a = l.films[0].year;
  const b = l.films[l.films.length - 1].year;
  return a === b ? `${a}` : `${a}–${b}`;
};

const SLOT = 8; // world units per film when years are sized by film count
const AXIS_H = 28;
const STORE_KEY = "celluloid.network.v2";

/** Line styling per role. Hues alone can't separate five roles for every viewer, so each also gets a dash pattern. */
const STYLE: Record<Kind, { width: number; dash: number[]; alpha: number; order: number }> = {
  actor: { width: 0.9, dash: [], alpha: 0.28, order: 0 },
  composer: { width: 1.1, dash: [6, 2, 1.5, 2], alpha: 0.45, order: 1 },
  cinematographer: { width: 1.1, dash: [1.5, 2.5], alpha: 0.55, order: 2 },
  writer: { width: 1.1, dash: [5, 3], alpha: 0.5, order: 3 },
  director: { width: 1.5, dash: [], alpha: 0.65, order: 4 },
};
const DRAW_ORDER = [...ROLES].sort((a, b) => STYLE[a].order - STYLE[b].order);

const defaultRoles = (): Record<Kind, RoleParams> => ({
  director: { on: true, min: 3, tension: 50 },
  writer: { on: true, min: 3, tension: 30 },
  actor: { on: true, min: 3, tension: 15 },
  cinematographer: { on: true, min: 3, tension: 30 },
  composer: { on: true, min: 3, tension: 25 },
});
const settings = {
  roles: defaultRoles(),
  billing: 5,
  billingWeight: true,
  blend: 80, // 0 = even years, 100 = year width ∝ films that year
  spacing: 4,
  dim: false,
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
let hover: Target | null = null;
let selected: Target | null = null;
let quadtree: d3.Quadtree<FilmNode>;

// ---------- canvas & view ----------
const canvas = $<HTMLCanvasElement>("canvas");
const ctx = canvas.getContext("2d")!;
let W = 0;
let H = 0;
let dpr = 1;

const sx = (n: FilmNode) => transform.x + transform.k * n.x!;
const sy = (n: FilmNode) => transform.y + transform.k * aspect * n.y;
const sxw = (wx: number) => transform.x + transform.k * wx;

function resize() {
  const r = canvas.getBoundingClientRect();
  dpr = window.devicePixelRatio || 1;
  W = r.width;
  H = r.height;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  draw(); // resizing clears the canvas, so repaint immediately rather than on the next frame
}

const colors: Record<string, string> = {};
function readColors() {
  const cs = getComputedStyle(document.documentElement);
  for (const k of ["bg", "text", "muted", "grid", "grid-faint", "axis", "unseen", ...ROLES])
    colors[k] = cs.getPropertyValue(`--c-${k}`).trim();
  requestDraw();
}

// ---------- physics ----------
/** Pulls the two films of each link toward the same y. x is pinned, so only y moves. */
function tensionForce() {
  let links: Link[] = [];
  const force = (alpha: number) => {
    for (const l of links) {
      const base = settings.roles[l.line.kind].tension / 100;
      if (!base) continue;
      const k = Math.min(0.5, (base * l.weight * alpha) / (1 + l.gapYears / 10)); // long gaps pull less
      const dy = (l.b.y - l.a.y) * k * 0.5;
      l.a.vy! += dy;
      l.b.vy! -= dy;
    }
  };
  force.links = (ls: Link[]) => ((links = ls), force);
  return force;
}
const tension = tensionForce();

function applyLayoutX() {
  const lx = layoutX(graph.nodes, settings.blend / 100, SLOT);
  years = lx.years;
  worldW = lx.width;
}

function startSimulation(prevY: Map<string, number>) {
  applyLayoutX();
  // Seed y: keep previous positions; otherwise give each person a random height so their films start together.
  const seed = new Map<FilmNode, number>();
  for (const kind of [...ROLES].reverse())
    for (const l of graph.lines) {
      if (l.kind !== kind) continue;
      const y = (Math.random() - 0.5) * 600;
      for (const n of l.films) seed.set(n, y);
    }
  for (const n of graph.nodes) {
    n.y = prevY.get(n.m.id) ?? (seed.get(n) ?? 0) + (Math.random() - 0.5) * 6;
    n.vy = 0;
  }

  sim?.stop();
  tension.links(graph.links);
  sim = d3
    .forceSimulation(graph.nodes)
    .alpha(prevY.size ? 0.5 : 1)
    .alphaDecay(0.01)
    .velocityDecay(0.35)
    .force("tension", tension as unknown as d3.Force<FilmNode, undefined>)
    .force("collide", d3.forceCollide<FilmNode>(settings.spacing).strength(0.7).iterations(2))
    .force("repel", d3.forceManyBody<FilmNode>().strength(-3).distanceMax(40))
    .force("gravity", d3.forceY<FilmNode>(0).strength(0.006))
    .on("tick", onTick)
    .on("end", () => {
      if (!userMoved) fitAll(400);
      updateStatus();
    });
  onTick();
}

function rebuildQuadtree() {
  quadtree = d3
    .quadtree<FilmNode>()
    .x((n) => n.x!)
    .y((n) => n.y * aspect)
    .addAll(graph.nodes);
}

let ticks = 0;
function onTick() {
  rebuildQuadtree();
  if (++ticks % 10 === 0) updateStatus();
  if (!userMoved && ticks % 20 === 0) fitAll(); // follow the layout as it settles until the user takes over
  requestDraw();
}

function reheat(a = 0.35) {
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

function tracePath(films: FilmNode[]) {
  let px = sx(films[0]);
  let py = sy(films[0]);
  ctx.moveTo(px, py);
  for (let i = 1; i < films.length; i++) {
    const x = sx(films[i]);
    const y = sy(films[i]);
    const mx = (px + x) / 2;
    ctx.bezierCurveTo(mx, py, mx, y, x, y);
    px = x;
    py = y;
  }
}

function focusOf(t: Target | null): Set<Line> {
  if (!t) return new Set();
  return new Set(t.type === "line" ? [t.line] : t.n.lines);
}

function lineStyle(kind: Kind, widthScale = 1) {
  const s = STYLE[kind];
  ctx.strokeStyle = colors[kind];
  ctx.lineWidth = s.width * widthScale;
  ctx.setLineDash(s.dash.map((d) => d * Math.max(1, widthScale * 0.8)));
}

function draw() {
  if (!graph) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, W, H);

  drawGrid();

  const focus = focusOf(hover ?? selected);
  const selFocus = focusOf(selected);
  const anyFocus = focus.size > 0;
  const r = Math.max(1.4, Math.min(4.5, 1.6 * Math.sqrt(transform.k)));
  const visibleX = (x: number) => x > -40 && x < W + 40;
  const lineInView = (l: Line) => sx(l.films[l.films.length - 1]) > -40 && sx(l.films[0]) < W + 40;

  // background lines, batched per role
  for (const kind of DRAW_ORDER) {
    lineStyle(kind);
    ctx.globalAlpha = anyFocus ? 0.07 : STYLE[kind].alpha;
    ctx.beginPath();
    for (const l of graph.lines)
      if (l.kind === kind && l.films.length > 1 && !focus.has(l) && lineInView(l)) tracePath(l.films);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;

  // nodes: watched = filled, unwatched = hollow
  const inView = (n: FilmNode) => {
    const x = sx(n);
    const y = sy(n);
    return visibleX(x) && y > AXIS_H - 10 && y < H + 10;
  };
  const dimmed = (n: FilmNode) =>
    (anyFocus && !n.lines.some((l) => focus.has(l))) || (settings.dim && !n.m.user.played);
  for (const faded of [true, false]) {
    ctx.globalAlpha = faded ? 0.16 : 1;
    const seen = new Path2D();
    const unseen = new Path2D();
    for (const n of graph.nodes) {
      if (dimmed(n) !== faded || !inView(n)) continue;
      const p = n.m.user.played ? seen : unseen;
      const x = sx(n);
      const y = sy(n);
      p.moveTo(x + r, y);
      p.arc(x, y, r, 0, Math.PI * 2);
    }
    ctx.fillStyle = colors.text;
    ctx.fill(seen);
    ctx.fillStyle = colors.bg;
    ctx.fill(unseen);
    ctx.strokeStyle = colors.unseen;
    ctx.lineWidth = 1;
    ctx.stroke(unseen);
  }
  ctx.globalAlpha = 1;

  // focused lines on top
  if (anyFocus) {
    const ordered = [...focus].sort((a, b) => STYLE[a.kind].order - STYLE[b.kind].order);
    for (const l of ordered) {
      lineStyle(l.kind, selFocus.has(l) || focus.size === 1 ? 2.2 : 1.7);
      ctx.beginPath();
      tracePath(l.films);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.lineWidth = 1.5;
    for (const l of ordered)
      for (const n of l.films) {
        ctx.strokeStyle = colors[l.kind];
        ctx.fillStyle = n.m.user.played ? colors[l.kind] : colors.bg;
        ctx.beginPath();
        ctx.arc(sx(n), sy(n), r + 1, 0, Math.PI * 2);
        ctx.fill();
        if (!n.m.user.played) ctx.stroke();
      }
    ctx.font = "600 11px Inter, system-ui, sans-serif";
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    for (const l of ordered) haloText(l.name, sx(l.films[0]) - r - 6, sy(l.films[0]), colors.text);
  }

  // ambient labels when zoomed in
  ctx.font = "500 10.5px Inter, system-ui, sans-serif";
  ctx.textBaseline = "middle";
  if (transform.k >= 1.6 && !anyFocus) {
    ctx.textAlign = "right";
    for (const l of graph.lines)
      if (l.kind === "director" && inView(l.films[0])) haloText(l.name, sx(l.films[0]) - r - 5, sy(l.films[0]), colors.text);
  }
  if (transform.k >= 4) {
    ctx.textAlign = "left";
    for (const n of graph.nodes)
      if (inView(n) && (!anyFocus || n.lines.some((l) => focus.has(l))))
        haloText(n.m.title, sx(n) + r + 4, sy(n) + 0.5, colors.muted);
  }

  // ring around hovered / selected film
  for (const t of [selected, hover]) {
    if (t?.type !== "film") continue;
    ctx.strokeStyle = colors.text;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(sx(t.n), sy(t.n), r + 4, 0, Math.PI * 2);
    ctx.stroke();
  }

  drawAxis();
}

function drawGrid() {
  ctx.lineWidth = 1;
  for (const strong of [false, true]) {
    ctx.strokeStyle = strong ? colors.grid : colors["grid-faint"];
    ctx.beginPath();
    for (const y of years) {
      const x = Math.round(sxw(y.x0)) + 0.5;
      if (x < 0 || x > W) continue;
      const decade = y.year % 10 === 0;
      if (decade !== strong) continue;
      if (!decade && y.w * transform.k < 6) continue;
      ctx.moveTo(x, AXIS_H);
      ctx.lineTo(x, H);
    }
    ctx.stroke();
  }
}

function drawAxis() {
  ctx.fillStyle = colors.axis;
  ctx.fillRect(0, 0, W, AXIS_H);
  ctx.fillStyle = colors.grid;
  ctx.fillRect(0, AXIS_H - 1, W, 1);
  ctx.font = "500 11px Inter, system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  // Label years greedily by importance (decades, then fives, then the rest) wherever there's room.
  const placed: number[] = [];
  const GAP = 44;
  for (const rank of [10, 5, 1])
    for (const y of years) {
      if (y.year % rank !== 0) continue;
      const x = sxw(y.x0 + y.w / 2);
      if (x < -20 || x > W + 20 || placed.some((p) => Math.abs(p - x) < GAP)) continue;
      placed.push(x);
      ctx.fillStyle = y.year % 10 === 0 ? colors.text : colors.muted;
      ctx.fillText(y.year % 10 === 0 ? String(y.year) : `’${String(y.year).slice(2)}`, x, AXIS_H / 2);
    }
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
  if (my < AXIS_H) return null;
  const k = transform.k;
  const n = quadtree.find((mx - transform.x) / k, (my - transform.y) / k, 7 / k);
  if (n) return { type: "film", n };

  // lines: sample each link's curve near the cursor; stronger roles win close calls
  let best: Line | null = null;
  let bestD = 5;
  for (const l of graph.links) {
    const ax = sx(l.a), bx = sx(l.b);
    if (mx < ax - 5 || mx > bx + 5) continue;
    const ay = sy(l.a), by = sy(l.b);
    if (my < Math.min(ay, by) - 5 || my > Math.max(ay, by) + 5) continue;
    const mxm = (ax + bx) / 2;
    const bias = (4 - STYLE[l.line.kind].order) * 0.3;
    let px = ax, py = ay;
    for (let i = 1; i <= 12; i++) {
      const t = i / 12, u = 1 - t;
      const x = u * u * u * ax + 3 * u * t * (u + t) * mxm + t * t * t * bx;
      const y = u * u * u * ay + 3 * u * u * t * ay + 3 * u * t * t * by + t * t * t * by;
      const d = segDist(mx, my, px, py, x, y) + bias;
      if (d < bestD) (bestD = d), (best = l.line);
      px = x;
      py = y;
    }
  }
  return best ? { type: "line", line: best } : null;
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax, dy = by - ay;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

// ---------- tooltip ----------
const tip = $("tip");
const swatch = (k: Kind) => `<svg class="swatch" width="18" height="6"><line x1="1" y1="3" x2="17" y2="3" class="sw-${k}" /></svg>`;

function showTip(t: Target | null, cx: number, cy: number) {
  if (!t) return tip.classList.remove("show");
  if (t.type === "film") {
    const m = t.n.m;
    const rows = ROLES.map((kind) => {
      const names = t.n.lines.filter((l) => l.kind === kind).map((l) => l.name);
      return names.length ? `<div class="tip-role">${swatch(kind)}${esc(names.join(", "))}</div>` : "";
    }).join("");
    tip.innerHTML = `<strong>${esc(m.title)}</strong>
      <div>${fmtDate(t.n.t)}${m.runtimeMin ? ` · ${m.runtimeMin} min` : ""}${m.user.played ? ` · <b>Watched</b>` : ""}</div>${rows}`;
  } else {
    const l = t.line;
    const seen = l.films.filter((n) => n.m.user.played).length;
    tip.innerHTML = `<strong>${esc(l.name)}</strong>
      <div class="tip-role">${swatch(l.kind)}${ROLE_LABEL[l.kind]} · ${l.films.length} films · ${span(l)} · ${seen} watched</div>`;
  }
  tip.classList.add("show");
  const pad = 14;
  const r = tip.getBoundingClientRect();
  const left = cx + pad + r.width > innerWidth ? cx - pad - r.width : cx + pad;
  const top = cy + pad + r.height > innerHeight ? cy - pad - r.height : cy + pad;
  tip.style.transform = `translate(${left}px, ${top}px)`;
}

// ---------- panel ----------
const panel = $("panel");
const panelBody = $("panelBody");

function select(t: Target | null) {
  selected = t;
  if (!t) {
    panel.classList.remove("open");
    panel.setAttribute("aria-hidden", "true");
  } else {
    panelBody.innerHTML = t.type === "film" ? filmHtml(t.n) : lineHtml(t.line);
    panel.classList.add("open");
    panel.setAttribute("aria-hidden", "false");
    panel.scrollTop = 0;
  }
  requestDraw();
}

function personLink(kind: Kind, id: string, name: string) {
  const l = graph.byPerson.get(`${kind}:${id}`);
  return l ? `<a href="#" data-line="${l.key}" class="person">${esc(name)}</a>` : esc(name);
}

function filmHtml(n: FilmNode) {
  const m = n.m;
  const credits = (kind: Kind, limit: number) => {
    const seen = new Set<string>();
    return m.people
      .filter((p) => p.type === ROLE_TYPE[kind] && !seen.has(p.id) && seen.add(p.id))
      .slice(0, limit)
      .map((p) => personLink(kind, p.id, p.name))
      .join(", ");
  };
  const row = (kind: Kind | null, k: string, v: string) => (v ? `<dt>${kind ? swatch(kind) : ""}${k}</dt><dd>${v}</dd>` : "");
  return `
    <h2>${esc(m.title)}</h2>
    ${m.originalTitle ? `<p class="orig">${esc(m.originalTitle)}</p>` : ""}
    <p class="meta">${[fmtDate(n.t), m.runtimeMin && `${m.runtimeMin} min`, m.rating].filter(Boolean).join(" · ")}</p>
    <p class="status">${m.user.played ? `<span class="pill on">Watched${m.user.playCount > 1 ? ` ×${m.user.playCount}` : ""}</span>` : `<span class="pill">Unwatched</span>`}${m.user.favorite ? ` <span class="pill fav">★ Favorite</span>` : ""}</p>
    ${m.tagline ? `<p class="tagline">${esc(m.tagline)}</p>` : ""}
    ${m.overview ? `<p class="overview">${esc(m.overview)}</p>` : ""}
    <dl>
      ${row("director", "Director", credits("director", 4))}
      ${row("writer", "Writers", credits("writer", 6))}
      ${row("cinematographer", "Camera", credits("cinematographer", 3))}
      ${row("composer", "Music", credits("composer", 3))}
      ${row("actor", "Cast", credits("actor", 12))}
      ${row(null, "Genres", m.genres.map(esc).join(", "))}
      ${row(null, "Country", m.countries.map(esc).join(", "))}
      ${row(null, "Critics", m.critic != null ? `${m.critic}%` : "")}
      ${row(null, "Audience", m.community != null ? `${m.community.toFixed(1)} / 10` : "")}
    </dl>
    <p class="hint">Underlined names have a line on the chart.</p>
    <p class="links"><a href="${lib.server}/web/#/details?id=${m.id}" target="_blank" rel="noopener">Open in Jellyfin ↗</a>${m.imdb ? `<a href="https://www.imdb.com/title/${m.imdb}/" target="_blank" rel="noopener">IMDb ↗</a>` : ""}</p>`;
}

function lineHtml(l: Line) {
  const seen = l.films.filter((n) => n.m.user.played).length;
  // other roles the same person has on the chart
  const also = ROLES.filter((k) => k !== l.kind && graph.byPerson.has(`${k}:${l.id}`))
    .map((k) => `<a href="#" data-line="${k}:${l.id}" class="person">${ROLE_LABEL[k].toLowerCase()}</a>`)
    .join(", ");
  return `
    <p class="kind">${swatch(l.kind)}${ROLE_LABEL[l.kind]}</p>
    <h2>${esc(l.name)}</h2>
    <p class="meta">${l.films.length} films · ${span(l)} · ${seen} watched</p>
    ${also ? `<p class="also">Also on the chart as ${also}</p>` : ""}
    <ol class="filmography">
      ${l.films
        .map(
          (n) => `<li><a href="#" data-film="${n.m.id}" class="${n.m.user.played ? "played" : ""}">
            <span class="y">${n.year}</span><span class="t">${esc(n.m.title)}</span>
            ${n.m.user.played ? `<span class="seen" title="Watched">✓</span>` : ""}</a></li>`,
        )
        .join("")}
    </ol>`;
}

panelBody.addEventListener("click", (e) => {
  const a = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[data-line], a[data-film]");
  if (!a) return;
  e.preventDefault();
  if (a.dataset.line) {
    const l = graph.byPerson.get(a.dataset.line)!;
    select({ type: "line", line: l });
    zoomToFilms(l.films);
  } else {
    const n = graph.byFilm.get(a.dataset.film!)!;
    select({ type: "film", n });
    zoomToFilms([n]);
  }
});
$("close").addEventListener("click", () => select(null));

// ---------- zoom & pointer ----------
const zoom = d3
  .zoom<HTMLCanvasElement, unknown>()
  .scaleExtent([0.02, 60])
  // shift+wheel is reserved for vertical stretch
  .filter((e) => (!e.ctrlKey || e.type === "wheel") && !e.button && !(e.type === "wheel" && e.shiftKey))
  .on("zoom", (e) => {
    transform = e.transform;
    if (e.sourceEvent) userMoved = true;
    tip.classList.remove("show");
    requestDraw();
  });

function setView(t: d3.ZoomTransform, duration = 0) {
  const sel = d3.select(canvas);
  (duration ? sel.transition().duration(duration) : sel).call(zoom.transform as any, t);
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
function fitAll(duration = 0) {
  if (!graph?.nodes.length) return;
  const k = (W - 40) / worldW;
  const { mid, h } = yExtent(graph.nodes, true);
  aspect = ((H - AXIS_H) * 0.9) / (h * k);
  rebuildQuadtree();
  setView(d3.zoomIdentity.translate(20, AXIS_H + (H - AXIS_H) / 2 - k * aspect * mid).scale(k), duration);
}

function zoomToFilms(films: FilmNode[]) {
  const [x0, x1] = d3.extent(films, (n) => n.x!) as [number, number];
  const { mid, h } = yExtent(films);
  const vw = W - (panel.classList.contains("open") ? panel.offsetWidth : 0);
  const k = Math.max(transform.k, Math.min(12, (vw * 0.7) / Math.max(1, x1 - x0), ((H - AXIS_H) * 0.6) / (h * aspect)));
  userMoved = true;
  setView(d3.zoomIdentity.translate(vw / 2 - (k * (x0 + x1)) / 2, AXIS_H + (H - AXIS_H) / 2 - k * aspect * mid).scale(k), 650);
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

let pending: PointerEvent | null = null;
canvas.addEventListener("pointermove", (e) => {
  if (e.buttons) return; // dragging
  if (!pending)
    requestAnimationFrame(() => {
      const ev = pending!;
      pending = null;
      const r = canvas.getBoundingClientRect();
      const t = hitTest(ev.clientX - r.left, ev.clientY - r.top);
      const same =
        t && hover && t.type === hover.type && (t.type === "film" ? t.n === (hover as typeof t).n : t.line === (hover as typeof t).line);
      const changed = !same && (t || hover);
      hover = t;
      canvas.style.cursor = t ? "pointer" : "grab";
      showTip(t, ev.clientX, ev.clientY);
      if (changed) requestDraw();
    });
  pending = e;
});
canvas.addEventListener("pointerleave", () => {
  hover = null;
  tip.classList.remove("show");
  requestDraw();
});
canvas.addEventListener("click", (e) => {
  const r = canvas.getBoundingClientRect();
  select(hitTest(e.clientX - r.left, e.clientY - r.top));
});

// ---------- search ----------
const q = $<HTMLInputElement>("q");
const results = $("results");
let matches: Target[] = [];
let active = 0;

function renderResults() {
  const s = q.value.trim().toLowerCase();
  if (!s) {
    results.hidden = true;
    return;
  }
  const lines = graph.lines
    .filter((l) => l.name.toLowerCase().includes(s))
    .sort((a, b) => +b.name.toLowerCase().startsWith(s) - +a.name.toLowerCase().startsWith(s) || b.films.length - a.films.length)
    .slice(0, 8);
  const films = graph.nodes
    .filter((n) => n.m.title.toLowerCase().includes(s) || n.m.originalTitle?.toLowerCase().includes(s))
    .slice(0, 6);
  matches = [...lines.map((line) => ({ type: "line", line }) as Target), ...films.map((n) => ({ type: "film", n }) as Target)];
  active = 0;
  results.innerHTML = matches.length
    ? matches
        .map((m, i) =>
          m.type === "line"
            ? `<li data-i="${i}" class="${i === active ? "active" : ""}">${swatch(m.line.kind)}${esc(m.line.name)} <small>${ROLE_LABEL[m.line.kind]} · ${m.line.films.length}</small></li>`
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
  q.blur();
  select(m);
  zoomToFilms(m.type === "film" ? [m.n] : m.line.films);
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
  if (e.key === "Escape") select(null);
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
function restore() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
    const roles = defaultRoles();
    for (const k of ROLES) Object.assign(roles[k], s.roles?.[k]);
    Object.assign(settings, s, { roles });
  } catch {}
}

function rebuild() {
  const prevY = new Map(graph?.nodes.map((n) => [n.m.id, n.y]));
  const selKey = selected && (selected.type === "film" ? selected.n.m.id : selected.line.key);
  graph = buildGraph(lib.movies, { roles: settings.roles, billing: settings.billing, billingWeight: settings.billingWeight });
  hover = null;
  const again = selKey && (graph.byFilm.get(selKey) ?? graph.byPerson.get(selKey));
  select(again ? ("m" in again ? { type: "film", n: again } : { type: "line", line: again }) : null);
  startSimulation(prevY);
  updateRoleCounts();
}

function updateStatus() {
  if (!graph) return;
  const settling =
    sim && sim.alpha() > sim.alphaMin() ? ` · <span class="settling">settling ${Math.round((1 - sim.alpha()) * 100)}%</span>` : "";
  $("stats").innerHTML = `${graph.nodes.length.toLocaleString()} films · ${graph.lines.length.toLocaleString()} people${settling}`;
}

const hasData = new Map<Kind, boolean>();
function updateRoleCounts() {
  for (const k of ROLES) {
    if (!hasData.has(k)) hasData.set(k, lib.movies.some((m) => m.people.some((p) => p.type === ROLE_TYPE[k])));
    const el = document.querySelector(`[data-count="${k}"]`)!;
    el.textContent = hasData.get(k) ? String(graph.qualifying[k]) : "no data";
    el.classList.toggle("nodata", !hasData.get(k));
  }
}

function buildRoleRows() {
  const tbody = $("roleRows");
  tbody.innerHTML = ROLES.map(
    (k) => `<tr class="${settings.roles[k].on ? "" : "off"}" data-role="${k}">
      <td><label class="role"><input type="checkbox" data-f="on" ${settings.roles[k].on ? "checked" : ""}>${swatch(k)}${ROLE_LABEL[k]}</label>${
        k === "actor"
          ? `<select data-f="billing" title="Only count acting credits within the top N billed">${[3, 5, 8, 12, 0]
              .map((b) => `<option value="${b}" ${b === settings.billing ? "selected" : ""}>${b ? `top ${b}` : "any billing"}</option>`)
              .join("")}</select>`
          : ""
      }</td>
      <td class="num" data-count="${k}"></td>
      <td><input type="number" data-f="min" min="1" max="30" value="${settings.roles[k].min}" title="Minimum credits in the library"></td>
      <td><input type="range" data-f="tension" min="0" max="100" value="${settings.roles[k].tension}" title="How strongly this role's films pull together"></td>
    </tr>`,
  ).join("");

  let t: number | undefined;
  const later = (fn: () => void) => {
    clearTimeout(t);
    t = window.setTimeout(fn, 250);
  };
  tbody.addEventListener("input", (e) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const tr = el.closest<HTMLElement>("tr")!;
    const k = tr.dataset.role as Kind;
    switch (el.dataset.f) {
      case "on":
        settings.roles[k].on = (el as HTMLInputElement).checked;
        tr.classList.toggle("off", !settings.roles[k].on);
        later(rebuild);
        break;
      case "min":
        if (+el.value >= 1) {
          settings.roles[k].min = +el.value;
          later(rebuild);
        }
        break;
      case "billing":
        settings.billing = +el.value;
        later(rebuild);
        break;
      case "tension":
        settings.roles[k].tension = +el.value;
        reheat();
        break;
    }
    save();
  });
}

function bindControls() {
  buildRoleRows();

  const blend = $<HTMLInputElement>("blend");
  blend.value = String(settings.blend);
  blend.addEventListener("input", () => {
    settings.blend = +blend.value;
    const rel = (W / 2 - transform.x) / transform.k / worldW; // keep the same relative spot centered
    applyLayoutX();
    rebuildQuadtree();
    setView(new d3.ZoomTransform(transform.k, W / 2 - rel * worldW * transform.k, transform.y));
    reheat(0.2);
    save();
  });

  const spacing = $<HTMLInputElement>("spacing");
  spacing.value = String(settings.spacing);
  spacing.addEventListener("input", () => {
    settings.spacing = +spacing.value;
    sim?.force("collide", d3.forceCollide<FilmNode>(settings.spacing).strength(0.7).iterations(2));
    reheat();
    save();
  });

  const bw = $<HTMLInputElement>("billingWeight");
  bw.checked = settings.billingWeight;
  bw.addEventListener("change", () => {
    settings.billingWeight = bw.checked;
    save();
    rebuild();
  });

  const dim = $<HTMLInputElement>("dim");
  dim.checked = settings.dim;
  dim.addEventListener("change", () => {
    settings.dim = dim.checked;
    save();
    requestDraw();
  });

  $("shake").addEventListener("click", () => {
    for (const n of graph.nodes) n.y += (Math.random() - 0.5) * 300;
    userMoved = false;
    reheat(0.8);
  });
  $("fit").addEventListener("click", () => fitAll(500));
  $("reset").addEventListener("click", () => {
    try {
      localStorage.removeItem(STORE_KEY);
    } catch {}
    location.reload();
  });
  $("toggleCard").addEventListener("click", () => $("card").classList.toggle("collapsed"));
}

// ---------- boot ----------
async function init() {
  restore();
  readColors();
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", readColors);
  try {
    const res = await fetch("/movies.json");
    if (!res.ok) throw new Error(`${res.status}`);
    lib = await res.json();
  } catch {
    $("stats").textContent = "Couldn’t load data/movies.json — run npm run sync first.";
    return;
  }
  bindControls();
  resize();
  rebuild();
  d3.select(canvas).call(zoom).on("dblclick.zoom", null);
  fitAll();
  new ResizeObserver(resize).observe(canvas);
}
init();
