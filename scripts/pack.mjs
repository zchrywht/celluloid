// The files the app loads, packed small, into site/<db>/ (which Vite serves and builds from; data/ keeps the full
// files and every cache, none of which the browser needs).
//   - films lose what the app never shows (overviews, taglines, genres, countries, tags, characters)
//   - each film's credits become [person, type] index pairs into a table of people ([id, name]) and of types,
//     instead of repeating everyone's id, name and role name on every credit (src/main.ts: unpack)
//   - everything else is copied as is, minified
// Run by `npm run dev` and `npm run build` (predev/prebuild), so site/ is never stale.
// Usage: node scripts/pack.mjs   (every corpus in data/ with a movies.json)
//        node scripts/pack.mjs --only blankcheck   (just these, comma-separated; any other corpus is cleared out
//        of site/, so a build ships only these)
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ROOT, DATA } from "./db.mjs";

const SITE = join(ROOT, "site");
const FILES = ["movies", "external", "imdb", "companies", "runtimes", "posters", "people", "franchises", "studios", "distributors"];
const UNSHOWN = ["overview", "tagline", "genres", "countries", "tags"];

/** Pack a list of films in place; returns the tables their credits now point into. */
function packFilms(films) {
  const people = [], types = [];
  const pi = new Map(), ti = new Map();
  for (const f of films) {
    for (const k of UNSHOWN) delete f[k];
    f.people = (f.people ?? []).map((p) => {
      if (!pi.has(p.id)) pi.set(p.id, people.push([p.id, p.name]) - 1);
      if (!ti.has(p.type)) ti.set(p.type, types.push(p.type) - 1);
      return [pi.get(p.id), ti.get(p.type)];
    });
  }
  return { people, types };
}

const flag = process.argv.indexOf("--only");
const only = flag >= 0 ? new Set(process.argv[flag + 1].split(",")) : null;
// no corpus to pack from (data/ isn't in git, so a fresh clone has none): keep whatever site/ already has
const corpora = existsSync(DATA) ? readdirSync(DATA).filter((db) => existsSync(join(DATA, db, "movies.json")) && (!only || only.has(db))) : [];
if (!corpora.length) {
  console.log("pack: no corpus in data/ to pack; site/ left as it is");
  process.exit(0);
}
if (only && existsSync(SITE)) for (const db of readdirSync(SITE)) if (!only.has(db)) rmSync(join(SITE, db), { recursive: true, force: true });

let total = 0, before = 0;
for (const db of readdirSync(DATA)) {
  const dir = join(DATA, db);
  if (only && !only.has(db)) continue;
  if (!statSync(dir).isDirectory() || !existsSync(join(dir, "movies.json"))) continue;
  mkdirSync(join(SITE, db), { recursive: true });
  for (const name of FILES) {
    const file = join(dir, `${name}.json`);
    if (!existsSync(file)) continue;
    const raw = readFileSync(file, "utf8");
    const d = JSON.parse(raw);
    if (name === "movies") d.credits = packFilms(d.movies);
    if (name === "external" || name === "franchises") d.credits = packFilms(Object.values(d.films));
    // (each director's filmography: only what the app reads from it)
    if (name === "external") for (const dir of Object.values(d.directors ?? {})) for (const f of dir.films) for (const k of UNSHOWN) delete f[k];
    const out = JSON.stringify(d);
    writeFileSync(join(SITE, db, `${name}.json`), out);
    before += raw.length;
    total += out.length;
  }
}
console.log(`pack: site/ written, ${(before / 1e6).toFixed(1)} MB -> ${(total / 1e6).toFixed(1)} MB`);
