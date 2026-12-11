// Antimony: graphs of the people who make films, and the films that join them. Where it starts: loading the library
// index and showing the first graph. The parts:
//   library  the index as one graph; films, people, studios and franchises looked up in it
//   model    who each graph shows (ranked, picked per role) and the graph built from those picks
//   layout   films placed along x by date, solved along y by a small physics simulation
//   draw     lines, films, names and titles, highlights;  zones: the studio shapes behind them
//   view     hit testing, zoom and fit, pointer and touch;  panel: the card beside the graph
//   nav      the trail of recent graphs (in the URL) and search;  controls: the sidebar and hints
//   base     helpers, settings, canvas, colors and fonts, and the state the parts share (S)
import * as d3 from "d3";
import { type Index, type IsoCenter, ROLES } from "./graph";
import { $, canvas, readFonts, S } from "./base";
import { requestDraw } from "./draw";
import { readColors, resize, zoom } from "./view";
import { panelBody, previewing, showDetails } from "./panel";
import { isoCenter } from "./nav";
import { bindControls, restore, restoreSelection } from "./controls";
import { corpusName, DB, getData, loadCardData, loadIndex } from "./library";
import { isoGraph, isoKey, isWire, nextPick, picks, picksFor, starTarget } from "./model";
import { MOBILE } from "./device";
// ---------- boot ----------
/** The stylesheet, once applied: the colors and fonts are read from it. (Chrome on a computer runs this script
 *  only after it's in; Safari, and every browser on an iPhone, may run it first, which left every color empty: the
 *  graph drawn black on black. Its link can even claim to be loaded by then, so this checks for the colors
 *  themselves, every frame, and gives up waiting once the page has loaded.) */
function stylesReady(): Promise<void> {
  const applied = () => !!getComputedStyle(document.documentElement).getPropertyValue("--c-bg").trim();
  if (applied()) return Promise.resolve();
  return new Promise((done) => {
    const tick = () => (applied() ? done() : requestAnimationFrame(tick));
    window.addEventListener("load", () => done(), { once: true });
    tick();
  });
}
async function init() {
  performance.mark("load-start");
  await stylesReady();
  restore();
  readColors();
  // (the phone's note to turn it sideways: closed for the rest of the visit)
  if (sessionStorage.getItem("rotateDismissed")) document.documentElement.classList.add("rotate-dismissed");
  document.getElementById("rotateClose")?.addEventListener("click", () => {
    document.documentElement.classList.add("rotate-dismissed");
    sessionStorage.setItem("rotateDismissed", "1");
  });
  readFonts();
  // (the canvas measures labels in these faces: redraw once they've arrived)
  document.fonts.ready.then(() => {
    S.labelPlan = null;
    S.relabel = true;
    requestDraw();
  });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", readColors);
  try {
    // the library index (scripts/index.mjs): everything the graphs need, in one file. What only the card shows
    // (imdb, posters, people, studios) follows once the graph is up.
    // (a phone's: fewer roles, no zones; see scripts/index.mjs)
    const file = MOBILE ? "index-lite" : "index";
    const ix: Index | null = await getData(file);
    if (!ix) throw new Error(`no ${DB}/${file}.json`);
    loadIndex(ix);
    performance.mark("data-ready");
  } catch (e) {
    console.error(e); // (don't swallow it: a failure here leaves the page without a graph or working controls)
    $<HTMLInputElement>("q").placeholder = `Couldn’t load the library`;
    return;
  }
  if (corpusName) document.title = `Antimony · ${corpusName}`;
  bindControls();
  resize();
  d3.select(canvas).call(zoom).on("dblclick.zoom", null);
  restoreSelection();
  performance.mark("graph-ready");
  new ResizeObserver(resize).observe(canvas);
  loadCard();
}

/** The files only the card reads, fetched after the graph is drawn; the card is redrawn once they're in. */
async function loadCard() {
  await loadCardData();
  if (previewing !== null) return;
  const top = panelBody.scrollTop;
  showDetails(isoCenter());
  panelBody.scrollTop = top;
}
init();

// ---------- dev: the refactor's safety net (scripts/snapshot.mjs) ----------
// For each subject, as its graph starts: who's picked in each role (in order), its films and people, and in each
// role whom + would bring in next and how many ★ would add. Compared before and after a change, so a refactor
// that should leave the graphs alone can be shown to. Not in the built site.
if (import.meta.env.DEV) {
  const w = window as unknown as Record<string, unknown>;
  w.__timings = () => {
    const at = (name: string) => performance.getEntriesByName(name)[0]?.startTime ?? NaN;
    return { data: at("data-ready") - at("load-start"), graph: at("graph-ready") - at("data-ready"), total: at("graph-ready") - at("load-start") };
  };
  w.__snapshot = (subjects: IsoCenter[]) => {
    const out: Record<string, unknown> = {};
    for (const c of subjects) {
      const key = isoKey(c);
      picksFor.delete(key);
      const g = isoGraph(c);
      if (!g) {
        out[key] = null;
        continue;
      }
      const p = picks(c);
      out[key] = {
        picks: Object.fromEntries(ROLES.map((k) => [k, [...p.by.get(k)!]])),
        films: g.nodes.map((n) => n.m.id).sort(),
        people: g.lines.filter((l) => !isWire(l)).map((l) => `${l.key}:${l.kind}`).sort(),
        next: Object.fromEntries(ROLES.map((k) => [k, nextPick(c, k, g)?.cand.l.key ?? null])),
        star: Object.fromEntries(ROLES.map((k) => [k, starTarget(c, k, g)?.add ?? null])),
      };
      picksFor.delete(key);
    }
    return JSON.stringify(out);
  };
}
