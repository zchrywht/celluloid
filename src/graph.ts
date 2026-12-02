import type { SimulationNodeDatum } from "d3";
import type { Movie } from "./types";

export const ROLES = ["director", "writer", "actor", "cinematographer", "composer"] as const;
export type Kind = (typeof ROLES)[number];
/** Jellyfin/TMDB person type for each role. */
export const ROLE_TYPE: Record<Kind, string> = {
  director: "Director",
  writer: "Writer",
  actor: "Actor",
  cinematographer: "Cinematographer",
  composer: "Composer",
};
export const ROLE_LABEL: Record<Kind, string> = {
  director: "Director",
  writer: "Writer",
  actor: "Actor",
  cinematographer: "Cinematographer",
  composer: "Composer",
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
    const line: Line = { key, id: c.id, name: c.name, kind: c.kind, films };
    lines.push(line);
    byPerson.set(key, line);
    for (const n of films) n.lines.push(line);
    const w = (n: FilmNode) =>
      c.kind === "actor" && p.billingWeight ? billingWeight(c.billing.get(n.m.id) ?? 0, p.billing) : 1;
    for (let i = 1; i < films.length; i++)
      links.push({
        a: films[i - 1],
        b: films[i],
        line,
        gapYears: (films[i].t - films[i - 1].t) / 3.156e10,
        weight: (w(films[i - 1]) + w(films[i])) / 2,
      });
  }

  return { nodes: [...byFilm.values()], lines, links, byFilm, byPerson, qualifying };
}

export interface YearSlot {
  year: number;
  x0: number; // world x where the year starts
  w: number; // world width of the year
}

/**
 * Horizontal layout. Each year's width blends between equal widths (blend=0) and a width proportional to
 * the number of films released that year (blend=1). Within a year, films are spaced evenly in release order,
 * so every film gets its own x.
 */
export function layoutX(nodes: FilmNode[], blend: number, slot: number): { years: YearSlot[]; width: number } {
  const byYear = new Map<number, FilmNode[]>();
  for (const n of nodes) {
    const list = byYear.get(n.year);
    list ? list.push(n) : byYear.set(n.year, [n]);
  }
  const first = Math.floor(Math.min(...byYear.keys()) / 10) * 10;
  const last = Math.max(...byYear.keys());
  const span = last - first + 1;
  const mean = nodes.length / span;

  const years: YearSlot[] = [];
  let x = 0;
  for (let y = first; y <= last; y++) {
    const films = byYear.get(y) ?? [];
    const w = ((1 - blend) * mean + blend * Math.max(films.length, 0.6)) * slot;
    years.push({ year: y, x0: x, w });
    films.sort((a, b) => a.t - b.t || a.m.title.localeCompare(b.m.title));
    films.forEach((n, i) => (n.fx = n.x = x + ((i + 0.5) / films.length) * w));
    x += w;
  }
  return { years, width: x };
}
