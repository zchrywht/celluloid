// Build the "blankcheck" corpus: every film covered on the Blank Check podcast (main feed and the Special
// Features Patreon feed), from the fan wiki's "List of Films Covered on the Podcast", matched to TMDB for dates
// and full credits. Also lists the directors who've been in a March Madness bracket without winning, for
// tmdb-directors.mjs to add as "missing" filmographies.
//
// Writes data/blankcheck/movies.json and data/blankcheck/pinned-directors.json. Wiki pages are cached in
// data/blankcheck/source/ (pass --refresh to refetch); TMDB answers in the shared caches (see db.mjs).
// Then run:  node scripts/tmdb-directors.mjs --db blankcheck  and  node scripts/distributors.mjs --db blankcheck
// Usage: node scripts/blankcheck.mjs [--refresh]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
process.argv.push("--db", "blankcheck");
const { ROOT, DATA, DB_DIR } = await import("./db.mjs");

const WIKI = "https://blank-check.fandom.com/api.php";
const UA = "celluloid-film-explorer/0.1 (personal project)";
const SOURCE = join(DB_DIR, "source");
const REFRESH = process.argv.includes("--refresh");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (const d of ["tmdb", "tmdb-movie", "tmdb-search"]) mkdirSync(join(DATA, d), { recursive: true });
mkdirSync(SOURCE, { recursive: true });

// ---------- the wiki ----------
async function wikitext(page) {
  const file = join(SOURCE, `${page.replace(/\W+/g, "_")}.wiki`);
  if (!REFRESH && existsSync(file)) return readFileSync(file, "utf8");
  const url = `${WIKI}?action=parse&page=${encodeURIComponent(page)}&prop=wikitext&format=json&formatversion=2`;
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`wiki ${res.status} for ${page}`);
  const text = (await res.json()).parse.wikitext;
  writeFileSync(file, text);
  return text;
}

