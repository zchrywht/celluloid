// Pull complete filmographies for the library's directors from TMDB, so the chart can show films you don't
// have yet. Writes data/external.json; raw responses are cached in data/tmdb-person/<tmdbPersonId>.json.
// Needs the TMDB key (see tmdb.mjs) and the per-film credits cache from `npm run sync:tmdb`.
// Usage: node scripts/tmdb-directors.mjs [--min 3]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const DATA = join(ROOT, "data");
const CACHE = join(DATA, "tmdb-person");
const MIN = +(process.argv[process.argv.indexOf("--min") + 1] || 3) || 3;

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
  console.error("No TMDB_API_KEY in environment or celluloid.env");
  process.exit(1);
}
const bearer = key.startsWith("eyJ");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function directed(personId) {
  const file = join(CACHE, `${personId}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const url = `https://api.themoviedb.org/3/person/${personId}/movie_credits${bearer ? "" : `?api_key=${encodeURIComponent(key)}`}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, { headers: bearer ? { Authorization: `Bearer ${key}` } : {} });
    if (res.status === 429) {
      await sleep((+res.headers.get("retry-after") || 2) * 1000);
      continue;
    }
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`TMDB ${res.status} for person ${personId}`);
    const d = await res.json();
    const films = d.crew
      .filter((c) => c.job === "Director" && !c.video)
      .map((c) => ({
        tmdb: String(c.id),
        title: c.title,
        originalTitle: c.original_title,
        date: c.release_date || null,
        overview: c.overview || null,
        votes: c.vote_count,
        rating: c.vote_average,
      }));
    writeFileSync(file, JSON.stringify(films));
    return films;
  }
  throw new Error(`TMDB kept rate-limiting person ${personId}`);
}

async function main() {
  const lib = JSON.parse(readFileSync(join(DATA, "movies.json"), "utf8"));
  mkdirSync(CACHE, { recursive: true });

  // directors with enough films in the library
  const count = new Map();
  for (const m of lib.movies)
    for (const id of new Set(m.people.filter((p) => p.type === "Director").map((p) => p.id))) count.set(id, (count.get(id) ?? 0) + 1);

  // Jellyfin person id -> TMDB person id, matched by name against each film's cached TMDB crew
  const tmdbId = new Map();
  const names = new Map();
  for (const m of lib.movies) {
    if (!m.tmdb) continue;
    const file = join(DATA, "tmdb", `${m.tmdb}.json`);
    if (!existsSync(file)) continue;
    const crew = JSON.parse(readFileSync(file, "utf8")).crew.filter((c) => c.job === "Director");
    for (const p of m.people)
      if (p.type === "Director" && (count.get(p.id) ?? 0) >= MIN && !tmdbId.has(p.id)) {
        const c = crew.find((c) => c.name === p.name);
        if (c) tmdbId.set(p.id, String(c.id)), names.set(p.id, p.name);
      }
  }

  const directors = {};
  const ids = [...tmdbId];
  let i = 0, done = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (i < ids.length) {
        const [jfId, tId] = ids[i++];
        directors[jfId] = { tmdbId: tId, name: names.get(jfId), films: await directed(tId) };
        if (++done % 25 === 0 || done === ids.length) process.stdout.write(`\rdirectors ${done}/${ids.length}`);
      }
    }),
  );
  const have = new Set(lib.movies.map((m) => m.tmdb).filter(Boolean));
  const missing = new Set(Object.values(directors).flatMap((d) => d.films.filter((f) => !have.has(f.tmdb)).map((f) => f.tmdb)));
  writeFileSync(join(DATA, "external.json"), JSON.stringify({ syncedAt: new Date().toISOString(), directors }));
  console.log(`\n${ids.length} directors matched on TMDB; ${missing.size} of their films aren't in the library`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
