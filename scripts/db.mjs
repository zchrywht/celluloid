// Which corpus (film database) a script works on, and where things live.
//
// Each corpus has its own folder, data/<name>/, holding:
//   movies.json        the films (the app's "library"; see src/types.ts)
//   external.json      directors' other films, not in the corpus (scripts/tmdb-directors.mjs)
//   distributors.json  one distributor per film (scripts/distributors.mjs)
// Caches of TMDB answers are shared by every corpus: data/tmdb/, data/tmdb-person/, data/tmdb-movie/,
// data/tmdb-search/.
//
// Pick the corpus with --db <name> (or CELLULOID_DB); the default is "jellyfin". The app picks it with ?db=<name>.
import { join } from "node:path";
import { mkdirSync } from "node:fs";

export const ROOT = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
export const DATA = join(ROOT, "data"); // shared caches
const flag = process.argv.indexOf("--db");
export const DB = (flag >= 0 ? process.argv[flag + 1] : process.env.CELLULOID_DB) || "jellyfin";
if (!/^[a-z0-9_-]+$/i.test(DB)) throw new Error(`bad corpus name: ${DB}`);
export const DB_DIR = join(DATA, DB);
mkdirSync(DB_DIR, { recursive: true });

/** The corpus's id for a TMDB credit ({ id, name }): its TMDB id when the corpus keys people that way (or has that
 * person already), otherwise a corpus id with the same name (a Jellyfin person). Never matches two different TMDB
 * people by name (e.g. Tom Holland the actor and Tom Holland the director). `skip(p)` leaves people out of the
 * name lookup. */
export function personIds(movies, skip = () => false) {
  const known = new Set();
  const byName = new Map();
  for (const m of movies)
    for (const p of m.people) {
      known.add(p.id);
      if (!skip(p) && !String(p.id).startsWith("tmdb-") && !byName.has(p.name)) byName.set(p.name, p.id);
    }
  return (c) => {
    const t = `tmdb-${c.id}`;
    return known.has(t) ? t : (byName.get(c.name) ?? t);
  };
}
