// Distributors from Wikidata ("distributed by", P750), matched by IMDb id (library films) or TMDB id (films not
// in the library), and one chosen per film. Writes data/distributors.json: { byTmdb, byImdb } -> { name, all }.
//
// Picking one: Wikidata lists distributors for every market and format (Netflix, regional TV and video labels...),
// so streaming services are ignored, and the rest are scored: shares a name with one of the film's production
// companies +3 (Warner Bros. Entertainment for a Warner Bros. Pictures film); based in the film's country of
// origin +2; preferred rank +2; restricted to the origin country +2; restricted to a format (video, TV) -1.
// A film whose best distributor matches neither its studios nor its country gets none (the app falls back to
// its production company).
// The raw Wikidata answers are cached in data/wikidata-distributors.json (delete it to refetch).
// Usage: node scripts/distributors.mjs
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const DATA = join(ROOT, "data");
const ENDPOINT = "https://query.wikidata.org/sparql";
const UA = "celluloid-film-explorer/0.1 (personal project)";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sparql(query) {
  for (let attempt = 0; attempt < 5; attempt++) {
    let res;
    try {
      res = await fetch(ENDPOINT, {
        signal: AbortSignal.timeout(60000), // Wikidata sometimes never answers: give up and retry
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/sparql-results+json", "User-Agent": UA },
        body: new URLSearchParams({ query }),
      });
    } catch (e) {
      console.log(`  request failed (${e.name}), retrying`);
      await sleep(3000);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      await sleep((+res.headers.get("retry-after") || 5) * 1000);
      continue;
    }
    if (!res.ok) throw new Error(`Wikidata ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()).results.bindings;
  }
  throw new Error("Wikidata kept failing");
}

/** All distributor statements for films with these ids (prop: P345 IMDb, P4947 TMDB). */
async function statements(prop, ids) {
  const values = ids.map((id) => JSON.stringify(id)).join(" ");
  const rows = await sparql(`
SELECT ?id ?st ?dist ?distLabel ?rank ?jur ?format ?origin ?dc WHERE {
  VALUES ?id { ${values} }
  ?film wdt:${prop} ?id ; p:P750 ?st .
  ?st ps:P750 ?dist ; wikibase:rank ?rank .
  FILTER(?rank != wikibase:DeprecatedRank)
  OPTIONAL { ?st pq:P1001|pq:P3005 ?jur }
  OPTIONAL { ?st pq:P437 ?format }
  OPTIONAL { ?film wdt:P495 ?origin }
  OPTIONAL { ?dist wdt:P17 ?dc }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
}`);
  // group: id -> statement -> { name, preferred, jurs, format, origins }
  const out = new Map();
  for (const r of rows) {
    const id = r.id.value;
    let film = out.get(id);
    if (!film) out.set(id, (film = { origins: new Set(), st: new Map() }));
    if (r.origin) film.origins.add(r.origin.value);
    let st = film.st.get(r.st.value);
    if (!st)
      film.st.set(r.st.value, (st = { name: r.distLabel.value, preferred: r.rank.value.endsWith("PreferredRank"), jurs: new Set(), countries: new Set(), format: false }));
    if (r.jur) st.jurs.add(r.jur.value);
    if (r.dc) st.countries.add(r.dc.value);
    if (r.format) st.format = true;
  }
  return out;
}

async function collect(prop, ids, label) {
  const all = new Map();
  const BATCH = 100;
  for (let i = 0; i < ids.length; i += BATCH) {
    const t = Date.now();
    const part = await statements(prop, ids.slice(i, i + BATCH));
    for (const [k, v] of part) all.set(k, v);
    console.log(`${label} ${Math.min(i + BATCH, ids.length)}/${ids.length} (${((Date.now() - t) / 1000).toFixed(1)}s)`);
    await sleep(300);
  }
  return all;
}

async function main() {
  const lib = JSON.parse(readFileSync(join(DATA, "movies.json"), "utf8"));
  const extPath = join(DATA, "external.json");
  const ext = existsSync(extPath) ? JSON.parse(readFileSync(extPath, "utf8")) : { films: {} };

  const imdbIds = [...new Set(lib.movies.map((m) => m.imdb).filter(Boolean))];
  const haveImdb = new Set(lib.movies.filter((m) => m.imdb).map((m) => m.tmdb));
  // TMDB ids for library films without an IMDb id, and for every film not in the library
  const tmdbIds = [
    ...new Set([...lib.movies.filter((m) => !m.imdb && m.tmdb).map((m) => m.tmdb), ...Object.keys(ext.films)].filter((t) => t && !haveImdb.has(t))),
  ];

  // raw statements, cached (Sets as arrays)
  const rawPath = join(DATA, "wikidata-distributors.json");
  let raw;
  if (existsSync(rawPath)) raw = JSON.parse(readFileSync(rawPath, "utf8"));
  else {
    const plain = (m) => Object.fromEntries([...m].map(([id, f]) => [id, { origins: [...f.origins], st: [...f.st.values()].map((s) => ({ ...s, jurs: [...s.jurs], countries: [...s.countries] })) }]));
    raw = { imdb: plain(await collect("P345", imdbIds, "library (IMDb ids)")), tmdb: plain(await collect("P4947", tmdbIds, "others (TMDB ids)")) };
    writeFileSync(rawPath, JSON.stringify(raw));
  }

  const STREAMING = /netflix|hbo|disney\+|paramount\+|prime video|amazon|hulu|apple tv|itunes|google play|xfinity|streampix|ivi\.ru|fandango|mubi|kanopy|peacock|tubi|pluto|vudu|criterion channel|okko|kinopoisk|megogo|sky |canal\+|^max$/i;
  const STOP = new Set(["pictures", "picture", "films", "film", "entertainment", "studios", "studio", "distribution", "distributors", "corporation", "company", "productions", "the", "international", "motion", "home", "video", "releasing", "inc", "inc.", "ltd", "ltd."]);
  const words = (n) => n.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w));
  const pick = (f, studios) => {
    const studioWords = new Set(studios.flatMap(words));
    let best = null, bestScore = -Infinity, bestMatched = false;
    for (const s of f.st) {
      if (/^Q\d+$/.test(s.name) || STREAMING.test(s.name)) continue;
      const byStudio = words(s.name).some((w) => studioWords.has(w));
      const byCountry = s.countries.some((c) => f.origins.includes(c));
      let score = (byStudio ? 3 : 0) + (byCountry ? 2 : 0) + (s.preferred ? 2 : 0) + (s.format ? -1 : 0);
      if (s.jurs.some((j) => f.origins.includes(j))) score += 2;
      if (score > bestScore) (best = s.name), (bestScore = score), (bestMatched = byStudio || byCountry);
    }
    return best && bestMatched ? { name: best, all: [...new Set(f.st.map((s) => s.name))] } : null;
  };
  const studiosByImdb = new Map(lib.movies.map((m) => [m.imdb, m.studios ?? []]));
  const studiosByTmdb = new Map(lib.movies.map((m) => [m.tmdb, m.studios ?? []]));
  const byImdb = {}, byTmdb = {};
  for (const [id, f] of Object.entries(raw.imdb)) { const p = pick(f, studiosByImdb.get(id) ?? []); if (p) byImdb[id] = p; }
  for (const [id, f] of Object.entries(raw.tmdb)) { const p = pick(f, studiosByTmdb.get(id) ?? []); if (p) byTmdb[id] = p; }
  writeFileSync(join(DATA, "distributors.json"), JSON.stringify({ syncedAt: new Date().toISOString(), byImdb, byTmdb }));
  console.log(`distributors: ${Object.keys(byImdb).length}/${imdbIds.length} library films, ${Object.keys(byTmdb).length}/${tmdbIds.length} others`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
