import { defineConfig } from "vite";

// site/ holds what the browser loads: each corpus's JSON, packed from data/ by scripts/pack.mjs (run before dev
// and build). data/ itself, with the full files and every TMDB cache, is never served.
// The corpus the app opens without ?db=: the built site ships only Blank Check (see the build scripts in
// package.json); in development every corpus is packed and the Jellyfin library is the default.
export const BUILD_DB = "blankcheck";
export default defineConfig(({ command }) => ({
  publicDir: "site",
  base: "./", // (relative links: the built site works from any folder, e.g. GitHub Pages' /celluloid/)
  define: { __DEFAULT_DB__: JSON.stringify(command === "build" ? BUILD_DB : "jellyfin") },
}));
