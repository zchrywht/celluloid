import type { SimulationNodeDatum } from "d3";
import type { Movie } from "./types";

/** Roles in four families (each drawn in shades of one hue): authorship, cast, picture, craft. */
export const ROLES = ["director", "writer", "producer", "actor", "cinematographer", "editor", "vfx", "composer", "production", "costume", "casting"] as const;
export type Kind = (typeof ROLES)[number];
/** Jellyfin/TMDB person type for each role. */
export const ROLE_TYPE: Record<Kind, string> = {
  director: "Director",
  writer: "Writer",
  actor: "Actor",
  cinematographer: "Cinematographer",
  editor: "Editor",
  composer: "Composer",
  production: "Production Designer",
  costume: "Costume Designer",
  producer: "Producer",
  casting: "Casting Director",
  vfx: "Visual Effects Supervisor",
};
export const ROLE_LABEL: Record<Kind, string> = {
  director: "Director",
  writer: "Writer",
  actor: "Actor",
  cinematographer: "Cinematographer",
  editor: "Editor",
  composer: "Composer",
  production: "Production designer",
  costume: "Costume designer",
  producer: "Producer",
  casting: "Casting",
  vfx: "VFX supervisor",
};

/** Fixed tension per role (how strongly a person's consecutive films pull together). Actors scale by billing. */
export const ROLE_WEIGHT: Record<Kind, number> = {
  director: 1,
  writer: 0.8,
  cinematographer: 0.6,
  editor: 0.6,
  composer: 0.5,
  production: 0.4,
  costume: 0.4,
  producer: 0.3,
  casting: 0.3,
  vfx: 0.3,
  actor: 1,
};
/** Which role a person's line is styled as when they have several: the most credits, ties in this order. */
const ROLE_PRIORITY: Kind[] = ["director", "writer", "cinematographer", "editor", "composer", "production", "costume", "vfx", "casting", "producer", "actor"];

export interface FilmNode extends SimulationNodeDatum {
  m: Movie;
  t: number; // release date, epoch ms
  year: number;
  y: number;
  lines: Line[]; // people whose lines pass through this film
}

/** One person's career: every film they're credited on in any enabled role. */
export interface Line {
  key: string; // person id
  id: string;
  name: string;
  kind: Kind; // main role (most credits), used for styling
  credits: Record<Kind, number>; // credits per role across the library
  all?: Record<Kind, number>; // credits per role across every film on the chart (what qualifies them for a line)
  total: number; // films in the library (how prolific they are here; drives line weight)
  films: FilmNode[]; // in release order (may include films not in the library)
  roles: Map<string, Kind[]>; // film id -> their role(s) on it
  weights: Map<string, number>; // film id -> tension weight
  /** acting credits billed below the cutoff (not part of the line, except when this person is isolated) */
  extra?: FilmNode[];
}

export interface Link {
  a: FilmNode;
  b: FilmNode;
  line: Line;
  gapYears: number;
  /** 0–1 multiplier on tension from the person's roles on the two films (actors: billing) */
  weight: number;
}

export interface Graph {
  nodes: FilmNode[];
  lines: Line[];
  links: Link[];
  byFilm: Map<string, FilmNode>;
  byPerson: Map<string, Line>;
  /** people per role who meet that role's minimum (whether or not the role is switched on) */
  qualifying: Record<Kind, number>;
}

export interface RoleParams {
  on: boolean;
  min: number; // credits in this role that qualify a person
}

export interface GraphParams {
  roles: Record<Kind, RoleParams>;
  billing: number; // an acting credit counts only within the first N billed (0 = everyone)
  billingWeight: boolean; // weight actor tension by billing position
  /** people included whatever their credits in the corpus (e.g. directors the corpus hasn't covered yet), as long
   *  as they have at least 3 films in the graph counting films not in the corpus */
  pinned?: Set<string>;
}

/**
 * Tension weight for an actor billed at `pos` (0 = top). Falls linearly from 1 for top billing to 1/cutoff for
 * the last billed position that still counts. With no cutoff, it eases off over the first ~20 billed.
 */
export function billingWeight(pos: number, cutoff: number): number {
  return cutoff > 0 ? (cutoff - pos) / cutoff : Math.max(0.05, 1 - pos / 20);
}

/** Release date: premiere date, falling back to mid-year of the production year. */
export function releaseTime(m: Movie): number {
  if (m.premiere) {
    const t = Date.parse(m.premiere);
    if (!Number.isNaN(t) && (!m.year || Math.abs(new Date(t).getUTCFullYear() - m.year) <= 1)) return t;
  }
  return Date.UTC(m.year ?? 1900, 6, 1);
}

