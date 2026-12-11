// The library: the index (scripts/index.mjs) as one graph, and what's looked up in it: films, people, studios and
// franchises, and what the card shows about them.
import { type FilmNode, type Graph, type Index, libraryGraph } from "./graph";
import { companyFamily } from "./companies";
import type { Movie } from "./types";

/** Which corpus to show: data/<db>/ (?db=blankcheck); see scripts/db.mjs. The default is set in vite.config.ts
 *  (the built site ships only the one corpus it defaults to). */
declare const __DEFAULT_DB__: string;
export const DB = (() => {
  const d = new URLSearchParams(location.search).get("db") || __DEFAULT_DB__;
  return /^[a-z0-9_-]+$/i.test(d) ? d : __DEFAULT_DB__;
})();


/** The corpus's name, from the index. */
export let corpusName: string | undefined;

/** The library as one graph (see libraryGraph): every graph shown is cut from it. */
export let library: Graph;

/**
 * One company per film: its distributor (from Wikidata, see scripts/distributors.mjs), or failing that, of the
 * production companies it lists, the one with the most films in the library.
 */
export const studioOf = new Map<string, string>();
/** Each film's distributor (from Wikidata, when one was reliable enough to use). */
export const distributorOf = new Map<string, string>();
/** IMDb id per TMDB id, for films whose record doesn't carry one (scripts/posters.mjs). */
export let imdbByTmdb: Record<string, string> = {};
/** A film's production companies. */
export const productionOf = (m: Movie) => m.studios;

/**
 * A studio's films on the chart: those it produced (names compared without case). Distribution isn't counted: it
 * shows as the zones, the same in every view. Built once, from the library.
 */
const companyIndex = new Map<string, FilmNode[]>();
function buildCompanyIndex() {
  const add = (name: string, n: FilmNode) => {
    const k = name.toLowerCase();
    const list = companyIndex.get(k);
    if (!list) companyIndex.set(k, [n]);
    else if (list[list.length - 1] !== n) list.push(n);
  };
  for (const n of library.nodes) {
    for (const name of new Set(productionOf(n.m).map(companyFamily))) if (name) add(name, n);
  }
}
/** Franchises (scripts/franchises.mjs -> data/<db>/franchises.json): each a set of TMDB ids. They have views like
 *  studios' (as companies, by name: see companyFilms), and are found by search and Random, not in the sidebar. */
export const franchises = new Map<string, Set<string>>();
export const isFranchise = (name: string) => franchises.has(name);
/** Franchises with how many of their films are on the chart. */
export const franchiseList = () =>
  [...franchises].map(([name]) => ({ name, count: companyFilms(name).length })).filter((f) => f.count > 1);

/** A franchise's or studio's films (in release order). */
export function companyFilms(name: string): FilmNode[] {
  const fr = franchises.get(name);
  if (fr) {
    let films = franchiseFilms.get(name);
    if (!films) franchiseFilms.set(name, (films = library.nodes.filter((n) => !!n.m.tmdb && fr.has(n.m.tmdb))));
    return films;
  }
  if (!companyIndex.size) buildCompanyIndex();
  return companyIndex.get(companyFamily(name).toLowerCase()) ?? [];
}
const franchiseFilms = new Map<string, FilmNode[]>();
/** Whether a company is one you can go to (search, random, the Roles menu, links): see companyNames. */
let listedCache: { set: Set<string>; owners: Map<string, string> } | null = null;
export function isListed(name: string) {
  if (!listedCache) {
    const all = companyNames();
    listedCache = {
      set: new Set(all.filter((c) => c.listed || c.owner).map((c) => c.name.toLowerCase())),
      owners: new Map(all.filter((c) => c.owner).map((c) => [c.name.toLowerCase(), c.owner!])),
    };
  }
  return listedCache.set.has(companyFamily(name).toLowerCase());
}
/** The director a director's own company stands for (see companyNames), if it's one. */
export function companyOwner(name: string): string | undefined {
  isListed(name);
  return listedCache!.owners.get(companyFamily(name).toLowerCase());
}
/** Every company on the chart, by its most common spelling, with how many films. */
export function companyNames(): { name: string; count: number; directors: number; listed: boolean; owner?: string }[] {
  if (!companyIndex.size) buildCompanyIndex();
  const spell = new Map<string, Map<string, number>>();
  for (const n of library.nodes)
    for (const name of new Set(productionOf(n.m).map(companyFamily)))
      if (name) {
        const k = name.toLowerCase();
        const m = spell.get(k) ?? spell.set(k, new Map()).get(k)!;
        m.set(name, (m.get(name) ?? 0) + 1);
      }
  // (and how many different directors made its films: a company that only ever worked with one is left out of
  // search and random picks)
  return [...spell].map(([k, m]) => {
    const films = companyIndex.get(k) ?? [];
    const per = new Map<string, number>();
    for (const n of films) for (const d of new Set(n.m.people.filter((p) => p.type === "Director").map((p) => p.id))) per.set(d, (per.get(d) ?? 0) + 1);
    // a company's view only shows people with 2+ of its films, so it's only worth going to if at least two
    // directors made two or more films for it (otherwise its view is one director's line, e.g. Lightstorm)
    const repeat = [...per].filter(([, k]) => k >= 2);
    const listed = films.length >= 5 && repeat.length >= 2;
    // a director's own company (Syncopy, Lightstorm): exactly one director made several of its films. It can still
    // be searched for and followed, but it means that director: going to it goes to them.
    const owner = !listed && repeat.length === 1 ? repeat[0][0] : undefined;
    return { name: [...m].sort((a, b) => b[1] - a[1])[0][0], count: films.length, directors: per.size, listed, owner };
  });
}

