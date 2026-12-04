// Pull complete filmographies for the library's directors from TMDB, so the chart can show films you don't
// have yet, then full credits for each of those films so they connect to everyone else's lines.
// Writes data/<db>/external.json. Caches: data/tmdb-person/<personId>.json and data/tmdb/<movieId>.json (shared
// with tmdb.mjs).
// Needs the TMDB key (see tmdb.mjs) and the per-film credits cache from `npm run sync:tmdb`.
// Usage: node scripts/tmdb-directors.mjs [--min 3] [--db jellyfin]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";

import { ROOT, DATA, DB_DIR } from "./db.mjs";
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

// TMDB credit -> the person types used in movies.json (same mapping as tmdb.mjs, plus directors/writers/cast)
const JOBS = {
  Director: "Director",
  "Director of Photography": "Cinematographer",
  Editor: "Editor",
  "Original Music Composer": "Composer",
  Music: "Composer",
  "Costume Design": "Costume Designer",
  "Production Design": "Production Designer",
  Producer: "Producer",
  Casting: "Casting Director",
  "Casting Director": "Casting Director",
  "Visual Effects Supervisor": "Visual Effects Supervisor",
};

async function credits(movieId) {
  const file = join(DATA, "tmdb", `${movieId}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const url = `https://api.themoviedb.org/3/movie/${movieId}/credits${bearer ? "" : `?api_key=${encodeURIComponent(key)}`}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, { headers: bearer ? { Authorization: `Bearer ${key}` } : {} });
    if (res.status === 429) {
      await sleep((+res.headers.get("retry-after") || 2) * 1000);
      continue;
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`TMDB ${res.status} for movie ${movieId}`);
    const d = await res.json();
    const slim = {
      crew: d.crew.map((c) => ({ id: c.id, name: c.name, job: c.job, department: c.department })),
      cast: d.cast.map((c) => ({ id: c.id, name: c.name, character: c.character, order: c.order })),
    };
    writeFileSync(file, JSON.stringify(slim));
    return slim;
  }
  throw new Error(`TMDB kept rate-limiting movie ${movieId}`);
}