/**
 * One line per person. A person qualifies if they meet the minimum in any enabled role; their line then runs
 * through every film they're credited on in any enabled role. Credits are counted across the whole library.
 */
export function buildGraph(movies: Movie[], p: GraphParams): Graph {
  const dated = movies.filter((m) => m.year);
  type Person = { id: string; name: string; credits: Record<Kind, number>; all: Record<Kind, number>; films: Map<string, { m: Movie; roles: Kind[]; billing?: number }> };
  const people = new Map<string, Person>();
  // acting credits below the billing cutoff, per person: kept aside for when that person is isolated
  const deep = new Map<string, Map<string, { m: Movie; pos: number }>>();
  const zero = () => Object.fromEntries(ROLES.map((k) => [k, 0])) as Record<Kind, number>;

  // library credits per person per role, for every role (so a switched-off role can still show its head count)
  const allCredits = new Map<string, Record<Kind, number>>();
  for (const m of dated) {
    for (const kind of ROLES) {
      const seen = new Set<string>();
      let credited = m.people.filter((x) => x.type === ROLE_TYPE[kind] && !seen.has(x.id) && seen.add(x.id));
      if (kind === "actor" && p.billing > 0) credited = credited.slice(0, p.billing);
      for (const x of credited) {
        let r = allCredits.get(x.id);
        if (!r) allCredits.set(x.id, (r = Object.fromEntries(ROLES.map((k) => [k, 0])) as Record<Kind, number>));
        r[kind]++;
      }
    }
  }

  for (const m of dated)
    for (const kind of ROLES) {
      if (!p.roles[kind].on) continue;
      const seen = new Set<string>();
      let credited = m.people.filter((x) => x.type === ROLE_TYPE[kind] && !seen.has(x.id) && seen.add(x.id));
      if (kind === "actor" && p.billing > 0) {
        credited.slice(p.billing).forEach((person, i) => {
          let d = deep.get(person.id);
          if (!d) deep.set(person.id, (d = new Map()));
          if (!d.has(m.id)) d.set(m.id, { m, pos: p.billing + i });
        });
        credited = credited.slice(0, p.billing);
      }
      credited.forEach((person, pos) => {
        let c = people.get(person.id);
        if (!c) people.set(person.id, (c = { id: person.id, name: person.name, credits: zero(), all: zero(), films: new Map() }));
        if (!m.external) c.credits[kind]++; // films in the corpus (shown in panels; random picks use these)
        c.all[kind]++; // every film on the chart (qualifying for a line)
        const f = c.films.get(m.id) ?? { m, roles: [] };
        f.roles.push(kind);
        if (kind === "actor") f.billing = pos;
        c.films.set(m.id, f);
      });
    }

  const qualifying = zero();
  for (const r of allCredits.values()) for (const k of ROLES) if (r[k] >= p.roles[k].min) qualifying[k]++;
  const included: Person[] = [];
  for (const c of people.values()) {
    // anyone with enough credits in a role across every film on the chart, covered or not
    const meets = ROLES.filter((k) => p.roles[k].on && c.all[k] >= p.roles[k].min);
    if (meets.length || (p.pinned?.has(c.id) && c.films.size >= 3)) included.push(c);
  }

  const byFilm = new Map<string, FilmNode>();
  for (const c of included)
    for (const { m } of c.films.values())
      if (!byFilm.has(m.id)) {
        const t = releaseTime(m);
        byFilm.set(m.id, { m, t, year: new Date(t).getUTCFullYear(), y: 0, lines: [] });
      }

  const lines: Line[] = [];
  const byPerson = new Map<string, Line>();
  for (const c of included) {
    // main role for styling: a film they directed counts only as directing, whatever else they did on it
    const styleCount = Object.fromEntries(ROLES.map((k) => [k, 0])) as Record<Kind, number>;
    // (counting films in the corpus; for people with none there, like an uncovered director's regulars, all films)
    const anyInCorpus = [...c.films.values()].some((f) => !f.m.external);
    for (const f of c.films.values()) {
      if (f.m.external && anyInCorpus) continue;
      if (f.roles.includes("director")) styleCount.director++;
      else for (const r of f.roles) styleCount[r]++;
    }
    const kind = ROLE_PRIORITY.reduce((best, k) => (styleCount[k] > styleCount[best] ? k : best), ROLE_PRIORITY[0]);
    const films = [...c.films.values()].map((f) => byFilm.get(f.m.id)!).sort((a, b) => a.t - b.t);
    const roles = new Map([...c.films].map(([id, f]) => [id, f.roles]));
    const weights = new Map(
      [...c.films].map(([id, f]) => [
        id,
        Math.max(
          ...f.roles.map((r) =>
            r === "actor" && p.billingWeight ? billingWeight(f.billing ?? 0, p.billing) : ROLE_WEIGHT[r],
          ),
        ),
      ]),
    );
    const total = films.filter((n) => !n.m.external).length;
    const line: Line = { key: c.id, id: c.id, name: c.name, kind, credits: c.credits, all: c.all, total, films, roles, weights };
    lines.push(line);
    byPerson.set(line.key, line);
    for (const n of films) n.lines.push(line);
  }

  // each person's low-billed films (shared nodes where the film is already in the graph, so isolating them
  // still meets everyone else on it)
  const loose = new Map<string, FilmNode>();
  for (const line of lines) {
    const d = deep.get(line.key);
    if (!d) continue;
    const extra: FilmNode[] = [];
    for (const [id, { m }] of d) {
      if (line.roles.has(id)) continue;
      let n = byFilm.get(id) ?? loose.get(id);
      if (!n) {
        const t = releaseTime(m);
        loose.set(id, (n = { m, t, year: new Date(t).getUTCFullYear(), y: 0, lines: [] }));
      }
      extra.push(n);
      line.roles.set(id, ["actor"]);
      line.weights.set(id, 0.1);
    }
    if (extra.length) line.extra = extra.sort((a, b) => a.t - b.t);
  }

  return { nodes: [...byFilm.values()], lines, links: lines.flatMap(linksFor), byFilm, byPerson, qualifying };
}

