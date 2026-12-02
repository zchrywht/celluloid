import { defineConfig } from "vite";

// data/ (movies.json + posters/) is produced by scripts/sync.mjs and served at the site root.
export default defineConfig({
  publicDir: "data",
});
