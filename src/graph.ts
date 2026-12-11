import type { SimulationNodeDatum } from "d3";
import type { Movie, Person } from "./types";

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
  casting: "Casting director",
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
/** The roles the phone version has (src/device.ts; scripts/index.mjs builds its index with only these). */
export const LITE_ROLES: Kind[] = ["director", "actor", "writer", "producer", "cinematographer", "composer"];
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

/** Actors who count on every film they're in, however low they're billed (a cameo, a small part): those billed in
 *  the top STAR_BILLING on at least STAR_FILMS films in the library. (Applied when the index is built: see
 *  scripts/index.mjs.) */
export const STAR_BILLING = 5;
export const STAR_FILMS = 3;

/** The library index (scripts/index.mjs, which describes it): every film on the chart and everyone in the
 *  database, with the credits that count already worked out. */
export interface Index {
  name?: string;
  words?: { watched?: string; missing?: string };
  billing: number;
  known: number;
  people: [string, string][];
  types: string[];
  companies: string[];
  films: IndexFilm[];
  franchises: { name: string; films: string[] }[];
}
export interface IndexFilm {
  id: string;
  title: string;
  originalTitle?: string;
  year: number;
  premiere?: string;
  runtimeMin?: number;
  rating?: string;
  community?: number;
  critic?: number;
  imdb?: string;
  tmdb?: string;
  poster?: string;
  external?: 1;
  played?: 1;
  favorite?: 1;
  co?: number[];
  studio?: string;
  dist?: string;
  p: number[];
  low?: number[];
  dir?: number[];
}

const zero = () => Object.fromEntries(ROLES.map((k) => [k, 0])) as Record<Kind, number>;
const KIND_OF_TYPE = new Map(ROLES.map((k) => [ROLE_TYPE[k], k]));

/**
 * The library as one graph, straight from the index: a node per film, a line per person through every film they
 * count on (in release order: the index lists films that way), and their low-billed films aside (`extra`). Every
 * graph shown is cut from it (see subgraph). No links: only graphs that are shown are simulated.
 */
export function libraryGraph(ix: Index): Graph {
  const kindOf = ix.types.map((t) => KIND_OF_TYPE.get(t));
  const lines: Line[] = [];
  const byIndex: (Line | undefined)[] = new Array(ix.known);
  const style: Record<Kind, number>[] = [];
  const lineFor = (j: number) => {
    let l = byIndex[j];
    if (!l) {
      const [id, name] = ix.people[j];
      l = byIndex[j] = { key: id, id, name, kind: "director", credits: zero(), all: zero(), total: 0, films: [], roles: new Map(), weights: new Map() };
      style[j] = zero();
      lines.push(l);
    }
    return l;
  };
  const nodes: FilmNode[] = [];
  for (const f of ix.films) {
    const people: Person[] = [];
    const m: Movie = {
      id: f.id, title: f.title, originalTitle: f.originalTitle ?? null, year: f.year, premiere: f.premiere ?? null,
      runtimeMin: f.runtimeMin ?? null, rating: f.rating ?? null, community: f.community ?? null, critic: f.critic ?? null,
      genres: [], tags: [], countries: [], studios: (f.co ?? []).map((i) => ix.companies[i]), people, overview: null, tagline: null,
      imdb: f.imdb ?? null, tmdb: f.tmdb ?? null, external: !!f.external, hasPoster: !!f.poster,
      user: { played: !!f.played, playCount: f.played ? 1 : 0, lastPlayed: null, favorite: !!f.favorite, progress: null },
    };
    const t = releaseTime(m);
    const n: FilmNode = { m, t, year: new Date(t).getUTCFullYear(), y: 0, lines: [] };
    nodes.push(n);
    // each person's roles on it, and their billing if they act in it
    const on = new Map<number, { roles: Kind[]; billing: number }>();
    for (let i = 0; i < f.p.length; i += 3) {
      const j = f.p[i], k = kindOf[f.p[i + 1]];
      people.push({ id: ix.people[j][0], name: ix.people[j][1], type: ix.types[f.p[i + 1]] });
      if (!k) continue;
      const o = on.get(j) ?? on.set(j, { roles: [], billing: 0 }).get(j)!;
      o.roles.push(k);
      if (k === "actor") o.billing = f.p[i + 2];
    }
    for (const [j, o] of on) {
      const l = lineFor(j);
      l.films.push(n);
      l.roles.set(m.id, o.roles);
      l.weights.set(m.id, Math.max(...o.roles.map((r) => (r === "actor" ? billingWeight(Math.min(o.billing, ix.billing - 1), ix.billing) : ROLE_WEIGHT[r]))));
      for (const k of o.roles) {
        if (!m.external) l.credits[k]++; // films in the corpus (shown in panels; random picks use these)
        l.all![k]++;
      }
      // (main role, for styling: a film they directed counts only as directing, whatever else they did on it)
      if (o.roles.includes("director")) style[j].director++;
      else for (const k of o.roles) style[j][k]++;
      n.lines.push(l);
    }
    // the database's people billed past the cutoff: their films aside, met on their own graph
    for (let i = 0; i < (f.low?.length ?? 0); i += 2) {
      const j = f.low![i];
      people.push({ id: ix.people[j][0], name: ix.people[j][1], type: "Actor" });
      const l = lineFor(j);
      if (l.roles.has(m.id)) continue;
      (l.extra ??= []).push(n);
      l.roles.set(m.id, ["actor"]);
      l.weights.set(m.id, 0.1);
    }
    for (const j of f.dir ?? []) people.push({ id: ix.people[j][0], name: ix.people[j][1], type: "Director" });
  }
  ix.people.forEach((_, j) => {
    const l = byIndex[j];
    if (!l) return;
    l.kind = ROLE_PRIORITY.reduce((best, k) => (style[j][k] > style[j][best] ? k : best), ROLE_PRIORITY[0]);
    l.total = l.films.filter((n) => !n.m.external).length;
  });
  return { nodes, lines, links: [], byFilm: new Map(nodes.map((n) => [n.m.id, n])), byPerson: new Map(lines.map((l) => [l.key, l])) };
}