/** Roles a person held on a film, as text ("Director, Writer"). */
export const rolesOn = (l: Line, n: FilmNode) => (l.roles.get(n.m.id) ?? [l.kind]).map((k) => ROLE_LABEL[k]).join(", ");

export interface YearSlot {
  year: number;
  x0: number; // world x where the year starts
  w: number; // world width of the year
}

export interface XParams {
  minGap: number; // smallest step between consecutive films
  dist: number; // films at similar heights stay at least this far apart
  perYear: number; // extra width per year of elapsed time (0 = purely release order)
  half?: (n: FilmNode) => number; // half the height of a film's bundle (collisions are measured edge to edge)
}

/**
 * Adaptive horizontal layout. Films stay in release order; each is placed just far enough right to keep
 * `dist` away from any recent film at a similar height, so crowded stretches of time widen instead of
 * pushing films up and down. `damping` < 1 eases toward the new positions (used while y is still settling).
 * `order` must be sorted by release date.
 */
export function stretchX(order: FilmNode[], p: XParams, damping = 1): { years: YearSlot[]; width: number } {
  const xs = new Float64Array(order.length);
  const D = p.dist;
  for (let i = 1; i < order.length; i++) {
    const n = order[i];
    let x = xs[i - 1] + Math.max(p.minGap, ((n.t - order[i - 1].t) / 3.156e10) * p.perYear);
    for (let j = i - 1; j >= 0 && xs[j] > x - D; j--) {
      const dy = Math.max(0, Math.abs(n.y - order[j].y) - (p.half?.(n) ?? 0) - (p.half?.(order[j]) ?? 0));
      if (dy < D) x = Math.max(x, xs[j] + Math.sqrt(D * D - dy * dy));
    }
    xs[i] = x;
  }
  order.forEach((n, i) => {
    n.fx = n.fx == null || damping >= 1 ? xs[i] : n.fx + (xs[i] - n.fx) * damping;
    n.x = n.fx;
  });

  // year slots for the axis: boundaries halfway between the last film of one year and the first of the next
  const years: YearSlot[] = [];
  if (!order.length) return { years, width: 0 };
  const first = Math.floor(order[0].year / 10) * 10;
  const last = order[order.length - 1].year;
  const pad = Math.max(p.minGap, p.perYear / 2);
  const boundary = (y: number) => {
    const i = order.findIndex((n) => n.year >= y);
    if (i === -1) return order[order.length - 1].fx! + pad;
    if (i === 0) return order[0].fx! - pad;
    return (order[i - 1].fx! + order[i].fx!) / 2;
  };
  let x0 = boundary(first);
  for (let y = first; y <= last; y++) {
    const x1 = boundary(y + 1);
    years.push({ year: y, x0, w: x1 - x0 });
    x0 = x1;
  }
  return { years, width: x0 };
}

