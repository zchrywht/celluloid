// What every script that talks to TMDB shares: the key, a fetch that retries (timeouts, rate limits, server
// errors), and the per-film caches several scripts read: credits (data/tmdb/<id>.json) and details
// (data/tmdb-movie/<id>.json).
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ROOT, DATA } from "./db.mjs";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The TMDB key (a v3 API key, or a v4 read-access token) from TMDB_API_KEY or celluloid.env; null if none. */
export function tmdbKey() {
  if (process.env.TMDB_API_KEY) return process.env.TMDB_API_KEY.trim();
  const envPath = join(ROOT, "celluloid.env");
  if (existsSync(envPath))
    for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*(TMDB_API_KEY|TMDB_TOKEN|TMDB)\s*[:=]\s*(.+?)\s*$/);
      if (m) return m[2];
    }
  return null;
}

/**
 * GET a JSON document, retrying on network errors, 429 and 5xx (up to 6 tries); null for a 404. `label` names it in
 * errors (never the URL itself, which may hold the key).
 */
export async function getJson(url, headers = {}, label = String(url).replace(/api_key=[^&]+/, "api_key=…")) {
  for (let attempt = 0; attempt < 6; attempt++) {
    let res;
    try {
      res = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
    } catch {
      await sleep(2000);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      await sleep((+res.headers.get("retry-after") || 2) * 1000);
      continue;
    }
    if (res.status === 401) throw new Error(`rejected the API key (401) for ${label}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`${res.status} for ${label}`);
    return res.json();
  }
  throw new Error(`kept failing: ${label}`);
}

let auth = null;
/** A TMDB API call: `path` like "/movie/603", `params` its query. */
export function tmdb(path, params = {}) {
  if (!auth) {
    const key = tmdbKey();
    if (!key) throw new Error("No TMDB_API_KEY in environment or celluloid.env");
    auth = { key, bearer: key.startsWith("eyJ") }; // (v4 read-access tokens are JWTs)
  }
  const u = new URL(`https://api.themoviedb.org/3${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  if (!auth.bearer) u.searchParams.set("api_key", auth.key);
  return getJson(u, auth.bearer ? { Authorization: `Bearer ${auth.key}` } : {}, `TMDB ${path}`);
}

/** TMDB crew jobs -> the person types used in movies.json. */
export const JOBS = {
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

/** A film's full credits, compact (cached in data/tmdb/; null if TMDB has no such film). */
export async function credits(id) {
  const dir = join(DATA, "tmdb");
  const file = join(dir, `${id}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const d = await tmdb(`/movie/${id}/credits`);
  if (!d) return null;
  const slim = {
    crew: d.crew.map((c) => ({ id: c.id, name: c.name, job: c.job, department: c.department })),
    cast: d.cast.map((c) => ({ id: c.id, name: c.name, character: c.character, order: c.order })),
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(slim));
  return slim;
}

/** The US certification (PG, R...) from TMDB's release dates: the theatrical release's, else any; null if none. */
function usCert(results = []) {
  const us = (results.find((r) => r.iso_3166_1 === "US")?.release_dates ?? []).filter((r) => r.certification?.trim() && r.certification.trim() !== "NR");
  return (us.find((r) => r.type === 3) ?? us.find((r) => r.type === 2) ?? us[0])?.certification.trim() ?? null;
}

/** A film's details (runtime, genres, companies, poster...), cached in data/tmdb-movie/ (refetched if cached
 *  before posters were kept). */
export async function details(id) {
  const dir = join(DATA, "tmdb-movie");
  const file = join(dir, `${id}.json`);
  let cached = null;
  if (existsSync(file)) {
    cached = JSON.parse(readFileSync(file, "utf8"));
    if (cached && "cert" in cached) return cached;
  }
  const d = await tmdb(`/movie/${id}`, { append_to_response: "release_dates" });
  if (!d) return null;
  const slim = {
    ...(cached ?? {}),
    title: d.title, original_title: d.original_title, release_date: d.release_date, runtime: d.runtime,
    genres: (d.genres ?? []).map((g) => g.name), overview: d.overview, tagline: d.tagline, imdb_id: d.imdb_id,
    companies: (d.production_companies ?? []).map((c) => c.name), countries: (d.production_countries ?? []).map((c) => c.name),
    vote_count: d.vote_count, vote_average: d.vote_average,
    poster: d.poster_path || null,
    cert: usCert(d.release_dates?.results),
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(slim));
  return slim;
}