/** A company's name without the generic words ("Warner Bros. Entertainment" -> "Warner Bros."). */
const STUDIO_WORDS = /\b(motion pictures?|pictures?|studios?|entertainment|films?|distribution|distributors?|releasing|corporation|corp\.?|company|co\.|productions?|international|inc\.?|ltd\.?|llc)(?=\W|$)/gi;
export function studioLabel(name: string) {
  const short = name.replace(STUDIO_WORDS, " ").replace(/\s*[,&]\s*$/, "").replace(/\s+/g, " ").trim();
  return short.length >= 2 ? short : name;
}


/** Details and logos for studios (scripts/studios.mjs -> data/<db>/studios.json), by family name, lowercase. */
type StudioInfo = {
  name: string; tmdb: number | null; logo: string | null; hq: string | null; country: string | null; parent: string | null;
  website: string | null; summary: string | null; founded?: number | null; dissolved?: number | null; founders?: string[]; wiki?: string;
};
export let studioInfo: Record<string, StudioInfo> = {};
/** A logo's address: TMDB's image CDN, or Wikimedia Commons for the few TMDB lacks. */
export const logoUrl = (logo: string) =>
  logo.startsWith("tmdb:")
    ? `https://image.tmdb.org/t/p/w300${logo.slice(5)}`
    : `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(logo.slice(8))}?width=300`;


/** Birth/death years and photo per person (scripts/people.mjs -> data/<db>/people.json). */
type PersonInfo = { born: number | null; died: number | null; photo: string | null; tmdb?: string };
export let peopleInfo: Record<string, PersonInfo> = {};
/** TMDB poster path per film (scripts/posters.mjs -> data/<db>/posters.json). */
export let posters: Record<string, string> = {};


export const personLine = (key: string) => library.byPerson.get(key);

/** A film by id. */
export const filmNode = (id: string) => library.byFilm.get(id);

/** The library graph, and what the panels and zones read per film, from the index. */
export function loadIndex(ix: Index) {
  corpusName = ix.name;
  library = libraryGraph(ix);
  for (const fr of ix.franchises) franchises.set(fr.name, new Set(fr.films));
  for (const f of ix.films) {
    if (f.studio) studioOf.set(f.id, f.studio);
    if (f.dist) distributorOf.set(f.id, f.dist);
    if (f.poster && f.tmdb) posters[f.tmdb] ??= f.poster;
  }
}

/** One of the corpus's files (null if it's missing or broken). */
export const getData = (name: string) =>
  fetch(`${DB}/${name}.json`) // (relative: the site may live in a subfolder, as on GitHub Pages)
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);


/** The files only the card reads (fetched after the graph is drawn). */
export async function loadCardData() {
  const [im, pst, ppl, sti] = await Promise.all(["imdb", "posters", "people", "studios"].map(getData));
  // (the files win over what the index had)
  if (im) imdbByTmdb = { ...imdbByTmdb, ...im };
  if (pst) posters = { ...posters, ...pst };
  if (ppl) peopleInfo = ppl;
  if (sti) studioInfo = sti;
}