/** Links between consecutive films on a line; each pulls with the mean weight of its two ends. */
function linksFor(line: Line): Link[] {
  const out: Link[] = [];
  const f = line.films;
  for (let i = 1; i < f.length; i++)
    out.push({
      a: f[i - 1],
      b: f[i],
      line,
      gapYears: (f[i].t - f[i - 1].t) / 3.156e10,
      weight: ((line.weights.get(f[i - 1].m.id) ?? 1) + (line.weights.get(f[i].m.id) ?? 1)) / 2,
    });
  return out;
}

export type IsoCenter = { type: "film"; id: string } | { type: "line"; key: string } | { type: "company"; name: string };

/**
 * A self-contained graph of the given people (each optionally cut down to some of their films), with fresh
 * node objects so it can be simulated on its own without disturbing any other graph's positions.
 */
export function subgraph(full: Graph, people: Iterable<Line>, filmsFor: (l: Line) => FilmNode[] = (l) => l.films): Graph {
  const nodeMap = new Map<FilmNode, FilmNode>();
  const copy = (n: FilmNode) => {
    let c = nodeMap.get(n);
    if (!c) nodeMap.set(n, (c = { m: n.m, t: n.t, year: n.year, y: 0, lines: [] }));
    return c;
  };
  const lines: Line[] = [];
  for (const l of people) {
    const nl: Line = { ...l, films: filmsFor(l).map(copy) };
    lines.push(nl);
    for (const n of nl.films) n.lines.push(nl);
  }
  const nodes = [...nodeMap.values()];
  return {
    nodes,
    lines,
    links: lines.flatMap(linksFor),
    byFilm: new Map(nodes.map((n) => [n.m.id, n])),
    byPerson: new Map(lines.map((l) => [l.key, l])),
    qualifying: full.qualifying,
  };
}

/** The landing view: the `count` people with the most films, and their careers. */
export function landingGraph(full: Graph, count: number): Graph {
  const top = [...full.lines].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)).slice(0, count);
  return subgraph(full, top);
}

/**
 * The graph around a center, each person with their whole career:
 * - film: everyone credited on it (where they were coming from, where they went next, where else they met)
 * - person: them, plus everyone who worked with them on at least `minShared` films (auto: raised from 2 until
 *   there are at most `maxPeople` people)
 */
export function isolateGraph(
  full: Graph,
  center: IsoCenter,
  opts: { minShared?: number; maxPeople?: number; companyFilms?: (name: string) => FilmNode[] } = {},
): (Graph & { minShared?: number }) | null {
  if (center.type === "company") {
    // a company: the people who made its films repeatedly (auto: from 2 shared films up, at most maxPeople), with
    // their whole careers, so its films sit among everything else they made
    const films = opts.companyFilms?.(center.name) ?? [];
    if (!films.length) return null;
    const shared = new Map<Line, number>();
    for (const f of films) for (const l of f.lines) shared.set(l, (shared.get(l) ?? 0) + 1);
    let min = opts.minShared ?? 2;
    if (!opts.minShared) {
      const max = opts.maxPeople ?? 20;
      while ([...shared.values()].filter((k) => k >= min).length > max && min < 30) min++;
    }
    const people = [...shared].filter(([, k]) => k >= min).map(([l]) => l);
    if (!people.length) return null;
    return Object.assign(subgraph(full, people), { minShared: min });
  }
  if (center.type === "film") {
    const n = full.byFilm.get(center.id);
    return n ? subgraph(full, n.lines) : null;
  }
  const person = full.byPerson.get(center.key);
  if (!person) return null;
  // an isolated person gets every film they're credited on, however low the billing
  const films = person.extra ? [...person.films, ...person.extra].sort((a, b) => a.t - b.t) : person.films;
  const shared = new Map<Line, number>();
  for (const f of films) for (const l of f.lines) if (l !== person) shared.set(l, (shared.get(l) ?? 0) + 1);
  // threshold: fixed, or (auto) the smallest number of shared films, from 2 up, that keeps the isolation to
  // at most maxPeople people
  let min = opts.minShared ?? 2;
  if (!opts.minShared) {
    const max = opts.maxPeople ?? 20;
    while ([...shared.values()].filter((k) => k >= min).length > max && min < 20) min++;
  }
  const g = subgraph(full, [person, ...[...shared].filter(([, k]) => k >= min).map(([l]) => l)], (l) => (l === person ? films : l.films));
  return Object.assign(g, { minShared: min });
}
