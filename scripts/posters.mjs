// TMDB poster paths and runtimes for every film in a corpus, in it or missing from it (movies.json and
// external.json). Writes data/<db>/posters.json: { "<tmdb id>": "/abc123.jpg" } and data/<db>/runtimes.json:
// { "<tmdb id>": minutes } (the app leaves shorts out of the graph); the app loads the images from TMDB's image CDN
// (https://image.tmdb.org/t/p/w342<path>). TMDB answers are cached in data/tmdb-movie/ (shared with
// blankcheck.mjs, which stores more of each film's details there).
// Usage: node scripts/posters.mjs [--db jellyfin]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ROOT, DATA, DB_DIR } from "./db.mjs";

const CACHE = join(DATA, "tmdb-movie");
mkdirSync(CACHE, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmdbKey() {
  if (process.env.TMDB_API_KEY) return process.env.TMDB_API_KEY.trim();
  const envPath = join(ROOT, "celluloid.env");
  if (existsSync(envPath))
    for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*(TMDB_API_KEY|TMDB_TOKEN|TMDB)\s*[:=]\s*(.+?)\s*$/);
      if (m) return m[2];
    }
  return null;
}
const key = tmdbKey();
if (!key) throw new Error("No TMDB_API_KEY in environment or celluloid.env");
const bearer = key.startsWith("eyJ");

/** A film's cached details, fetched (or refetched, if cached without a poster field) as needed. */
async function details(id) {
  const file = join(CACHE, `${id}.json`);
  let cached = null;
  if (existsSync(file)) {
    cached = JSON.parse(readFileSync(file, "utf8"));
    if (cached && "poster" in cached) return cached;
  }
  const url = `https://api.themoviedb.org/3/movie/${id}${bearer ? "" : `?api_key=${encodeURIComponent(key)}`}`;
  for (let attempt = 0; attempt < 6; attempt++) {
    let res;
    try {
      res = await fetch(url, { headers: bearer ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(30000) });
    } catch {
      await sleep(2000);
      continue;
    }
    if (res.status === 429) {
      await sleep((+res.headers.get("retry-after") || 2) * 1000);
      continue;
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`TMDB ${res.status} for movie ${id}`);
    const d = await res.json();
    const slim = {
      ...(cached ?? {}),
      title: d.title, original_title: d.original_title, release_date: d.release_date, runtime: d.runtime,
      genres: (d.genres ?? []).map((g) => g.name), overview: d.overview, tagline: d.tagline, imdb_id: d.imdb_id,
      companies: (d.production_companies ?? []).map((c) => c.name), countries: (d.production_countries ?? []).map((c) => c.name),
      vote_count: d.vote_count, vote_average: d.vote_average,
      poster: d.poster_path || null,
    };
    writeFileSync(file, JSON.stringify(slim));
    return slim;
  }
  throw new Error(`TMDB kept failing for movie ${id}`);
}

const lib = JSON.parse(readFileSync(join(DB_DIR, "movies.json"), "utf8"));
const extPath = join(DB_DIR, "external.json");
const ext = existsSync(extPath) ? JSON.parse(readFileSync(extPath, "utf8")) : { directors: {} };
const ids = new Set(lib.movies.map((m) => m.tmdb).filter(Boolean));
for (const d of Object.values(ext.directors ?? {})) for (const f of d.films) ids.add(f.tmdb);

const out = {};
const runtimes = {};
const companies = {};
const imdb = {};
const todo = [...ids];
let i = 0, done = 0;
await Promise.all(
  Array.from({ length: 8 }, async () => {
    while (i < todo.length) {
      const id = todo[i++];
      const d = await details(id);
      if (d?.poster) out[id] = d.poster;
      if (d?.runtime) runtimes[id] = d.runtime;
      if (d?.companies?.length) companies[id] = d.companies;
      if (d?.imdb_id) imdb[id] = d.imdb_id;
      if (++done % 1000 === 0 || done === todo.length) console.log(`posters ${done}/${todo.length}`);
    }
  }),
);
writeFileSync(join(DB_DIR, "posters.json"), JSON.stringify(out));
writeFileSync(join(DB_DIR, "runtimes.json"), JSON.stringify(runtimes));
// production companies of every film, for the film panel (films not in the corpus don't carry them)
writeFileSync(join(DB_DIR, "companies.json"), JSON.stringify(companies));
// IMDb ids, for the film panel's links (films not in the corpus don't carry them)
writeFileSync(join(DB_DIR, "imdb.json"), JSON.stringify(imdb));
console.log(`posters.json: ${Object.keys(out).length} of ${todo.length} films have a poster`);
