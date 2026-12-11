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
  /** people with a line whatever roles are switched off, in every role they have (whose graph is being viewed: a
   *  role switched off hides the others in it, not them) */
  keep?: Set<string>;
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
 *  the top STAR_BILLING on at least STAR_FILMS films in the library. */
export const STAR_BILLING = 5;
export const STAR_FILMS = 3;

const ZERO = Object.fromEntries(ROLES.map((k) => [k, 0])) as Record<Kind, number>;
const KIND_OF_TYPE = new Map(ROLES.map((k) => [ROLE_TYPE[k], k]));
type Credit = Movie["people"][number];
/** A film's credits per role, each person once, in billing order: worked out once per film, as the graph is built
 *  again on every settings change (and on a phone, sorting through every credit eleven times was most of it). */
const byRoleCache = new WeakMap<Movie, Partial<Record<Kind, Credit[]>>>();
function creditsByRole(m: Movie): Partial<Record<Kind, Credit[]>> {
  let r = byRoleCache.get(m);
  if (r) return r;
  r = {};
  const seen = new Set<string>();
  for (const x of m.people) {
    const k = KIND_OF_TYPE.get(x.type);
    if (!k || seen.has(`${k}|${x.id}`)) continue;
    seen.add(`${k}|${x.id}`);
    (r[k] ??= []).push(x);
  }
  byRoleCache.set(m, r);
  return r;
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
  const zero = () => ({ ...ZERO });

  // the stars (see STAR_BILLING): their acting credits count past the billing cutoff
  const top = new Map<string, number>();
  for (const m of dated) if (!m.external) for (const x of creditsByRole(m).actor?.slice(0, STAR_BILLING) ?? []) top.set(x.id, (top.get(x.id) ?? 0) + 1);
  const star = (id: string) => (top.get(id) ?? 0) >= STAR_FILMS;
  /** A film's acting credits that count (within the cutoff, or a star's), with their billing; and the rest. */
  const billed = (credited: Credit[]) => {
    if (p.billing <= 0) return { counted: credited.map((x, pos) => ({ x, pos })), rest: [] as { x: Credit; pos: number }[] };
    const counted: { x: Credit; pos: number }[] = [], rest: { x: Credit; pos: number }[] = [];
    credited.forEach((x, pos) => (pos < p.billing || star(x.id) ? counted : rest).push({ x, pos }));
    return { counted, rest };
  };

  // library credits per person per role, for every role (so a switched-off role can still show its head count)
  const allCredits = new Map<string, Record<Kind, number>>();
  for (const m of dated) {
    const byRole = creditsByRole(m);
    for (const kind of ROLES) {
      let credited = byRole[kind];
      if (!credited) continue;
      if (kind === "actor") credited = billed(credited).counted.map((c) => c.x);
      for (const x of credited) {
        let r = allCredits.get(x.id);
        if (!r) allCredits.set(x.id, (r = zero()));
        r[kind]++;
      }
    }
  }

  // who can have a line at all (the same counts as `all` below, for the roles switched on): only they are tallied
  const onRoles = ROLES.filter((k) => p.roles[k].on);
  const candidate = new Set<string>([...(p.pinned ?? []), ...(p.keep ?? [])]);
  for (const [id, r] of allCredits) if (onRoles.some((k) => r[k] >= p.roles[k].min)) candidate.add(id);
  // (a role that's off is tallied for the kept only)
  const keep = p.keep?.size ? p.keep : null;
  const tallied = keep ? ROLES : onRoles;

  for (const m of dated)
    for (const kind of tallied) {
      const all = creditsByRole(m)[kind];
      if (!all) continue;
      const counts = p.roles[kind].on ? (id: string) => candidate.has(id) : (id: string) => keep!.has(id);
      let credited = all.map((x, pos) => ({ x, pos }));
      if (kind === "actor") {
        const b = billed(all);
        for (const { x: person, pos } of b.rest) {
          if (!counts(person.id)) continue;
          let d = deep.get(person.id);
          if (!d) deep.set(person.id, (d = new Map()));
          if (!d.has(m.id)) d.set(m.id, { m, pos });
        }
        credited = b.counted;
      }
      credited.forEach(({ x: person, pos }) => {
        if (!counts(person.id)) return;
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
    if (meets.length || p.keep?.has(c.id) || (p.pinned?.has(c.id) && c.films.size >= 3)) included.push(c);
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
    // (every film on the chart, in the corpus or not)
    const styleCount = Object.fromEntries(ROLES.map((k) => [k, 0])) as Record<Kind, number>;
    for (const f of c.films.values()) {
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
            r === "actor" && p.billingWeight ? billingWeight(Math.min(f.billing ?? 0, p.billing > 0 ? p.billing - 1 : Infinity), p.billing) : ROLE_WEIGHT[r],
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
  const zero = Object.fromEntries(ROLES.map((k) => [k, 0])) as Record<Kind, number>;
  const line: Line = {
    key, id: key, name: "", kind: ROLES[0], credits: zero, all: zero, total: 0,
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
  // (by film id: people from another graph of the same films, see `bridges` in isolateGraph, share its copies)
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
  opts: { minShared?: number; maxPeople?: number; companyFilms?: (name: string) => FilmNode[]; extraFilms?: FilmNode[]; bridges?: Line[] } = {},
): (Graph & { minShared?: number }) | null {
  if (center.type === "company") {
    // a company: the people who made its films repeatedly (auto: from 2 shared films up, at most maxPeople), with
    // their whole careers, so its films sit among everything else they made
    // (extraFilms: its films that nobody in it is on, kept anyway)
    const extra = opts.extraFilms ?? [];
    const films = opts.companyFilms?.(center.name) ?? [];
    if (!films.length && !extra.length) return null;
    const shared = new Map<Line, number>();
    for (const f of films) for (const l of f.lines) shared.set(l, (shared.get(l) ?? 0) + 1);
    let min = opts.minShared ?? 2;
    if (!opts.minShared) {
      const max = opts.maxPeople ?? 20;
      while ([...shared.values()].filter((k) => k >= min).length > max && min < 30) min++;
    }
    // (bridges: people added only to join its separate pieces, see isoGraph in main.ts)
    const people = [...[...shared].filter(([, k]) => k >= min).map(([l]) => l), ...(opts.bridges ?? [])];
    if (!people.length && !extra.length) return null;
    return Object.assign(subgraph(full, people, undefined, extra), { minShared: min });
  }
  if (center.type === "film") {
    // (a film nobody's on, with the roles switched on: in extraFilms, if it's to be shown anyway)
    const n = full.byFilm.get(center.id);
    return n ? subgraph(full, n.lines) : opts.extraFilms?.length ? subgraph(full, [], undefined, opts.extraFilms) : null;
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
