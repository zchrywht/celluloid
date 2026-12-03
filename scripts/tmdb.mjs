// Enrich data/<db>/movies.json with crew from TMDB (cinematographers, composers, editors, costume designers),
// which Jellyfin doesn't store.
// Needs a TMDB API key: TMDB_API_KEY (v3 key or v4 read-access token) in the environment or celluloid.env.
// Responses are cached in data/tmdb/<tmdbId>.json, so re-runs only fetch new films.
// Usage: node scripts/tmdb.mjs [--db jellyfin]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";

import { ROOT, DATA, DB_DIR } from "./db.mjs";
const CACHE = join(DATA, "tmdb");

// TMDB job -> person type stored on the movie
const JOBS = {
  "Director of Photography": "Cinematographer",
  "Original Music Composer": "Composer",
  Music: "Composer",
  Editor: "Editor",
  "Costume Design": "Costume Designer",
  "Production Design": "Production Designer",
  Producer: "Producer",
  Casting: "Casting Director",
  "Casting Director": "Casting Director",
  "Visual Effects Supervisor": "Visual Effects Supervisor",
};
const TYPES = new Set(Object.values(JOBS));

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
if (!key) {
  console.log("tmdb: no TMDB_API_KEY in environment or celluloid.env, skipping TMDB crew data");
  process.exit(0);
}
const bearer = key.startsWith("eyJ"); // v4 read-access tokens are JWTs
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function credits(tmdbId) {
  const file = join(CACHE, `${tmdbId}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const url = `https://api.themoviedb.org/3/movie/${tmdbId}/credits${bearer ? "" : `?api_key=${encodeURIComponent(key)}`}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, { headers: bearer ? { Authorization: `Bearer ${key}` } : {} });
    if (res.status === 429) {
      await sleep((+res.headers.get("retry-after") || 2) * 1000);
      continue;
    }
    if (res.status === 401) throw new Error("TMDB rejected the API key (401)");
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`TMDB ${res.status} for movie ${tmdbId}`);
    const d = await res.json();
    // keep a compact copy of the full credits for future use
    const slim = {
      crew: d.crew.map((c) => ({ id: c.id, name: c.name, job: c.job, department: c.department })),
      cast: d.cast.map((c) => ({ id: c.id, name: c.name, character: c.character, order: c.order })),
    };
    writeFileSync(file, JSON.stringify(slim));
    return slim;
  }
  throw new Error(`TMDB kept rate-limiting movie ${tmdbId}`);
}

async function main() {
  const path = join(DB_DIR, "movies.json");
  const lib = JSON.parse(readFileSync(path, "utf8"));
  mkdirSync(CACHE, { recursive: true });

  // Reuse Jellyfin person ids where the name matches, so e.g. a director who also scores their films is one person.
  const idByName = new Map();
  for (const m of lib.movies)
    for (const p of m.people) if (!TYPES.has(p.type) && !idByName.has(p.name)) idByName.set(p.name, p.id);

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
            m.people.push({ id: idByName.get(crew.name) ?? `tmdb-${crew.id}`, name: crew.name, type });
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
