// Enrich data/<db>/movies.json with crew from TMDB (cinematographers, composers, editors, costume designers),
// which Jellyfin doesn't store.
// Needs a TMDB API key: TMDB_API_KEY (v3 key or v4 read-access token) in the environment or celluloid.env.
// Responses are cached in data/tmdb/<tmdbId>.json, so re-runs only fetch new films.
// Usage: node scripts/tmdb.mjs [--db jellyfin]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { DATA, DB_DIR, personIds } from "./db.mjs";
import { tmdbKey, credits, JOBS as ALL_JOBS } from "./tmdb-client.mjs";
const CACHE = join(DATA, "tmdb");

// TMDB job -> person type stored on the movie (all but directors, which the library has)
const JOBS = Object.fromEntries(Object.entries(ALL_JOBS).filter(([job]) => job !== "Director"));
const TYPES = new Set(Object.values(JOBS));

if (!tmdbKey()) {
  console.log("tmdb: no TMDB_API_KEY in environment or celluloid.env, skipping TMDB crew data");
  process.exit(0);
}

async function main() {
  const path = join(DB_DIR, "movies.json");
  const lib = JSON.parse(readFileSync(path, "utf8"));
  mkdirSync(CACHE, { recursive: true });

  // Reuse Jellyfin person ids where the name matches, so e.g. a director who also scores their films is one person.
  const pid = personIds(lib.movies, (p) => TYPES.has(p.type));

  const todo = lib.movies.filter((m) => m.tmdb);
  let done = 0, added = 0, missing = 0;
  let i = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (i < todo.length) {
        const m = todo[i++];
        const c = await credits(m.tmdb);
        m.people = m.people.filter((p) => !TYPES.has(p.type));
        if (!c) missing++;
        else {
          const seen = new Set();
          for (const crew of c.crew) {
            const type = JOBS[crew.job];
            if (!type || seen.has(`${type}:${crew.id}`)) continue;
            seen.add(`${type}:${crew.id}`);
            m.people.push({ id: pid(crew), name: crew.name, type });
            added++;
          }
        }
        if (++done % 100 === 0 || done === todo.length) process.stdout.write(`\rtmdb ${done}/${todo.length}`);
      }
    }),
  );
  lib.tmdbSyncedAt = new Date().toISOString();
  writeFileSync(path, JSON.stringify(lib));
  console.log(`\ntmdb: added ${added} crew credits (${missing} films not found on TMDB)`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
