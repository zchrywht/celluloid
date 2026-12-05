import { defineConfig } from "vite";

// site/ holds what the browser loads: each corpus's JSON, packed from data/ by scripts/pack.mjs (run before dev
// and build). data/ itself, with the full files and every TMDB cache, is never served.
export default defineConfig({
  publicDir: "site",
});
