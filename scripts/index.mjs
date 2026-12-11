// The library index: everything the app's graphs are built from, worked out here once instead of in every browser
// on every load. Which films are on the chart (the corpus, directors' other notable films, franchise films, shorts
// left out), the one studio each film sits in, who's in the database at all, and which of their credits count.
//
// Who's in: anyone with 2+ credits (a film can give more than one: directing and writing it) once acting credits
// past the billing cutoff are dropped, the stars' aside (see STAR_BILLING in src/graph.ts); and anyone billed in the
// top ONE_FILM_BILLING on a film, even if it's their only one (they only show on that film's graph).
//
// Written as site/<db>/index.json by scripts/pack.mjs, and for phones as index-lite.json: only the roles the phone
// version has (LITE_ROLES, who's in counted over those alone), and no studio zones or distributors.
// Read by src/library.ts (loadIndex).
//
// Layout (tables by index, so ids and names aren't repeated on every credit):
//   people: [id, name][]          everyone in the database, then directors who aren't (named on their films only)
//   types:  person types ("Director", ...)      companies: production company names, as credited
//   films:  release order; each { id, title, t?, ... } with
//     p:   counted credits, flat [person, type, billing, ...] in credit order (billing: actors' position, else 0)
//     low: the database's people billed past the cutoff, flat [person, billing, ...]
//     dir: directors who aren't in the database
//     co:  production companies; studio, dist: its studio zone and distributor (see assignStudios)
//   franchises: { name, films: tmdb ids }[]
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ROLES, ROLE_TYPE, STAR_BILLING, STAR_FILMS, releaseTime } from "../src/graph.ts";
export { LITE_ROLES } from "../src/graph.ts";
import { companyFamily } from "../src/companies.ts";

/** An acting credit counts only within the first BILLING billed (the stars' aside). */
export const BILLING = 12;
/** Someone on one film only is in the database if billed in its top ONE_FILM_BILLING. */
const ONE_FILM_BILLING = 4;
/** Directors' films not in the corpus show if they have at least this many TMDB votes (or are notable for them). */
const EXTERNAL_VOTES = 500;
/** Shorts (40 minutes or less, the Academy's line) stay out. */
const SHORT_MAX = 40;
/** Forthcoming films count with a release date up to this far ahead. */
const HORIZON_DAYS = 182;

const read = (dir, name) => {
  const f = join(dir, `${name}.json`);
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
};
const blankUser = { played: false, favorite: false };

