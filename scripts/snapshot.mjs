// The refactor's safety net: opens the app (a running dev server) in headless Chrome, records a fixed set of
// subjects' graphs as they start (who's picked in each role, their films and people, whom + and ★ would bring in:
// see __snapshot at the end of src/main.ts) and how long loading took, and compares them with a saved baseline.
// Usage:
//   node scripts/snapshot.mjs save [--url http://localhost:5179/] [--cpu 6]   record the baseline (snapshots/)
//   node scripts/snapshot.mjs check [--url ...] [--cpu 6]                      compare with it
// --cpu slows Chrome's CPU down that many times (6: roughly a phone), for the timings.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "./db.mjs";

const [mode = "check"] = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !all[i - 1]?.startsWith("--"));
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
};
const URL_ = arg("url", "http://localhost:5179/");
const CPU = +arg("cpu", "1");
const CHROME = process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const DIR = join(ROOT, "snapshots");
const FILE = join(DIR, "graphs.json");

const SUBJECTS = [
  { type: "company", name: "Warner Bros." },
  { type: "company", name: "DreamWorks Pictures" },
  { type: "company", name: "Paramount Pictures" },
  { type: "company", name: "Pixar" },
  { type: "company", name: "Marvel Cinematic Universe" },
  { type: "company", name: "Dune" },
  { type: "company", name: "Friday the 13th" },
  { type: "line", key: "tmdb-4762" }, // Paul Thomas Anderson
  { type: "line", key: "tmdb-5602" }, // David Lynch
  { type: "line", key: "tmdb-14392" }, // Kathryn Bigelow
  { type: "line", key: "tmdb-488" }, // Steven Spielberg
  { type: "film", id: "bc-578" }, // Jaws
  { type: "film", id: "bc-1018" }, // Mulholland Drive
  { type: "film", id: "tmdb:2907" }, // The Addams Family
  { type: "film", id: "tmdb:634649" }, // Spider-Man: No Way Home
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = 9300 + Math.floor(Math.random() * 400);
const profile = mkdtempSync(join(tmpdir(), "snapshot-"));
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
let ws;
try {
  let tabs;
  for (let i = 0; i < 80 && !tabs; i++) {
    try {
      tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    } catch {
      await sleep(250);
    }
  }
  ws = new WebSocket(tabs.find((t) => t.type === "page").webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    pending.get(d.id)?.(d);
    pending.delete(d.id);
  };
  const send = (method, params = {}) => new Promise((r) => (pending.set(++id, r), ws.send(JSON.stringify({ id, method, params }))));
  const evaluate = async (expression) => {
    const r = (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result;
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  await send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 900, deviceScaleFactor: 1, mobile: false });
  if (CPU > 1) await send("Emulation.setCPUThrottlingRate", { rate: CPU });
  const u = new URL(URL_);
  u.searchParams.set("db", "blankcheck");
  u.hash = "iso=person=tmdb-4762";
  await send("Page.navigate", { url: u.href });
  // (ready once the first graph is up)
  for (let i = 0; i < 600; i++) {
    if (await evaluate(`performance.getEntriesByName("graph-ready").length > 0`).catch(() => false)) break;
    await sleep(250);
  }
  const timings = await evaluate("window.__timings()");
  console.log(`load: data ${timings.data.toFixed(0)} ms, first graph ${timings.graph.toFixed(0)} ms, total ${timings.total.toFixed(0)} ms${CPU > 1 ? ` (CPU ${CPU}x slower)` : ""}`);
  if (CPU > 1) await send("Emulation.setCPUThrottlingRate", { rate: 1 });
  const graphs = JSON.parse(await evaluate(`window.__snapshot(${JSON.stringify(SUBJECTS)})`));

  if (mode === "save") {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(FILE, JSON.stringify(graphs, null, 1));
    console.log(`saved ${Object.keys(graphs).length} graphs to ${FILE}`);
  } else {
    if (!existsSync(FILE)) throw new Error(`no baseline: run "node scripts/snapshot.mjs save" first`);
    const base = JSON.parse(readFileSync(FILE, "utf8"));
    let diffs = 0;
    for (const key of Object.keys(base)) {
      const a = base[key], b = graphs[key];
      if (JSON.stringify(a) === JSON.stringify(b)) continue;
      diffs++;
      console.log(`\n${key}: differs`);
      if (!a || !b) {
        console.log(`  ${a ? "now missing" : "now present"}`);
        continue;
      }
      for (const part of Object.keys(a)) {
        if (JSON.stringify(a[part]) === JSON.stringify(b[part])) continue;
        if (Array.isArray(a[part])) {
          const gone = a[part].filter((x) => !b[part].includes(x)), added = b[part].filter((x) => !a[part].includes(x));
          console.log(`  ${part}: ${gone.length} gone${gone.length ? ` (${gone.slice(0, 5).join(", ")}${gone.length > 5 ? ", …" : ""})` : ""}, ${added.length} added${added.length ? ` (${added.slice(0, 5).join(", ")}${added.length > 5 ? ", …" : ""})` : ""}`);
        } else
          for (const k of Object.keys(a[part]))
            if (JSON.stringify(a[part][k]) !== JSON.stringify(b[part][k])) console.log(`  ${part}.${k}: ${JSON.stringify(a[part][k])} -> ${JSON.stringify(b[part][k])}`);
      }
    }
    console.log(diffs ? `\n${diffs} of ${Object.keys(base).length} graphs differ` : `all ${Object.keys(base).length} graphs match`);
    process.exitCode = diffs ? 1 : 0;
  }
} finally {
  ws?.close();
  chrome.kill();
  await sleep(500);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
