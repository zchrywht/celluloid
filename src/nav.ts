// Where you are: the graph showing and the recent ones (the trail, kept in the URL), and search.
import { type Graph, type IsoCenter, ROLE_LABEL } from "./graph";
import { companyFamily } from "./companies";
import { $, esc, S, type Target } from "./base";
import { startSimulation } from "./layout";
import { cancelHover } from "./draw";
import { fitAll, resetFitMargins, swatch } from "./view";
import { select, showDetails } from "./panel";
import { goPerson, updateRoleCounts } from "./controls";
import { companyFilms, companyNames, companyOwner, filmNode, franchiseList, isFranchise, library, personLine, studioLabel } from "./library";
import { isoGraph, isoKey } from "./model";
// ---------- isolation ----------
// Re-simulate a subgraph around one film or person (see isolateGraph in graph.ts). The full graph keeps its own
// positions while you're isolated. Isolations nest as a breadcrumb trail, and the trail lives in the URL so
// browser Back/Forward step through it.
/** What shows when there's no graph to show (nothing in the library at all). */
export const emptyGraph = (): Graph => ({ nodes: [], lines: [], links: [], byFilm: new Map(), byPerson: new Map() });
/** How many recent views are kept (shown at the top, and remembered in the link). */
export const RECENT = 20;

export const isoCenter = () => S.trail[S.trail.length - 1] ?? null;
export const toIso = (t: Target): IsoCenter => (t.type === "film" ? { type: "film", id: t.n.m.id } : { type: "line", key: t.line.key });
export const isoExists = (c: IsoCenter) =>
  c.type === "film" ? !!isoGraph(c) : c.type === "company" ? companyFilms(c.name).length > 0 || !!isoGraph(c) : !!personLine(c.key);
const isoName = (c: IsoCenter) =>
  c.type === "film" ? filmNode(c.id)!.m.title : c.type === "company" ? studioLabel(c.name) : personLine(c.key)!.name;

/** Display the graph for the end of the trail and simulate it. */
export function showLevel(push: boolean) {
  S.studioPinned = null; // a clicked company zone is let go when the view changes
  const c = isoCenter();
  S.graph = (c && isoGraph(c)) || emptyGraph();
  resetFitMargins(); // a new view's labels get measured afresh
  cancelHover();
  select([], false);
  S.userMoved = false; // follow the new layout while it settles
  startSimulation(new Map(), 1);
  fitAll();
  renderTrail();
  writeHash(push);
  updateRoleCounts();
  showDetails(isoCenter());
}

export function isolateCenter(t: Target) {
  isolateIso(toIso(t));
}
export function isolateIso(c: IsoCenter) {
  const cur = isoCenter();
  if (!cur || isoKey(cur) !== isoKey(c)) {
    // each film or person appears once in the recent views: going back to one moves it to the end
    S.trail = [...S.trail.filter((x) => isoKey(x) !== isoKey(c)), c].slice(-RECENT);
    showLevel(true); // (which shows its page)
  } else showDetails(c);
}


/**
 * A dropdown menu: its button (and any `also`) opens and closes it, filled afresh by `fill` each time; choosing an
 * option (an element with data-pick) closes it and calls `pick` with the value; a click anywhere outside the
 * menu's box closes it (another menu's button included). `align`: the options' text lines up with the button's
 * own text (Random and History). Returns `refresh`, to refill it while it's open.
 */
export function dropdown(o: { btn: HTMLElement; menu: HTMLElement; fill: () => string; pick: (v: string) => void; also?: HTMLElement[]; align?: boolean }) {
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
  $("trail").hidden = S.trail.length < 2;
  historyMenu?.refresh();
}
/** The Back menu: recent films, people and studios, newest (the current view) first, each with what it is;
 *  choosing one goes to it just as if chosen afresh (it moves to the top; nothing is dropped). "Back:" itself goes
 *  to the one before the current view. */