const clean = (c) =>
  c
    .replace(/<ref[^>]*\/>|<ref[^>]*>[\s\S]*?<\/ref>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, "$1")
    .replace(/'''?/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
/** A cell is "attributes | content" when the part before the first lone | (outside [[links]]) is attributes. */
function splitCell(c) {
  const masked = c.replace(/\[\[[^\]]*\]\]/g, (m) => "x".repeat(m.length));
  const i = masked.search(/\|(?!\|)/);
  if (i >= 0 && /(data-sort-value|rowspan|colspan|style|class)/i.test(c.slice(0, i))) return { attr: c.slice(0, i), text: c.slice(i + 1) };
  return { attr: "", text: c };
}
/** Rows of a wikitable (the first one after `from`), as raw cell strings, with rowspans filled in. */
function tableRows(wiki, from, ncol) {
  const start = wiki.indexOf("{|", wiki.indexOf(from));
  const body = wiki.slice(start, wiki.indexOf("\n|}", start));
  const span = new Array(ncol).fill(null);
  const rows = [];
  for (const r of body.split(/\n\|-[^\n]*/).slice(1)) {
    const cells = [];
    for (const line of r.split("\n")) {
      if (line.startsWith("|}") || line.startsWith("|+") || line.startsWith("!")) continue;
      if (line.startsWith("|")) cells.push(...line.slice(1).split("||"));
      else if (cells.length) cells[cells.length - 1] += "\n" + line; // a cell continued on the next line
    }
    if (!cells.length) continue;
    const row = new Array(ncol).fill("");
    let k = 0;
    for (let col = 0; col < ncol; col++) {
      if (span[col]?.left > 0) {
        row[col] = span[col].raw;
        span[col].left--;
        continue;
      }
      if (k >= cells.length) break;
      const raw = cells[k++];
      const rs = +(splitCell(raw).attr.match(/rowspan\s*=\s*"?(\d+)/i)?.[1] ?? 1);
      if (rs > 1) span[col] = { left: rs - 1, raw };
      row[col] = raw;
    }
    rows.push(row);
  }
  return rows;
}

// ---------- TMDB ----------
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
async function tmdb(path, params = {}) {
  const q = new URLSearchParams(params);
  if (!bearer) q.set("api_key", key);
  const url = `https://api.themoviedb.org/3${path}?${q}`;
  for (let attempt = 0; attempt < 6; attempt++) {
    let res;
    try {
      res = await fetch(url, { headers: bearer ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(30000) });
    } catch {
      await sleep(2000);
      continue;
    }
    if (res.status === 429) {
      await sleep((+res.headers.get("retry-after") || 2) * 1000);
      continue;
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`TMDB ${res.status} for ${path}`);
    return res.json();
  }
  throw new Error(`TMDB kept failing for ${path}`);
}
async function cached(dir, id, get) {
  const file = join(DATA, dir, `${String(id).replace(/[^\w.-]+/g, "_")}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const v = await get();
  writeFileSync(file, JSON.stringify(v));
  return v;
}
/**
 * The TMDB movie for a title and year. Tries the title as written, without any parenthetical ("A Star Is Born
 * (1976)", "The Cook (Buster Keaton Shorts)"), and without a trailing " 1". Accepts an exact title match within
 * 3 years (TMDB sometimes dates a film by a later release), else the best result within a year.
 */
// hand corrections, by wiki title: a TMDB id, or null for TV episodes and series TMDB has no film for
const OVERRIDES = {
  "Alien³": 8077, // the wiki dates it by the 2003 special edition
  "The Fantastic Four": 166424, // Josh Trank's, not the Doomed! documentary
  "The Mission(Amazing Stories)": null,
  "Make Me Laugh(Night Gallery)": null,
  "Twin Peaks (Season 1)": null,
  "Twin Peaks (Season 2)": null,
  "Twin Peaks: The Return": null,
  "Paranoia Agent": null,
};
async function findMovie(title, year) {
  if (title in OVERRIDES) {
    const id = OVERRIDES[title];
    if (id == null) return null;
    const d = await details(String(id));
    return d && { id, title: d.title, original_title: d.original_title, release_date: d.release_date };
  }
  if (!year) return null;
  const variants = [...new Set([title, title.replace(/\s*\([^)]*\)\s*/g, " ").trim(), title.replace(/\s+1$/, "")])].filter(Boolean);
  const yr = (r) => +(r.release_date || "0").slice(0, 4);
  const norm = (s) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  for (const q of variants) {
    const res = await cached("tmdb-search", `${q}__${year}`, () => tmdb("/search/movie", { query: q, include_adult: "false" }));
    const results = res?.results ?? [];
    const same = (r) => norm(r.title) === norm(q) || norm(r.original_title) === norm(q);
    const near = (d) => results.filter((r) => Math.abs(yr(r) - year) <= d);
    const hit = near(0).find(same) ?? near(1).find(same) ?? near(3).find(same) ?? near(0)[0] ?? near(1)[0];
    if (hit) return hit;
  }
  return null;
}
const details = (id) =>
  cached("tmdb-movie", id, async () => {
    const d = await tmdb(`/movie/${id}`);
    return d && {
      title: d.title, original_title: d.original_title, release_date: d.release_date, runtime: d.runtime,
      genres: (d.genres ?? []).map((g) => g.name), overview: d.overview, tagline: d.tagline, imdb_id: d.imdb_id,
      companies: (d.production_companies ?? []).map((c) => c.name), countries: (d.production_countries ?? []).map((c) => c.name),
      vote_count: d.vote_count, vote_average: d.vote_average,
    };
  });
// same slim format and cache as tmdb.mjs / tmdb-directors.mjs
const credits = (id) =>
  cached("tmdb", id, async () => {
    const d = await tmdb(`/movie/${id}/credits`);
    return d && {
      crew: d.crew.map((c) => ({ id: c.id, name: c.name, job: c.job, department: c.department })),
      cast: d.cast.map((c) => ({ id: c.id, name: c.name, character: c.character, order: c.order })),
    };
  });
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

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); }));
}

// ---------- main ----------
const filmsWiki = await wikitext("List of Films Covered on the Podcast");
const entries = [];
for (const row of tableRows(filmsWiki, "==All Films==", 6)) {
  const v = row.map((c) => clean(splitCell(c).text));
  const [title, ep, series] = v;
  const year = /^\d{4}$/.test(v[3]) ? +v[3] : null;
  const feed = /SF\d+/.test(ep) ? "Special Features" : /^\d/.test(ep) ? "Main feed" : null; // others: redirects, side podcasts
  if (!feed || !title || !year) continue;
  entries.push({ title, year, feed, series, ep });
}
console.log(`wiki: ${entries.length} covered films (${entries.filter((e) => e.feed === "Main feed").length} main feed)`);

const movies = new Map(); // tmdb id -> movie
const unmatched = [];
const renamed = []; // wiki title -> TMDB title, where they differ (worth a look for wrong matches)
let n = 0;
await pool(entries, 6, async (e) => {
  const hit = await findMovie(e.title, e.year);
  if (++n % 100 === 0) console.log(`  matched ${n}/${entries.length}`);
  if (!hit) return void unmatched.push(e);
  const id = String(hit.id);
  const nm = (s) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (nm(hit.title) !== nm(e.title) && nm(hit.original_title) !== nm(e.title)) renamed.push(`${e.title} (${e.year}) -> ${hit.title} (${(hit.release_date || "").slice(0, 4)}) [${id}]`);
  const prev = movies.get(id);
  if (prev) {
    // covered twice (both feeds, or a double feature): keep every tag
    for (const t of [e.feed, e.series]) if (t && !prev.tags.includes(t)) prev.tags.push(t);
    return;
  }
  const [d, c] = await Promise.all([details(id), credits(id)]);
  if (!d) return void unmatched.push(e);
  const people = [];
  const seen = new Set();
  const add = (p, type) => {
    const pid = `tmdb-${p.id}`;
    if (seen.has(type + pid)) return;
    seen.add(type + pid);
    people.push({ id: pid, name: p.name, type, ...(p.character ? { role: p.character } : {}) });
  };
  for (const x of c?.crew ?? []) {
    if (JOBS[x.job]) add(x, JOBS[x.job]);
    else if (x.department === "Writing") add(x, "Writer");
  }
  for (const x of [...(c?.cast ?? [])].sort((a, b) => a.order - b.order).slice(0, 60)) add(x, "Actor");
  movies.set(id, {
    id: `bc-${id}`,
    title: d.title,
    originalTitle: d.original_title !== d.title ? d.original_title : null,
    year: d.release_date ? +d.release_date.slice(0, 4) : e.year,
    premiere: d.release_date || null,
    runtimeMin: d.runtime || null,
    rating: null,
    community: d.vote_average || null,
    critic: null,
    genres: d.genres,
    tags: [e.feed, ...(e.series ? [e.series] : [])],
    countries: d.countries,
    studios: d.companies,
    people,
    overview: d.overview || null,
    tagline: d.tagline || null,
    imdb: d.imdb_id || null,
    tmdb: id,
    hasPoster: false,
    // everything covered on the show counts as "watched"
    user: { played: true, playCount: 1, lastPlayed: null, favorite: false, progress: null },
  });
});

writeFileSync(
  join(DB_DIR, "movies.json"),
  JSON.stringify({ syncedAt: new Date().toISOString(), server: "", name: "Blank Check", words: { watched: "Covered", missing: "Not covered" }, count: movies.size, movies: [...movies.values()] }),
);
console.log(`movies.json: ${movies.size} films`);
writeFileSync(join(DB_DIR, "matches-to-check.txt"), renamed.sort().join("\n") + "\n");
console.log(`${renamed.length} matched under a different title: see data/blankcheck/matches-to-check.txt`);
if (unmatched.length) console.log(`no TMDB match for ${unmatched.length}: ${unmatched.map((e) => `${e.title} (${e.year})`).join("; ")}`);

// ---------- March Madness: directors who've been in a bracket but never won ----------
const mm = await wikitext("March Madness");
const losers = [];
for (const row of tableRows(mm, "===Statistics===", 11)) {
  const name = clean(splitCell(row[0]).text);
  const years = row.slice(1, 10).join(" ");
  if (!name || /🏆/.test(years)) continue;
  if (!/☑️|2️⃣|8️⃣|4️⃣|🥈/.test(years)) continue; // never in a bracket
  losers.push(name);
}
// bracket entries are sometimes eras or teams: "Alfred Hitchcock (1929-1941)", "The Archers (Powell & Pressburger)"
const FIX = { "Abbas Kiarastomi": ["Abbas Kiarostami"], "The Archers": ["Michael Powell", "Emeric Pressburger"] };
const names = [...new Set(losers.flatMap((n) => {
  const base = n.replace(/\s*\([^)]*\)\s*/g, " ").trim();
  return FIX[base] ?? FIX[n] ?? [base];
}))];
const pinned = [];
await pool(names, 6, async (name) => {
  const res = await cached("tmdb-search", `person__${name}`, () => tmdb("/search/person", { query: name }));
  const r = res?.results ?? [];
  const hit = r.find((p) => p.known_for_department === "Directing") ?? r[0];
  if (hit && !pinned.some((p) => p.tmdbId === String(hit.id))) pinned.push({ name, tmdbId: String(hit.id) });
  else console.log(`  no TMDB person for ${name}`);
});
writeFileSync(join(DB_DIR, "pinned-directors.json"), JSON.stringify(pinned.sort((a, b) => a.name.localeCompare(b.name)), null, 1));
console.log(`pinned-directors.json: ${pinned.length} March Madness directors who haven't won`);
