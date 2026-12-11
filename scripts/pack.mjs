// The files the app loads, into site/<db>/ (which Vite serves and builds from; data/ keeps the full files and
// every cache, none of which the browser needs).
//   - index.json: the library index the graphs are built from (scripts/index.mjs), worked out from movies,
//     external, franchises, companies, runtimes and distributors, none of which ship; index-lite.json, the
//     phone version's
//   - what only the card shows (imdb, posters, people, studios) is copied as is, minified
// Run by `npm run dev` and `npm run build` (predev/prebuild), so site/ is never stale.
// Usage: node scripts/pack.mjs   (every corpus in data/ with a movies.json)
//        node scripts/pack.mjs --only blankcheck   (just these, comma-separated; any other corpus is cleared out
//        of site/, so a build ships only these)
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ROOT, DATA } from "./db.mjs";
import { buildIndex, LITE_ROLES } from "./index.mjs";

const SITE = join(ROOT, "site");
const FILES = ["imdb", "posters", "people", "studios"];

const flag = process.argv.indexOf("--only");
const only = flag >= 0 ? new Set(process.argv[flag + 1].split(",")) : null;
// no corpus to pack from (data/ isn't in git, so a fresh clone has none): keep whatever site/ already has
const corpora = existsSync(DATA) ? readdirSync(DATA).filter((db) => existsSync(join(DATA, db, "movies.json")) && (!only || only.has(db))) : [];
if (!corpora.length) {
  console.log("pack: no corpus in data/ to pack; site/ left as it is");
  process.exit(0);
}
if (only && existsSync(SITE)) for (const db of readdirSync(SITE)) if (!only.has(db)) rmSync(join(SITE, db), { recursive: true, force: true });

let total = 0;
for (const db of readdirSync(DATA)) {
  const dir = join(DATA, db);
  if (only && !only.has(db)) continue;
  if (!statSync(dir).isDirectory() || !existsSync(join(dir, "movies.json"))) continue;
  mkdirSync(join(SITE, db), { recursive: true });
  // (the files the index replaced, left over from before it)
  for (const old of ["movies", "external", "franchises", "companies", "runtimes", "ratings", "distributors"]) rmSync(join(SITE, db, `${old}.json`), { force: true });
  const index = JSON.stringify(buildIndex(dir));
  writeFileSync(join(SITE, db, "index.json"), index);
  const lite = JSON.stringify(buildIndex(dir, { kinds: LITE_ROLES, zones: false }));
  writeFileSync(join(SITE, db, "index-lite.json"), lite);
  total += index.length + lite.length;
  for (const name of FILES) {
    const file = join(dir, `${name}.json`);
    if (!existsSync(file)) continue;
    const raw = readFileSync(file, "utf8");
    const out = JSON.stringify(JSON.parse(raw));
    writeFileSync(join(SITE, db, `${name}.json`), out);
    total += out.length;
  }
}
console.log(`pack: site/ written, ${(total / 1e6).toFixed(1)} MB`);
