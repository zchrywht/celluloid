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
