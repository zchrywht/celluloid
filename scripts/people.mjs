// Birth and death years, a short biography and a photo for everyone who can get a line in a corpus (3+ credits in any role, plus pinned
// directors and their regulars), from TMDB. People are matched to TMDB by id where the corpus uses TMDB ids
// ("tmdb-123"), otherwise by name against the cached TMDB credits of one of their films.
// Writes data/<db>/people.json: { "<person id>": { born, died, photo, tmdb } } where photo is a TMDB image path
// (the app loads it from TMDB's image CDN, https://image.tmdb.org/t/p/w185<photo>). TMDB answers are cached in
// data/tmdb-people/.
// Usage: node scripts/people.mjs [--db jellyfin]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { DATA, DB_DIR } from "./db.mjs";
import { tmdb } from "./tmdb-client.mjs";

const CACHE = join(DATA, "tmdb-people");
mkdirSync(CACHE, { recursive: true });

/** A person's details (cached in data/tmdb-people/; older entries without the biography and photo are refetched). */
async function person(id) {
  const file = join(CACHE, `${id}.json`);
  if (existsSync(file)) {
    const c = JSON.parse(readFileSync(file, "utf8"));
    if ("bio" in c) return c;
  }
  const d = await tmdb(`/person/${id}`);
  if (!d) return null;
  const slim = { name: d.name, birthday: d.birthday || null, deathday: d.deathday || null, bio: d.biography || null, photo: d.profile_path || null };
  writeFileSync(file, JSON.stringify(slim));
  return slim;
}

const lib = JSON.parse(readFileSync(join(DB_DIR, "movies.json"), "utf8"));
const extPath = join(DB_DIR, "external.json");
const ext = existsSync(extPath) ? JSON.parse(readFileSync(extPath, "utf8")) : { directors: {}, films: {} };

// who can have a line: 3+ credits in some role (actors within the top 12 billed), or pinned
const credits = new Map(); // person id -> role -> count
const filmsOf = new Map(); // person id -> TMDB ids of their films (to match them by name)
for (const m of lib.movies) {
  let billed = 0;
  const seen = new Set();
  for (const p of m.people) {
    if (p.type === "Actor" && ++billed > 12) continue;
    if (seen.has(p.type + p.id)) continue;
    seen.add(p.type + p.id);
    const r = credits.get(p.id) ?? {};
    r[p.type] = (r[p.type] ?? 0) + 1;
    credits.set(p.id, r);
    if (m.tmdb) (filmsOf.get(p.id) ?? filmsOf.set(p.id, []).get(p.id)).push(m.tmdb);
  }
}
const wanted = new Map(); // person id -> name
for (const m of lib.movies) for (const p of m.people) if (Object.values(credits.get(p.id) ?? {}).some((k) => k >= 3)) wanted.set(p.id, p.name);
for (const [id, d] of Object.entries(ext.directors ?? {})) if (d.pinned) wanted.set(id, d.name);
// everyone kept in the films not in the corpus can have a line (tmdb-directors.mjs keeps only those)
for (const f of Object.values(ext.films ?? {})) for (const p of f.people) wanted.set(p.id, p.name);

// person id -> TMDB id
const tmdbOf = new Map();
for (const [id, d] of Object.entries(ext.directors ?? {})) if (d.tmdbId) tmdbOf.set(id, d.tmdbId);
for (const [id, name] of wanted) {
  if (tmdbOf.has(id)) continue;
  const m = id.match(/^tmdb-(\d+)$/);
  if (m) {
    tmdbOf.set(id, m[1]);
    continue;
  }
  for (const t of filmsOf.get(id) ?? []) {
    const file = join(DATA, "tmdb", `${t}.json`);
    if (!existsSync(file)) continue;
    const c = JSON.parse(readFileSync(file, "utf8"));
    const hit = [...c.cast, ...c.crew].find((x) => x.name === name);
    if (hit) {
      tmdbOf.set(id, String(hit.id));
      break;
    }
  }
}

const out = {};
const todo = [...tmdbOf];
let i = 0, done = 0;
await Promise.all(
  Array.from({ length: 8 }, async () => {
    while (i < todo.length) {
      const [id, t] = todo[i++];
      const p = await person(t);
      // (biographies stay in the cache: the app doesn't show them, and they were most of the file)
      if (p && (p.birthday || p.deathday || p.photo))
        out[id] = {
          born: p.birthday ? +p.birthday.slice(0, 4) : null,
          died: p.deathday ? +p.deathday.slice(0, 4) : null,
          photo: p.photo,
          tmdb: t,
        };
      if (++done % 500 === 0 || done === todo.length) console.log(`people ${done}/${todo.length}`);
    }
  }),
);
writeFileSync(join(DB_DIR, "people.json"), JSON.stringify(out));
console.log(`people.json: details for ${Object.keys(out).length} of ${wanted.size} people (${wanted.size - tmdbOf.size} not matched to TMDB)`);
