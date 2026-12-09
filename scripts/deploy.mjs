// Publish the built site (dist/, from `npm run build`) to the repo's gh-pages branch, which GitHub Pages serves
// (Settings → Pages → Deploy from a branch → gh-pages, / (root)). The branch holds only the latest build: each
// deploy replaces it with a single fresh commit, so the built files never pile up in history. main never
// contains them (dist/ is git-ignored).
// Usage: npm run deploy
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./db.mjs";

const DIST = join(ROOT, "dist");
if (!existsSync(join(DIST, "index.html"))) throw new Error("no dist/index.html: run npm run build first");
const git = (args, cwd = ROOT) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "inherit"] }).toString().trim();

const remote = git(["remote", "get-url", "origin"]);
const source = git(["rev-parse", "--short", "HEAD"]);
writeFileSync(join(DIST, ".nojekyll"), ""); // (serve the files as they are, without Jekyll)
// The branch's own .gitignore: the same as main's. Without it, checking gh-pages out shows data/, site/, .env and
// node_modules/ as untracked files (main's .gitignore isn't on this branch), and discarding them deletes them.
writeFileSync(join(DIST, ".gitignore"), readFileSync(join(ROOT, ".gitignore")));

// a throwaway repository inside dist/, one commit, force-pushed over the branch
rmSync(join(DIST, ".git"), { recursive: true, force: true });
git(["init", "-q", "-b", "gh-pages"], DIST);
git(["add", "-A"], DIST);
git(["commit", "-q", "-m", `Deploy ${source}`], DIST);
git(["push", "-f", "-q", remote, "gh-pages"], DIST);
rmSync(join(DIST, ".git"), { recursive: true, force: true });
console.log(`deploy: ${source} pushed to gh-pages`);
