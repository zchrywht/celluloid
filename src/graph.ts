import type { SimulationNodeDatum } from "d3";
import type { Movie } from "./types";

export const ROLES = ["director", "writer", "actor", "cinematographer", "editor", "composer", "costume"] as const;
export type Kind = (typeof ROLES)[number];
/** Jellyfin/TMDB person type for each role. */
export const ROLE_TYPE: Record<Kind, string> = {
  director: "Director",
  writer: "Writer",
  actor: "Actor",
  cinematographer: "Cinematographer",
  editor: "Editor",
  composer: "Composer",
  costume: "Costume Designer",
};
export const ROLE_LABEL: Record<Kind, string> = {
  director: "Director",
  writer: "Writer",
  actor: "Actor",
  cinematographer: "Cinematographer",
  editor: "Editor",
  composer: "Composer",
  costume: "Costume designer",
};

export interface FilmNode extends SimulationNodeDatum {
  m: Movie;
  t: number; // release date, epoch ms
  year: number;
  y: number;
  lines: Line[]; // people whose lines pass through this film
}

export interface Line {
  key: string; // `${kind}:${personId}`
  id: string;
  name: string;
  kind: Kind;
  films: FilmNode[]; // in release order
  weights: Map<string, number>; // tension weight per film id (actors: by billing; others: 1)
}

export interface Link {
  a: FilmNode;
  b: FilmNode;
  line: Line;
  gapYears: number;
  /** 0–1 multiplier on tension; for actors it reflects billing in the two films (1 = top-billed in both) */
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
  min: number; // credits needed in the library
  tension: number; // 0–100
}

export interface GraphParams {
  roles: Record<Kind, RoleParams>;
  billing: number; // an acting credit counts only within the first N billed (0 = everyone)
  billingWeight: boolean; // weight actor tension by billing position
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
 * Everyone with at least `min` credits in a role gets a line, and every film they're credited on is shown.
 * Credits are counted across the whole library, so including a film never changes who qualifies.
 */
export function buildGraph(movies: Movie[], p: GraphParams): Graph {
  const dated = movies.filter((m) => m.year);
  type Credits = { kind: Kind; id: string; name: string; films: Movie[]; billing: Map<string, number> };
  const credits = new Map<string, Credits>();

  for (const m of dated)
    for (const kind of ROLES) {
      const seen = new Set<string>();
      let people = m.people.filter((x) => x.type === ROLE_TYPE[kind] && !seen.has(x.id) && seen.add(x.id));
      if (kind === "actor" && p.billing > 0) people = people.slice(0, p.billing);
      people.forEach((person, pos) => {
        const key = `${kind}:${person.id}`;
        let c = credits.get(key);
        if (!c) credits.set(key, (c = { kind, id: person.id, name: person.name, films: [], billing: new Map() }));
        c.films.push(m);
        if (kind === "actor") c.billing.set(m.id, pos);
      });
    }

  const qualifying = Object.fromEntries(ROLES.map((k) => [k, 0])) as Record<Kind, number>;
  const included: [string, Credits][] = [];
  for (const [key, c] of credits) {
    if (c.films.length < p.roles[c.kind].min) continue;
    qualifying[c.kind]++;
    if (p.roles[c.kind].on) included.push([key, c]);
  }

  const byFilm = new Map<string, FilmNode>();
  for (const [, c] of included)
    for (const m of c.films)
      if (!byFilm.has(m.id)) {
        const t = releaseTime(m);
        byFilm.set(m.id, { m, t, year: new Date(t).getUTCFullYear(), y: 0, lines: [] });
      }

  const lines: Line[] = [];
  const links: Link[] = [];
  const byPerson = new Map<string, Line>();
  for (const [key, c] of included) {
    const films = c.films.map((m) => byFilm.get(m.id)!).sort((a, b) => a.t - b.t);
    const weights = new Map(
      films.map((n) => [n.m.id, c.kind === "actor" && p.billingWeight ? billingWeight(c.billing.get(n.m.id) ?? 0, p.billing) : 1]),
    );
    const line: Line = { key, id: c.id, name: c.name, kind: c.kind, films, weights };
    lines.push(line);
    byPerson.set(key, line);
    for (const n of films) n.lines.push(line);
    links.push(...linksFor(line));
  }

  return { nodes: [...byFilm.values()], lines, links, byFilm, byPerson, qualifying };
}

export interface YearSlot {
  year: number;
  x0: number; // world x where the year starts
  w: number; // world width of the year
}

export interface XParams {
  minGap: number; // smallest step between consecutive films
  dist: number; // films at similar heights stay at least this far apart
  perYear: number; // extra width per year of elapsed time (0 = purely release order)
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
      const dy = Math.abs(n.y - order[j].y);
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

export type IsoCenter = { type: "film"; id: string } | { type: "line"; key: string };

/**
 * A self-contained subgraph around a center, with fresh node objects so it can be simulated on its own
 * without disturbing the full graph's positions.
 * - film: everyone credited on it, with their whole careers (so you see where they crossed paths before)
 * - person: their whole career, plus everyone credited on any of their films; each collaborator's line keeps
 *   only the films around their collaborations (the two before and two after each shared film), so you see
 *   where people came from and went next without their entire careers
 */
export function isolateGraph(full: Graph, center: IsoCenter): Graph | null {
  const seeds =
    center.type === "film" ? [full.byFilm.get(center.id)].filter((n): n is FilmNode => !!n) : (full.byPerson.get(center.key)?.films ?? []);
  if (!seeds.length) return null;
  const people = new Set<Line>();
  for (const f of seeds) for (const l of f.lines) people.add(l);

  const centerLine = center.type === "line" ? full.byPerson.get(center.key)! : null;
  const seedSet = new Set(seeds);
  const WINDOW = 2;
  const filmsFor = (l: Line) => {
    if (!centerLine || l === centerLine) return l.films;
    const keep = new Set<number>();
    l.films.forEach((f, i) => {
      if (seedSet.has(f)) for (let k = Math.max(0, i - WINDOW); k <= Math.min(l.films.length - 1, i + WINDOW); k++) keep.add(k);
    });
    return l.films.filter((_, i) => keep.has(i));
  };

  const nodeMap = new Map<FilmNode, FilmNode>();
  const copy = (n: FilmNode) => {
    let c = nodeMap.get(n);
    if (!c) nodeMap.set(n, (c = { m: n.m, t: n.t, year: n.year, y: n.y, lines: [] }));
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
