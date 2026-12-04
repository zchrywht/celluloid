// Studio pages' details and logos, for every production company (by family, see src/companies.ts) with 5+ films
// in a corpus. Writes data/<db>/studios.json: { "<family, lowercase>": { name, tmdb, logo, founded, dissolved,
// founders, hq, country, parent, website, wiki, summary } }.
//
// Where it comes from:
//   TMDB: the company's id (from one of its films' credits, so the name can't match the wrong company), its logo
//     (transparent, loaded from TMDB's image CDN like the posters), headquarters, country, parent and website.
//   Wikidata (matched by TMDB company id, P11806): founded, dissolved, founders, and a logo when TMDB has none.
//   Wikipedia: the first paragraph of its English article.
// Answers are cached in data/tmdb-company/ (shared) and data/<db>/wikidata-studios.json (delete to refetch).
// Usage: node --experimental-strip-types scripts/studios.mjs [--db jellyfin]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ROOT, DATA, DB_DIR } from "./db.mjs";
import { companyFamily } from "../src/companies.ts";

const UA = "celluloid-film-explorer/0.1 (personal project)";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CACHE = join(DATA, "tmdb-company");
mkdirSync(CACHE, { recursive: true });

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

async function getJson(url, headers = {}) {
  for (let attempt = 0; attempt < 6; attempt++) {
    let res;
    try {
      res = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
    } catch {
      await sleep(2000);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      await sleep((+res.headers.get("retry-after") || 3) * 1000);
      continue;
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`${res.status} for ${url.replace(/api_key=[^&]+/, "api_key=…")}`);
    return res.json();
  }
  throw new Error(`kept failing: ${url.replace(/api_key=[^&]+/, "api_key=…")}`);
}
const tmdb = (path) =>
  getJson(`https://api.themoviedb.org/3${path}${bearer ? "" : `?api_key=${encodeURIComponent(key)}`}`, bearer ? { Authorization: `Bearer ${key}` } : {});