async function main() {
  const lib = JSON.parse(readFileSync(join(DB_DIR, "movies.json"), "utf8"));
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

  // plus any directors the corpus asks for by name, whether or not it has their films (data/<db>/pinned-directors.json,
  // e.g. written by blankcheck.mjs): the app shows them however few of their films the corpus has
  const pinnedPath = join(DB_DIR, "pinned-directors.json");
  const pinnedKeys = new Set();
  if (existsSync(pinnedPath))
    for (const { name, tmdbId: t } of JSON.parse(readFileSync(pinnedPath, "utf8"))) {
      const already = [...tmdbId].find(([, v]) => v === t)?.[0];
      const k = already ?? `tmdb-${t}`;
      if (!already) tmdbId.set(k, t), names.set(k, name);
      pinnedKeys.add(k);
    }

  const directors = {};
  const ids = [...tmdbId];
  let i = 0, done = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (i < ids.length) {
        const [jfId, tId] = ids[i++];
        directors[jfId] = { tmdbId: tId, name: names.get(jfId), films: await directed(tId), ...(pinnedKeys.has(jfId) ? { pinned: true } : {}) };
        if (++done % 25 === 0 || done === ids.length) process.stdout.write(`\rdirectors ${done}/${ids.length}`);
      }
    }),
  );
  console.log();

  // full credits for every released film of theirs that isn't in the library
  const have = new Set(lib.movies.map((m) => m.tmdb).filter(Boolean));
  const today = new Date().toISOString().slice(0, 10);
  const missing = new Map();
  for (const d of Object.values(directors))
    for (const f of d.films) if (!have.has(f.tmdb) && f.date && f.date <= today) missing.set(f.tmdb, f);

  // reuse Jellyfin person ids where the name matches, so these films join the same lines as library films
  const idByName = new Map();
  for (const m of lib.movies) for (const p of m.people) if (!idByName.has(p.name)) idByName.set(p.name, p.id);
  const pid = (c) => idByName.get(c.name) ?? `tmdb-${c.id}`;
  const known = new Set([...lib.movies.flatMap((m) => m.people.map((p) => p.id)), ...pinnedKeys]);

  const films = {};
  const todo = [...missing.values()];
  let k = 0, fetched = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (k < todo.length) {
        const f = todo[k++];
        const c = await credits(f.tmdb);
        const people = [];
        const seen = new Set();
        const add = (x, type) => {
          const id = pid(x);
          if (seen.has(`${type}:${id}`)) return;
          seen.add(`${type}:${id}`);
          people.push({ id, name: x.name, type });
        };
        if (c) {
          for (const x of c.crew) {
            if (JOBS[x.job]) add(x, JOBS[x.job]);
            else if (x.department === "Writing") add(x, "Writer");
          }
          for (const x of [...c.cast].sort((a, b) => a.order - b.order)) add(x, "Actor");
        }
        films[f.tmdb] = { ...f, people };
        if (++fetched % 100 === 0 || fetched === todo.length) process.stdout.write(`\rcredits ${fetched}/${todo.length}`);
      }
    }),
  );
  console.log();

  // A pinned director's regular collaborators (3+ of their films, in any role; actors within the top 12 billed)
  // get lines too, though they may have no films in the corpus: otherwise an uncovered director's line would
  // meet almost no one.
  const BILLING = 12;
  const byTmdb = new Map(lib.movies.filter((m) => m.tmdb).map((m) => [m.tmdb, m]));
  const extraPeople = new Set();
  for (const key of pinnedKeys) {
    const d = directors[key];
    if (!d) continue;
    const count = new Map();
    for (const f of d.films) {
      const people = films[f.tmdb]?.people ?? byTmdb.get(f.tmdb)?.people ?? [];
      let billed = 0;
      const on = new Set();
      for (const x of people) {
        if (x.type === "Actor" && ++billed > BILLING) continue;
        if (x.id !== key) on.add(x.id);
      }
      for (const id of on) count.set(id, (count.get(id) ?? 0) + 1);
    }
    // (including people who appear in the corpus but with too few films there to get a line of their own)
    for (const [id, k] of count) if (k >= 3) extraPeople.add(id);
  }
  for (const id of extraPeople) known.add(id);

  // And anyone with 3+ credits in some role across every film the chart shows: the corpus (no shorts) plus these
  // films with 500+ TMDB votes (no shorts), actors within the top 12 billed. They can get a line in the app (which
  // applies the same rule), so their credits are kept. (Runtimes from scripts/posters.mjs's cache.)
  const runtime = (tmdbId) => {
    const file = join(DATA, "tmdb-movie", `${tmdbId}.json`);
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8"))?.runtime ?? null : null;
  };
  const isShort = (min) => !!min && min <= 40;
  const tally = new Map(); // person id -> role -> films
  const countIn = (people) => {
    let billed = 0;
    const seen = new Set();
    for (const x of people) {
      if (x.type === "Actor" && ++billed > BILLING) continue;
      if (seen.has(x.type + x.id)) continue;
      seen.add(x.type + x.id);
      const r = tally.get(x.id) ?? tally.set(x.id, {}).get(x.id);
      r[x.type] = (r[x.type] ?? 0) + 1;
    }
  };
  for (const m of lib.movies) if (!isShort(m.runtimeMin)) countIn(m.people);
  for (const f of Object.values(films)) if ((f.votes ?? 0) >= 500 && !isShort(runtime(f.tmdb))) countIn(f.people);
  let wide = 0;
  for (const [id, r] of tally) if (!known.has(id) && Object.values(r).some((k) => k >= 3)) known.add(id), wide++;
  console.log(`${wide} more people with 3+ credits across every film shown`);

  // only people who can have a line are kept (keeps the file small)
  for (const f of Object.values(films)) f.people = f.people.filter((x) => known.has(x.id));

  writeFileSync(
    join(DB_DIR, "external.json"),
    JSON.stringify({ syncedAt: new Date().toISOString(), directors, films, pinnedPeople: [...extraPeople] }),
  );
  console.log(`${extraPeople.size} regular collaborators of pinned directors added`);
  console.log(`\n${ids.length} directors matched on TMDB; ${todo.length} of their films aren't in the library (credits fetched)`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
