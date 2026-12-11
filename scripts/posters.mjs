// TMDB poster paths, runtimes and US ratings for every film in a corpus, in it or missing from it (movies.json and
// external.json). Writes data/<db>/posters.json: { "<tmdb id>": "/abc123.jpg" } and data/<db>/runtimes.json:
// { "<tmdb id>": minutes } (the app leaves shorts out of the graph); the app loads the images from TMDB's image CDN
// (https://image.tmdb.org/t/p/w342<path>). TMDB answers are cached in data/tmdb-movie/ (shared with
// blankcheck.mjs, which stores more of each film's details there).
// Usage: node scripts/posters.mjs [--db jellyfin]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { DATA, DB_DIR } from "./db.mjs";
import { details } from "./tmdb-client.mjs";

const CACHE = join(DATA, "tmdb-movie");
mkdirSync(CACHE, { recursive: true });

const lib = JSON.parse(readFileSync(join(DB_DIR, "movies.json"), "utf8"));
const extPath = join(DB_DIR, "external.json");
const ext = existsSync(extPath) ? JSON.parse(readFileSync(extPath, "utf8")) : { directors: {} };
const ids = new Set(lib.movies.map((m) => m.tmdb).filter(Boolean));
for (const d of Object.values(ext.directors ?? {})) for (const f of d.films) ids.add(f.tmdb);

const out = {};
const runtimes = {};
const companies = {};
const imdb = {};
const ratings = {};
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
      if (d?.cert) ratings[id] = d.cert;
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
// US ratings (PG, R...), for the film panel
writeFileSync(join(DB_DIR, "ratings.json"), JSON.stringify(ratings));
console.log(`ratings.json: ${Object.keys(ratings).length} films have a US rating`);
console.log(`posters.json: ${Object.keys(out).length} of ${todo.length} films have a poster`);