/** Every film on the chart, as Movie-like records (people as { id, name, type }). */
function chartFilms(dir) {
  const lib = read(dir, "movies");
  const ext = read(dir, "external");
  const frs = read(dir, "franchises");
  const companiesByTmdb = read(dir, "companies") ?? {};
  const runtimes = read(dir, "runtimes") ?? {};
  const ratings = read(dir, "ratings") ?? {};
  const imdbByTmdb = {};
  const posters = {};

  // directors' films not in the corpus (see loadExternals, formerly in src/main.ts)
  const have = new Set(lib.movies.map((m) => m.tmdb).filter(Boolean));
  const horizon = new Date(Date.now() + HORIZON_DAYS * 864e5).toISOString().slice(0, 10);
  // (and films out within as long before today: few have voted on them yet either)
  const recent = new Date(Date.now() - HORIZON_DAYS * 864e5).toISOString().slice(0, 10);
  const notable = new Set();
  const byId = new Map();
  for (const [personId, d] of Object.entries(ext?.directors ?? {})) {
    // a director's films that are major for them whatever their votes: a fifth of their best known film's (50 at least)
    const top = Math.max(0, ...d.films.map((f) => f.votes ?? 0));
    for (const f of d.films)
      if ((f.votes ?? 0) >= Math.max(50, Math.min(EXTERNAL_VOTES, top * 0.2)) || (f.date && f.date > recent && f.date <= horizon)) notable.add(f.tmdb);
    for (const f of d.films) {
      if (have.has(f.tmdb) || !f.date || f.date > horizon) continue;
      let m = byId.get(f.tmdb);
      if (!m)
        byId.set(f.tmdb, (m = {
          id: `tmdb:${f.tmdb}`, title: f.title, originalTitle: f.originalTitle !== f.title ? f.originalTitle : null,
          year: +f.date.slice(0, 4), premiere: f.date, community: f.rating || null, tmdb: f.tmdb, external: true, votes: f.votes, people: [],
        }));
      const full = ext.films?.[f.tmdb];
      if (full) m.people = full.people;
      else if (!m.people.some((p) => p.id === personId)) m.people.push({ id: personId, name: d.name, type: "Director" });
    }
  }
  const externals = [...byId.values()];

  // franchise films (see loadFranchises): always on the chart
  const franchises = frs?.franchises ?? [];
  const always = new Set([...franchises.flatMap((fr) => fr.films), ...Object.keys(frs?.films ?? {})]);
  for (const m of externals) if (always.has(m.tmdb)) m.franchise = true;
  const haveAll = new Set([...lib.movies, ...externals].map((m) => m.tmdb).filter(Boolean));
  for (const x of Object.values(frs?.films ?? {})) {
    if (x.poster) posters[x.tmdb] ??= x.poster;
    if (x.runtime) runtimes[x.tmdb] ??= x.runtime;
    if (x.imdb) imdbByTmdb[x.tmdb] ??= x.imdb;
    if (x.companies?.length) companiesByTmdb[x.tmdb] ??= x.companies;
    if (haveAll.has(x.tmdb) || !x.date) continue;
    externals.push({
      id: `tmdb:${x.tmdb}`, title: x.title, originalTitle: x.originalTitle !== x.title ? x.originalTitle : null,
      year: +x.date.slice(0, 4), premiere: x.date, runtimeMin: x.runtime ?? null, community: x.rating || null,
      imdb: x.imdb ?? null, tmdb: x.tmdb, external: true, votes: x.votes, franchise: true, people: x.people,
    });
  }

  const isShort = (m) => {
    const min = m.runtimeMin ?? (m.tmdb ? runtimes[m.tmdb] : undefined);
    return !!min && min <= SHORT_MAX;
  };
  const shown = externals.filter((m) => m.franchise || (m.votes ?? 0) >= EXTERNAL_VOTES || notable.has(m.tmdb));
  const films = [...lib.movies, ...shown].filter((m) => m.year && !isShort(m));
  for (const m of films) {
    m.studios = m.studios?.length ? m.studios : m.tmdb ? (companiesByTmdb[m.tmdb] ?? []) : [];
    m.imdb ??= m.tmdb ? (imdbByTmdb[m.tmdb] ?? null) : null;
    m.poster = m.tmdb ? posters[m.tmdb] : undefined;
    m.rating ||= m.tmdb ? (ratings[m.tmdb] ?? null) : null;
    m.runtimeMin ||= m.tmdb ? (runtimes[m.tmdb] ?? null) : null;
  }
  return { lib, films, franchises, dist: read(dir, "distributors") };
}

/**
 * One company per film, for its zone: its distributor (from Wikidata, see scripts/distributors.mjs), or failing
 * that, of the production companies it lists, the one with the most films (counted by family, see companies.ts),
 * under a distributor's name where its words match one's.
 */
function assignStudios(movies, dist) {
  const studio = new Map(), distributor = new Map();
  const count = new Map();
  for (const m of movies) for (const s of new Set(m.studios.map(companyFamily))) count.set(s, (count.get(s) ?? 0) + 1);
  const distOf = (m) => (m.imdb && dist?.byImdb[m.imdb]) || (m.tmdb && dist?.byTmdb[m.tmdb]) || null;
  const STOP = new Set(["pictures", "picture", "films", "film", "entertainment", "studios", "studio", "distribution", "corporation", "company", "productions", "the", "international", "motion", "releasing", "inc", "ltd"]);
  const words = (n) => n.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w));
  const distCount = new Map();
  for (const m of movies) {
    const d = distOf(m);
    if (d) distCount.set(d.name, (distCount.get(d.name) ?? 0) + 1);
  }
  const dists = [...distCount].sort((a, b) => b[1] - a[1]).map(([n]) => ({ n, w: words(n) })).filter((d) => d.w.length);
  const alias = new Map();
  const canonical = (s) => {
    let a = alias.get(s);
    if (a === undefined) {
      const w = new Set(words(s));
      a = dists.find((d) => d.w.every((x) => w.has(x)))?.n ?? s;
      alias.set(s, a);
    }
    return a;
  };
  for (const m of movies) {
    const d = distOf(m);
    if (d) distributor.set(m.id, d.name);
    let best = d ? companyFamily(d.name) : undefined;
    if (!best) {
      for (const s of m.studios.map(companyFamily)) if (!best || count.get(s) > count.get(best)) best = s;
      if (best) best = companyFamily(canonical(best));
    }
    if (best) studio.set(m.id, best);
  }
  return { studio, distributor };
}