/** A cached TMDB answer (fetched once). */
async function cached(name, fetcher) {
  const file = join(CACHE, `${name}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const d = await fetcher();
  writeFileSync(file, JSON.stringify(d));
  return d;
}

// ---- which studios: production companies by family, with how many films, and a film for each credited name
const lib = JSON.parse(readFileSync(join(DB_DIR, "movies.json"), "utf8"));
const byTmdb = existsSync(join(DB_DIR, "companies.json")) ? JSON.parse(readFileSync(join(DB_DIR, "companies.json"), "utf8")) : {};
for (const m of lib.movies) if (m.tmdb && m.studios?.length) byTmdb[m.tmdb] = m.studios;
const fams = new Map(); // family lowercase -> { name, films, names: Map<raw, { n, film }> }
for (const [film, names] of Object.entries(byTmdb))
  for (const raw of new Set(names)) {
    const fam = companyFamily(raw);
    const k = fam.toLowerCase();
    const f = fams.get(k) ?? fams.set(k, { name: fam, films: new Set(), names: new Map() }).get(k);
    f.films.add(film);
    const r = f.names.get(raw) ?? f.names.set(raw, { n: 0, film }).get(raw);
    r.n++;
  }
const studios = [...fams.values()].filter((f) => f.films.size >= 5);
console.log(`${studios.length} studios with 5+ films`);

// ---- TMDB: the company id from a film's credits (its most-credited name), then the company itself
const out = {};
let i = 0, done = 0;
await Promise.all(
  Array.from({ length: 6 }, async () => {
    while (i < studios.length) {
      const s = studios[i++];
      const [raw, { film }] = [...s.names].sort((a, b) => b[1].n - a[1].n)[0];
      const movie = await cached(`movie-${film}`, async () => {
        const d = await tmdb(`/movie/${film}`);
        return { companies: (d?.production_companies ?? []).map((c) => ({ id: c.id, name: c.name })) };
      });
      const id = movie.companies.find((c) => c.name === raw)?.id;
      const c = id ? await cached(`company-${id}`, () => tmdb(`/company/${id}`)) : null;
      out[s.name.toLowerCase()] = {
        name: s.name,
        tmdb: id ?? null,
        logo: c?.logo_path ? `tmdb:${c.logo_path}` : null,
        hq: c?.headquarters || null,
        country: c?.origin_country || null,
        parent: c?.parent_company?.name || null,
        website: c?.homepage || null,
        summary: c?.description || null,
      };
      if (++done % 50 === 0 || done === studios.length) console.log(`tmdb ${done}/${studios.length}`);
    }
  }),
);

// ---- Wikidata, by TMDB company id
const WD_CACHE = join(DB_DIR, "wikidata-studios.json");
const wd = existsSync(WD_CACHE) ? JSON.parse(readFileSync(WD_CACHE, "utf8")) : {};
const want = Object.values(out).map((s) => s.tmdb).filter((id) => id && !(id in wd));
for (let at = 0; at < want.length; at += 150) {
  const ids = want.slice(at, at + 150);
  const query = `SELECT ?tmdb ?item ?founded ?dissolved ?founderLabel ?logo ?article WHERE {
    VALUES ?tmdb { ${ids.map((x) => `"${x}"`).join(" ")} }
    ?item wdt:P11806 ?tmdb .
    OPTIONAL { ?item wdt:P571 ?founded }
    OPTIONAL { ?item wdt:P576 ?dissolved }
    OPTIONAL { ?item wdt:P112 ?founder }
    OPTIONAL { ?item wdt:P154 ?logo }
    OPTIONAL { ?article schema:about ?item; schema:isPartOf <https://en.wikipedia.org/> }
    SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
  }`;
  const res = await fetch("https://query.wikidata.org/sparql", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/sparql-results+json", "User-Agent": UA },
    body: new URLSearchParams({ query }),
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) throw new Error(`Wikidata ${res.status}`);
  for (const id of ids) wd[id] = null; // (asked: none found unless filled below)
  for (const b of (await res.json()).results.bindings) {
    const id = b.tmdb.value;
    const e = (wd[id] ??= { founded: null, dissolved: null, founders: [], logo: null, article: null });
    e.founded ??= b.founded?.value?.slice(0, 5).replace(/^\+/, "").replace(/-$/, "") ?? null;
    e.dissolved ??= b.dissolved?.value?.slice(0, 5).replace(/^\+/, "").replace(/-$/, "") ?? null;
    if (b.founderLabel && !/^Q\d+$/.test(b.founderLabel.value) && !e.founders.includes(b.founderLabel.value)) e.founders.push(b.founderLabel.value);
    e.logo ??= b.logo ? decodeURIComponent(b.logo.value.split("/").pop()) : null;
    e.article ??= b.article ? decodeURIComponent(b.article.value.split("/wiki/").pop()) : null;
  }
  writeFileSync(WD_CACHE, JSON.stringify(wd));
  console.log(`wikidata ${Math.min(at + 150, want.length)}/${want.length}`);
  await sleep(1000);
}

// ---- Wikipedia: the article's first paragraph (cached with the Wikidata answers)
let w = 0;
for (const s of Object.values(out)) {
  const e = s.tmdb ? wd[s.tmdb] : null;
  if (!e) continue;
  s.founded = e.founded ? +e.founded : null;
  s.dissolved = e.dissolved ? +e.dissolved : null;
  s.founders = e.founders.slice(0, 4);
  if (!s.logo && e.logo) s.logo = `commons:${e.logo}`;
  if (e.article) {
    s.wiki = e.article;
    if (e.extract === undefined) {
      const d = await getJson(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(e.article)}`, { "User-Agent": UA });
      e.extract = d?.extract ?? null;
      if (++w % 25 === 0) writeFileSync(WD_CACHE, JSON.stringify(wd));
      await sleep(100);
    }
    if (e.extract) s.summary = e.extract; // (Wikipedia's is fuller and better kept than TMDB's)
  }
}
writeFileSync(WD_CACHE, JSON.stringify(wd));
writeFileSync(join(DB_DIR, "studios.json"), JSON.stringify(out));
const vals = Object.values(out);
console.log(
  `studios.json: ${vals.length} studios; ${vals.filter((s) => s.logo).length} with a logo, ${vals.filter((s) => s.wiki).length} with a Wikipedia article`,
);