/** Roles a person held on a film, as text ("Director, Writer"). */
export const rolesOn = (l: Line, n: FilmNode) => (l.roles.get(n.m.id) ?? [l.kind]).map((k) => ROLE_LABEL[k]).join(", ");

export interface YearSlot {
  year: number;
  x0: number; // world x where the year starts
  w: number; // world width of the year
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

/**
 * A wire through these films (in release order) that's nobody's: no roles, no credits. Joins a graph's films that
 * nobody in it is on into one piece of their own (see isoGraph in main.ts). Its films get its hole, as a person's.
 */
export function chainLine(films: FilmNode[], key: string): { line: Line; links: Link[] } {
  const line: Line = {
    key, id: key, name: "", kind: ROLES[0], credits: zero(), all: zero(), total: 0,
    films: [...films].sort((a, b) => a.t - b.t),
    roles: new Map(films.map((n) => [n.m.id, []])),
    weights: new Map(),
  };
  for (const n of line.films) n.lines.push(line);
  return { line, links: linksFor(line) };
}

export type IsoCenter = { type: "film"; id: string } | { type: "line"; key: string } | { type: "company"; name: string };

/**
 * A self-contained graph of the given people (each optionally cut down to some of their films), with fresh
 * node objects so it can be simulated on its own without disturbing any other graph's positions. `extra`: films
 * it has whether or not anyone's on them.
 */
export function subgraph(full: Graph, people: Iterable<Line>, filmsFor: (l: Line) => FilmNode[] = (l) => l.films, extra: FilmNode[] = []): Graph {
  // (by film id: people from another graph of the same films, see `extra`, share its copies)
  const nodeMap = new Map<string, FilmNode>();
  const copy = (n: FilmNode) => {
    let c = nodeMap.get(n.m.id);
    if (!c) nodeMap.set(n.m.id, (c = { m: n.m, t: n.t, year: n.year, y: 0, lines: [] }));
    return c;
  };
  const lines: Line[] = [];
  for (const l of people) {
    const nl: Line = { ...l, films: filmsFor(l).map(copy) };
    lines.push(nl);
    for (const n of nl.films) n.lines.push(nl);
  }
  for (const n of extra) copy(n);
  const nodes = [...nodeMap.values()];
  return {
    nodes,
    lines,
    links: lines.flatMap(linksFor),
    byFilm: new Map(nodes.map((n) => [n.m.id, n])),
    byPerson: new Map(lines.map((l) => [l.key, l])),
  };
}