/** A film's credits per role (of `kinds`), each person once per role, in credit order. */
function creditsByRole(m, kindOf) {
  const r = {}, seen = new Set();
  for (const x of m.people) {
    const k = kindOf.get(x.type);
    if (!k || seen.has(`${k}|${x.id}`)) continue;
    seen.add(`${k}|${x.id}`);
    (r[k] ??= []).push(x);
  }
  return r;
}

/** The index for one corpus (see the top of this file), as an object ready to write. */
export function buildIndex(dir, { kinds = ROLES, zones = true } = {}) {
  const KIND_OF_TYPE = new Map(kinds.map((k) => [ROLE_TYPE[k], k]));
  const { lib, films, franchises, dist } = chartFilms(dir);
  const { studio, distributor } = zones ? assignStudios(films, dist) : { studio: new Map(), distributor: new Map() };
  const roles = new Map(films.map((m) => [m.id, creditsByRole(m, KIND_OF_TYPE)]));

  // the stars: billed in the top STAR_BILLING on STAR_FILMS films in the corpus
  const top = new Map();
  for (const m of films) if (!m.external) for (const x of roles.get(m.id).actor?.slice(0, STAR_BILLING) ?? []) top.set(x.id, (top.get(x.id) ?? 0) + 1);
  const star = (id) => (top.get(id) ?? 0) >= STAR_FILMS;

  // counted credits, and who's in
  const credits = new Map(), headliner = new Set();
  for (const m of films)
    for (const [k, list] of Object.entries(roles.get(m.id)))
      list.forEach((x, pos) => {
        if (k === "actor" && pos >= BILLING && !star(x.id)) return;
        credits.set(x.id, (credits.get(x.id) ?? 0) + 1);
        if (k === "actor" && pos < ONE_FILM_BILLING) headliner.add(x.id);
      });
  const isIn = (id) => (credits.get(id) ?? 0) >= 2 || headliner.has(id);

  const people = [], pi = new Map();
  const person = (x) => {
    if (!pi.has(x.id)) pi.set(x.id, people.push([x.id, x.name]) - 1);
    return pi.get(x.id);
  };
  const types = [], ti = new Map();
  const type = (t) => (ti.has(t) ? ti.get(t) : (ti.set(t, types.push(t) - 1), types.length - 1));
  const companies = [], ci = new Map();
  const company = (c) => (ci.has(c) ? ci.get(c) : (ci.set(c, companies.push(c) - 1), companies.length - 1));

  // (in database order first, so a person's index says whether they're in it: see `known` below)
  for (const m of films) for (const x of m.people) if (isIn(x.id)) person(x);
  const known = people.length;

  const out = films
    .map((m) => ({ m, t: releaseTime(m) }))
    .sort((a, b) => a.t - b.t)
    .map(({ m }) => {
      const byRole = roles.get(m.id);
      const pos = new Map((byRole.actor ?? []).map((x, i) => [x.id, i]));
      const p = [], low = [], dir = [];
      const seen = new Set();
      for (const x of m.people) {
        const k = KIND_OF_TYPE.get(x.type);
        if (!k || seen.has(`${k}|${x.id}`)) continue;
        seen.add(`${k}|${x.id}`);
        if (!isIn(x.id)) {
          if (k === "director") dir.push(person(x));
          continue;
        }
        const b = k === "actor" ? pos.get(x.id) : 0;
        if (k === "actor" && b >= BILLING && !star(x.id)) low.push(person(x), b);
        else p.push(person(x), type(x.type), b);
      }
      const f = { id: m.id, title: m.title };
      if (m.originalTitle) f.originalTitle = m.originalTitle;
      f.year = m.year;
      if (m.premiere) f.premiere = m.premiere;
      if (m.runtimeMin) f.runtimeMin = m.runtimeMin;
      if (m.rating) f.rating = m.rating;
      if (m.community) f.community = m.community;
      if (m.critic != null) f.critic = m.critic;
      if (m.imdb) f.imdb = m.imdb;
      if (m.tmdb) f.tmdb = m.tmdb;
      if (m.poster) f.poster = m.poster;
      if (m.external) f.external = 1;
      if (m.user?.played) f.played = 1;
      if (m.user?.favorite) f.favorite = 1;
      if (m.studios.length) f.co = m.studios.map(company);
      if (studio.has(m.id)) f.studio = studio.get(m.id);
      if (distributor.has(m.id)) f.dist = distributor.get(m.id);
      f.p = p;
      if (low.length) f.low = low;
      if (dir.length) f.dir = dir;
      return f;
    });
  return {
    name: lib.name, words: lib.words, syncedAt: lib.syncedAt,
    billing: BILLING, known, people, types, companies, films: out, franchises,
  };
}