let historyMenu: { refresh: () => unknown } | undefined;
export function bindHistory() {
  const kind = (c: IsoCenter) =>
    c.type === "film"
      ? "Film"
      : c.type === "company"
        ? isFranchise(c.name) ? "Franchise" : "Studio"
        : ROLE_LABEL[personLine(c.key)!.kind].replace(/\b[a-z]/g, (x) => x.toUpperCase());
  const goTo = (i: number) => {
    const c = S.trail[i];
    if (!c) return;
    if (c.type === "company") return goCompany(c.name);
    if (c.type === "line") return isolateIso(c);
    if (filmNode(c.id)) isolateCenter({ type: "film", n: filmNode(c.id)! });
  };
  $("historyLabel").addEventListener("click", () => goTo(S.trail.length - 2));
  historyMenu = dropdown({
    btn: $("historyBtn"),
    menu: $("historyMenu"),
    align: true,
    fill: () =>
      S.trail
        .map((c, i) => `<li><button type="button" data-pick="${i}" ${i === S.trail.length - 1 ? 'aria-current="true"' : ""}>${esc(isoName(c))}<span class="n">${kind(c)}</span></button></li>`)
        .reverse()
        .join(""),
    pick: (v) => goTo(+v),
  });
}

export function go(t: Target) {
  isolateCenter(t);
}

/** Go to a company's view (as if chosen afresh: it moves to the end of the recent list). */
export function goCompany(name: string) {
  if (!isFranchise(name)) name = companyFamily(name);
  // a director's own company goes to the director
  const owner = companyOwner(name);
  if (owner) return goPerson(owner);
  const c: IsoCenter = { type: "company", name };
  const cur = isoCenter();
  if (cur && isoKey(cur) === isoKey(c)) return;
  if (!companyFilms(name).length) return;
  S.trail = [...S.trail.filter((x) => isoKey(x) !== isoKey(c)), c].slice(-RECENT);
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

export function parseHash(hash: string): { trail: IsoCenter[]; sel: IsoCenter | null } {
  const out: { trail: IsoCenter[]; sel: IsoCenter | null } = { trail: [], sel: null };
  for (const part of hash.replace(/^#/, "").split(";")) {
    if (part.startsWith("iso=")) out.trail = part.slice(4).split("|").map(parseKey).filter((c): c is IsoCenter => !!c);
    else if (part.startsWith("sel=")) out.sel = parseKey(part.slice(4));
    else if (/^(film|person)=/.test(part)) out.sel = parseKey(part); // older links
  }
  return out;
}

/** The link: the recent views (a new history entry only when they changed, so Back steps through them). */
function writeHash(push = false) {
  const hash = S.trail.length ? `#iso=${S.trail.map(isoKey).join("|")}` : "";
  if (hash === location.hash) return;
  const url = location.pathname + location.search + hash;
  push ? history.pushState(null, "", url) : history.replaceState(null, "", url);
}

addEventListener("popstate", () => {
  const next = parseHash(location.hash).trail.filter(isoExists).slice(-RECENT);
  if (next.map(isoKey).join("|") === S.trail.map(isoKey).join("|")) return;
  S.trail = next;
  showLevel(false);
});

// ---------- search ----------
export const q = $<HTMLInputElement>("q");
const results = $("results");
let matches: (Target | { type: "company"; name: string; count: number; directors: number; listed: boolean; owner?: string; franchise?: boolean })[] = [];
export let active = 0;

function renderResults() {
  const s = q.value.trim().toLowerCase();
  if (!s) {
    results.hidden = true;
    return;
  }
  // (everyone, including people whose roles are hidden: choosing one switches their role on)
  const lines = library.lines
    .filter((l) => l.name.toLowerCase().includes(s))
    .sort((a, b) => +b.name.toLowerCase().startsWith(s) - +a.name.toLowerCase().startsWith(s) || b.films.length - a.films.length)
    .slice(0, 8);
  const films = library.nodes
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
            ? `<li data-i="${i}" class="${i === active ? "active" : ""}"><i class="dot co"></i>${esc(m.name)} <small>${m.owner ? `→ ${esc(library.byPerson.get(m.owner)?.name ?? "director")}` : `${m.franchise ? "Franchise" : "Studio"} · ${m.count} films`}</small></li>`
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
  if (e.key === "Escape" && S.held.length) select([]);
  if (e.key === "/") {
    e.preventDefault();
    q.focus();
  }
  if (e.key === "f") fitAll(500);
});

