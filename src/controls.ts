// The sidebar and hints: role rows (− + ★), the studio and franchise menus, Random, and the hint line.
import tips from "./tooltips.json";
import { type FilmNode, type IsoCenter, type Kind, LITE_ROLES, type Line, ROLE_LABEL, ROLE_TYPE, ROLES } from "./graph";
import { MOBILE } from "./device";
import { $, allPinned, colors, esc, heldPeople, peopleOn, S, sameTarget, settings, type Target, togglePin } from "./base";
import { startSimulation } from "./layout";
import { cancelHover, hasRole, requestDraw, tagColor } from "./draw";
import { fitAll, resetFitMargins } from "./view";
import { select, showDetails, strip } from "./panel";
import { bindHistory, dropdown, emptyGraph, goCompany, isoCenter, isoExists, isolateCenter, isolateIso, parseHash, RECENT, showLevel, toIso } from "./nav";
import { companyFilms, companyNames, filmNode, franchiseList, isFranchise, library, personLine, studioLabel } from "./library";
import { isoGraph, isoKey, isShown, isWire, linkCount, MAIN_ROLES, MAX_PEOPLE, nextPick, picks, picksChanged, picksFor, pool, ranking, roomFor, setShownRoles, sortPicks, starTarget } from "./model";
// ---------- controls ----------
/** Debug: ?set=repulsion:100,straightness:20 overrides numeric settings for this page load. */
export function restore() {
  for (const pair of (new URLSearchParams(location.search).get("set") ?? "").split(",")) {
    const [k, v] = pair.split(":");
    if (k in settings && typeof (settings as Record<string, unknown>)[k] === "number" && !Number.isNaN(+v))
      (settings as Record<string, unknown>)[k] = +v;
  }
}

/** Go to a person's graph. */
export function goPerson(key: string) {
  if (personLine(key)) isolateIso({ type: "line", key });
}

const hasData = new Map<Kind, boolean>();
/** A role as a lowercase noun, plural unless n is 1. */
function roleNoun(k: Kind, n: number): string {
  const w = ROLE_LABEL[k].toLowerCase();
  return n === 1 ? w : w + "s";
}


export function updateRoleCounts() {
  // Reset: grayed while there's nothing to undo (the automatic picks; on a phone, every role on)
  const rc = isoCenter();
  ($("reset") as HTMLButtonElement).disabled = !rc || (MOBILE ? ROWS.every(isShown) : !picksChanged(rc));
  // the studio box: the studio whose view this is (with its film count), else how many are in its menu
  const co = document.getElementById("companyCount"), coLabel = document.getElementById("companyLabel");
  if (co && coLabel && library) {
    const c = isoCenter();
    const cur = c?.type === "company" && !isFranchise(c.name) ? companyNames().find((x) => x.name === c.name) : undefined;
    // (the one showing: "Studio:" underlined before its name)
    coLabel.innerHTML = cur ? `<span class="kind-pre">Studio:</span> ${esc(cur.name)}` : "Studio";
    co.textContent = String(cur ? cur.count : companyNames().filter((x) => x.listed).length);
  }
  // the franchise box likewise
  const fr = document.getElementById("franchiseCount"), frLabel = document.getElementById("franchiseLabel");
  if (fr && frLabel && library) {
    const c = isoCenter();
    const all = franchiseList();
    const cur = c?.type === "company" ? all.find((x) => x.name === c.name) : undefined;
    frLabel.innerHTML = cur ? `<span class="kind-pre">Franchise:</span> ${esc(cur.name)}` : "Franchise";
    fr.textContent = String(cur ? cur.count : all.length);
  }
  // each role's count is about the current view: for a role that's on, how many of its people have a line here;
  // for one that's off, how many people switching it on would add, as "+N" (see wouldAdd)
  for (const k of ROWS) {
    if (MOBILE) {
      // (a phone's switch: on or off, and how many of its people the graph has)
      const el = document.querySelector<HTMLElement>(`[data-count="${k}"]`)!;
      el.textContent = String(S.graph.lines.filter((l) => hasRole(l, k)).length);
      el.closest(".role-row")!.setAttribute("aria-pressed", String(isShown(k)));
      continue;
    }
    if (!hasData.has(k)) hasData.set(k, library.nodes.some((n) => !n.m.external && n.m.people.some((p) => p.type === ROLE_TYPE[k])));
    const el = document.querySelector<HTMLElement>(`[data-count="${k}"]`)!;
    el.classList.toggle("nodata", !hasData.get(k));
    if (!hasData.get(k)) {
      el.textContent = "no data";
      continue;
    }
    const row = el.closest<HTMLElement>(".role-row")!;
    const btn = (act: string) => row.querySelector<HTMLButtonElement>(`[data-act="${act}"]`)!;
    const n = S.graph.lines.filter((l) => hasRole(l, k)).length;
    el.textContent = String(n);
    const c = isoCenter();
    if (!c) {
      // (no graph: nothing to add or take away)
      row.setAttribute("aria-pressed", "false");
      for (const act of ["less", "more", "star"]) btn(act).disabled = true;
      btn("less").textContent = "−";
      btn("more").textContent = "+";
      btn("less").classList.remove("ext");
      btn("more").classList.remove("ext");
      btn("star").setAttribute("aria-pressed", "false");
      btn("star").classList.remove("can");
      continue;
    }
    const p = picks(c);
    // (each button with how many connections, films in the graph, it would take away or bring: see heldLinks, pool)
    const last = lastPick(c, k), next = nextPick(c, k, S.graph);
    btn("less").disabled = !last;
    // (films of the graph's own while there are any, else unlabeled ones, grayed: see linkCount)
    const lc = last ? linkCount(c, last.key, S.graph) : null, nc = next ? linkCount(c, next.cand.l.key, S.graph, next.cand) : null;
    // (grayed: nobody in it in the graph, and the next would add no connection to the graph's own films either)
    row.setAttribute("aria-pressed", String(n > 0 || (pool(c, k, S.graph)[0]?.own ?? 0) > 0));
    btn("less").textContent = lc ? `−${lc.n}` : "−";
    btn("less").classList.toggle("ext", !!lc?.ext);
    const room = roomFor(c);
    btn("more").disabled = !next || room <= 0;
    btn("more").textContent = nc ? `+${nc.n}` : "+";
    btn("more").classList.toggle("ext", !!nc?.ext);
    const st = starTarget(c, k, S.graph);
    btn("star").disabled = !st || st.add > room;
    btn("star").classList.toggle("can", !!st && st.add <= room);
  }
  if (sideHover) updateSideHint(); // (the counts in it too)
}

/** Show the current graph again after its picks changed (see picks): everyone else stays where they are. */
function repick() {
  const c = isoCenter();
  if (!c) return;
  const prevY = new Map(S.graph.nodes.map((n) => [n.m.id, n.y]));
  const heldKeys = S.held.map((t) => (t.type === "film" ? t.n.m.id : t.line.key));
  S.graph = isoGraph(c) || emptyGraph();
  cancelHover();
  select(
    heldKeys.flatMap((k): Target[] => {
      const again = S.graph.byFilm.get(k) ?? S.graph.byPerson.get(k);
      return !again ? [] : "m" in again ? [{ type: "film", n: again }] : [{ type: "line", line: again }];
    }),
    false,
  );
  startSimulation(prevY);
  updateRoleCounts();
  showDetails(c);
}

/** A role's least connected pick (whom − would take out), if any. */
function lastPick(c: IsoCenter, k: Kind): Line | null {
  const keys = sortPicks(c, [...picks(c).by.get(k)!], S.graph);
  const key = keys[keys.length - 1];
  return key ? (library.byPerson.get(key) ?? null) : null;
}

/** The roles the sidebar has a row for: on a phone, only those in its index. */
const ROWS = MOBILE ? LITE_ROLES : ROLES;
function buildRoleRows() {
  // a stack of name tags, one per role, each with − its count + and ★ (see picks); on a phone, each just switches
  // its role on or off (all on to start), with how many of them the graph has
  const stack = $("roleRows");
  if (MOBILE) {
    setShownRoles(new Set(LITE_ROLES));
    stack.innerHTML = ROWS.map(
      (k) => `<button type="button" class="role-btn tag ctl-tag role-row role-switch" data-role="${k}" aria-pressed="true" style="--line-c:${colors[k]};--tag:${tagColor(colors[k])}">
        <span class="label">${ROLE_LABEL[k].replace(/ (designer|supervisor)$/i, "")}</span><span class="num" data-count="${k}"></span>
      </button>`,
    ).join("");
    stack.addEventListener("click", (e) => {
      const k = (e.target as HTMLElement).closest<HTMLElement>("[data-role]")?.dataset.role as Kind | undefined;
      if (!k) return;
      const on = new Set(ROWS.filter(isShown));
      if (on.has(k)) {
        if (on.size === 1) return; // (one role at least)
        on.delete(k);
      } else on.add(k);
      setShownRoles(on);
      repick();
    });
    return;
  }
  stack.innerHTML = ROLES.map(
    // each a name tag like the graph's: outlined in the role's line color, lettered in its readable shade
    (k) => `<div class="role-btn tag ctl-tag role-row" data-role="${k}" aria-pressed="true" style="--line-c:${colors[k]};--tag:${tagColor(colors[k])}">
      <span class="label" data-act="toggle">${ROLE_LABEL[k].replace(/ (designer|supervisor)$/i, "")}</span>
      <span class="stepper">
        <button type="button" data-act="less" aria-label="One ${ROLE_LABEL[k].toLowerCase()} fewer">−</button>
        <span class="end num" data-count="${k}"></span>
        <button type="button" data-act="more" aria-label="One ${ROLE_LABEL[k].toLowerCase()} more">+</button>
        <button type="button" data-act="star" class="star" aria-label="Add ${ROLE_LABEL[k].toLowerCase()}s until they join the separate pieces of the graph they can">★</button>
      </span>
    </div>`,
  ).join("");

  // hovering a role highlights all its lines
  stack.addEventListener("pointerover", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-role]");
    const k = b && S.graph.lines.some((l) => hasRole(l, b.dataset.role as Kind)) ? (b.dataset.role as Kind) : null;
    if (k !== S.roleHover) {
      S.roleHover = k;
      requestDraw();
    }
  });
  stack.addEventListener("pointerleave", () => {
    S.roleHover = null;
    requestDraw();
  });
  stack.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-role]");
    if (!b) return;
    const k = b.dataset.role as Kind;
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    const c = isoCenter();
    if (!c) return;
    const p = picks(c);
    const mine = p.by.get(k)!;
    if (act === "less") {
      const l = lastPick(c, k);
      if (!l) return;
      mine.splice(mine.indexOf(l.key), 1);
      p.prev.delete(k);
    } else if (act === "more") {
      const next = nextPick(c, k, S.graph);
      if (!next || roomFor(c) <= 0) return;
      mine.push(next.cand.l.key);
      p.prev.delete(k);
    } else if (act === "star") {
      // (as many +'s as it takes to join the fragments it can, see starTarget)
      const st = starTarget(c, k, S.graph);
      if (!st || st.add > roomFor(c)) return;
      mine.push(...pool(c, k, S.graph).slice(0, st.add).map((x) => x.l.key));
      p.prev.delete(k);
    } else if (act === "toggle") {
      // the name: empties the role, or brings back who was in it (or, never having had anyone, one person)
      if (mine.length) {
        p.prev.set(k, [...mine]);
        mine.length = 0;
      } else if (p.prev.get(k)?.length) {
        if (roomFor(c) <= 0) return;
        mine.push(...p.prev.get(k)!.slice(0, roomFor(c)));
        p.prev.delete(k);
      } else {
        const next = nextPick(c, k, S.graph);
        if (!next || roomFor(c) <= 0) return;
        mine.push(next.cand.l.key);
      }
    } else return;
    S.roleHover = mine.length ? k : null;
    repick();
  });
}

/** The hints (messages in tooltips.json), lettered in the name tags' mono; whatever they name looks as it does
 *  elsewhere: a person in their name tag, "film(s)" on a film's title label, a role underlined like the Random
 *  button's choice, a studio or franchise inverted like its picker. */
const fillHint = (tpl: string, vars: Record<string, string>) =>
  esc(tpl)
    .replace(/(?<!\{)\b(films?)\b(?!\})/gi, '<span class="hint-film">$1</span>') // (not a {film} placeholder)
    // ("Studio" and "Franchise" underlined, like the roles they stand beside)
    .replace(/\b(Studio|Franchise)\b/g, '<span class="hint-pick">$1</span>')
    // ("the {name}" when the name starts with "The" itself: just the name, "The Addams Family franchise")
    .replace(/\bthe \{(\w+)\}/gi, (m, k: string) => (/^the\s/i.test((vars[k] ?? "").replace(/<[^>]*>/g, "")) ? `{${k}}` : m))
    // ("{role}s": the plural, when there's one, so it's underlined whole)
    .replace(/\{(\w+)\}(s?)/g, (_, k: string, s: string) => (s && vars[k + "s"] !== undefined ? vars[k + "s"] : (vars[k] ?? "") + s))
    .replace(/\n/g, "<br>")
    // (a name ending in a period, "Warner Bros.", ends the sentence too: not "Bros..")
    .replace(/\.(<\/span>)\./g, ".$1")
    // (punctuation stays on the line of the tag or label before it: never a comma starting a line)
    .replace(/(<span class="(?:tag hint-tag|hint-studio|hint-film|hint-pick)"[^>]*>[^<]*<\/span>)([,.;:!?]|'s)/g, '<span class="nw">$1$2</span>');
const hintPerson = (l: Line) =>
  `<span class="tag hint-tag" style="--line-c:${colors[l.kind]};--tag:${tagColor(colors[l.kind])}">${esc(l.name)}</span>`;
const hintStudio = (name: string) => `<span class="hint-studio">${esc(name)}</span>`;
const hintRole = (label: string) => `<span class="hint-pick">${esc(label)}</span>`;
/** The watched and unwatched icons. */
const hintIcons = {
  get watched() {
    return `<span class="status-icon">${strip("seen")}</span>`;
  },
  get unwatched() {
    return `<span class="status-icon">${strip("unseen")}</span>`;
  },
};
/** People by name: "A, B and C". */
const hintNames = (ls: Line[]) => {
  const each = ls.map(hintPerson);
  return each.length > 1 ? `${each.slice(0, -1).join(", ")} and ${each[each.length - 1]}` : (each[0] ?? "");
};
/** People with their roles: "Director A, Actor B and Writer C". */
const hintPeople = (ls: Line[]) => {
  // each role once, plural for more than one: "Director A, Actors B and C, and Writer D"
  const byRole = new Map<Kind, Line[]>();
  for (const l of ls) byRole.set(l.kind, [...(byRole.get(l.kind) ?? []), l]);
  const and = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}` : (xs[0] ?? ""));
  const groups = [...byRole].map(([k, g]) => `${hintRole(ROLE_LABEL[k] + (g.length > 1 ? "s" : ""))} ${and(g.map(hintPerson))}`);
  // (a comma before the last group when a group already has its own "and": "Actors B and C, and Director A")
  if (groups.length > 1 && [...byRole.values()].some((g) => g.length > 1)) return `${groups.slice(0, -1).join(", ")}, and ${groups[groups.length - 1]}`;
  return and(groups);
};

/** Everyone isolated (held people, and everyone on a held film). */
const isolatedPeople = () => [...new Set(heldPeople().flatMap((t) => (t.type === "line" ? [t.line] : [])))];
/** Whom clicking this would add to the isolation. */
const hoverAdds = (t: Target) => (t.type === "line" ? [t.line] : peopleOn(t.n)).filter((l) => !isolatedPeople().includes(l));
/** The graph's films with these people (isolated), in one sentence with the graph's subject: on a person's graph
 *  them first ("Films with Director A and Actor B"), a film's or a studio's or franchise's named before them. */
function isolationHint(iso: Line[]) {
  const c = isoCenter();
  const v = { ...hintIcons, ...subjectVars(c) };
  const line = c?.type === "line" ? personLine(c.key) : undefined;
  if (line) return fillHint(tips.isolated, { ...v, isolated: hintPeople([line, ...iso.filter((l) => l.key !== line.key)]) });
  if (c?.type === "film") return fillHint(tips.isolatedFilm, { ...v, isolated: hintPeople(iso) });
  if (c?.type === "company") return fillHint(isFranchise(c.name) ? tips.isolatedFranchise : tips.isolatedStudio, { ...v, isolated: hintPeople(iso) });
  return fillHint(tips.isolated, { ...v, isolated: hintPeople(iso) });
}

/** The graph's subject, for the messages: {subjectPerson} and {subjectRole}, {subjectFilm}, {studio} or {franchise}. */
function subjectVars(c: IsoCenter | null): Record<string, string> {
  if (c?.type === "line") {
    const l = personLine(c.key);
    return l ? { subjectPerson: hintPerson(l), subjectRole: hintRole(ROLE_LABEL[l.kind]) } : {};
  }
  if (c?.type === "film") {
    const n = filmNode(c.id);
    return n ? { subjectFilm: hintFilm(n.m.title) } : {};
  }
  if (c?.type === "company") return isFranchise(c.name) ? { franchise: hintStudio(c.name) } : { studio: hintStudio(studioLabel(c.name)) };
  return {};
}
const hintFilm = (title: string) => `<span class="hint-film">${esc(title)}</span>`;
/** The messages for the input in use: a touch screen's (tips.touch) in place of the mouse's. */
const hoverTips = () => (S.touchInput ? { ...tips.hover, ...tips.touch.hover } : tips.hover);
const sideTips = () => (S.touchInput ? { ...tips.sidebar, ...tips.touch.sidebar } : tips.sidebar);

/** The hint at the bottom left of the graph: what's under the mouse, or the Random button while it's hovered,
 *  or else what the view is (and who's isolated in it). */
let randomHover = false;
let hintShown = "";
export function updateHint() {
  const fill = fillHint;
  const H = hoverTips();
  const c = isoCenter();
  const subj = subjectVars(c);
  // (the hovered person or film)
  const who = (l: Line) => ({ person: hintPerson(l), role: hintRole(ROLE_LABEL[l.kind]) });
  const what = (n: FilmNode) => {
    const m = n.m;
    return {
      film: hintFilm(m.title),
      icon: `<span class="status-icon">${strip(m.external ? "missing" : m.user.played ? "seen" : "unseen")}</span>`,
      status: esc(m.user.played && !m.external ? tips.status.watched : tips.status.unwatched),
    };
  };
  const named = (t: Target) => (t.type === "line" ? who(t.line) : what(t.n));
  let html: string;
  // (a studio's or franchise's films that nobody in the graph is on, hovered, or the wire joining them: which
  // roles switched on would connect them, see wouldAdd)
  const unlinked = (films: FilmNode[]) => {
    const ids = new Set(films.map((n) => n.m.id));
    // (roles with someone not yet in the graph who's on them, see ranking)
    const r = c ? ranking(c) : null;
    const taken = c ? new Set([...picks(c).by.values()].flat()) : new Set<string>();
    const ks = !r ? [] : ROLES.filter((k) => r.byRole.get(k)!.some((x) => !taken.has(x.l.key) && x.l.films.some((f) => ids.has(f.m.id))));
    const roles = ks.map((k) => hintRole(ROLE_LABEL[k] + "s"));
    return roles.length
      ? fill(H.unlinkedRoles, { roles: roles.length > 1 ? `${roles.slice(0, -1).join(", ")} or ${roles[roles.length - 1]}` : roles[0], them: films.length > 1 ? "them" : "it" })
      : "";
  };
  const fr = c?.type === "company" && isFranchise(c.name);
  if (randomHover) html = fill(tips.random, { role: `<span class="hint-pick">${esc($("randomRole").textContent ?? "")}</span>` });
  else if (S.hover?.type === "line" && isWire(S.hover.line) && c?.type === "company") {
    const more = unlinked(S.hover.line.films);
    html = fill(fr ? H.wireFranchise : H.wireStudio, subj) + (more ? "<br>" + more : "");
  } else if (S.hover?.type === "film" && c?.type === "company" && !peopleOn(S.hover.n).length) {
    const more = unlinked([S.hover.n]);
    html = fill(fr ? H.filmUnlinkedFranchise : H.filmUnlinkedStudio, { ...subj, ...what(S.hover.n) }) + (more ? " " + more : "") + "<br>" + fill(H.unlinkedActions, what(S.hover.n));
  }
  // the graph's own subject: just that
  else if (S.hover && c && (S.hover.type === "line" ? c.type === "line" && c.key === S.hover.line.key : c.type === "film" && c.id === S.hover.n.m.id))
    html = fill(S.hover.type === "line" ? H.subjectPerson : H.subjectFilm, named(S.hover));
  // (on a touch screen, what was just tapped: tapping again loads its graph, see the canvas's click)
  else if (S.hover && S.touchInput && S.lastPicked && sameTarget(S.lastPicked, S.hover) && allPinned(S.hover))
    html = isolationHint(isolatedPeople()) + "<br>" + fill(S.hover.type === "line" ? tips.touch.hover.againPerson : tips.touch.hover.againFilm, named(S.hover));
  // something hovered while people are isolated, that clicking would add: what the isolation would then be (as its
  // titles already show), and what clicking and double-clicking do
  else if (S.hover && S.held.length && hoverAdds(S.hover).length)
    html = isolationHint([...new Set([...isolatedPeople(), ...hoverAdds(S.hover)])]) + "<br>" + fill(S.hover.type === "line" ? H.addPerson : H.addFilm, named(S.hover));
  // or that clicking would let go of (see togglePin): the isolation as it is, and that (or that it ends it)
  else if (S.hover && S.held.length) {
    const end = !togglePin(S.hover).length;
    const tpl = S.hover.type === "line" ? (end ? H.endPerson : H.removePerson) : end ? H.endFilm : H.removeFilm;
    html = isolationHint(isolatedPeople()) + "<br>" + fill(tpl, named(S.hover));
  } else if (S.hover?.type === "line") {
    // on someone else's graph, described with them; a studio's or franchise's, its films with them; a film's, their
    // role on it
    const v = { ...hintIcons, ...subj, ...who(S.hover.line) };
    html = fill(
      c?.type === "line" ? H.personWith : c?.type === "company" ? (isFranchise(c.name) ? H.personFranchise : H.personStudio) : c?.type === "film" ? H.personFilm : H.person,
      v,
    );
  } else if (S.hover?.type === "film") {
    // what it is to the graph: one of its own (made by its studio, in its franchise, by its person), or else (dotted
    // until hovered) why it's in the graph, i.e. who made it
    const m = S.hover.n.m;
    const v = {
      ...subj,
      ...what(S.hover.n),
      // (with their roles: whom clicking isolates; on a person's graph, them first)
      people: hintPeople(c?.type === "line" ? peopleOn(S.hover.n).sort((a, b) => +(b.key === c.key) - +(a.key === c.key)) : peopleOn(S.hover.n)),
      s: peopleOn(S.hover.n).length === 1 ? "" : "s", // ("collaborator{s}")
    };
    let tpl = H.film;
    if (c?.type === "company") {
      const own = companyFilms(c.name).some((n) => n.m.id === m.id);
      tpl = isFranchise(c.name) ? (own ? H.filmOwnFranchise : H.filmFranchise) : own ? H.filmOwnStudio : H.filmStudio;
    } else if (c?.type === "film") tpl = H.filmFilm;
    else if (c?.type === "line") {
      const subject = personLine(c.key);
      const own = !!subject && (subject.films.some((n) => n.m.id === m.id) || !!subject.extra?.some((n) => n.m.id === m.id));
      tpl = own ? H.filmOwnPerson : H.filmWithout;
    }
    html = fill(tpl, v);
  } else {
    const iso = isolatedPeople();
    // (the watched and unwatched icons, explained)
    const v = { ...hintIcons, ...subj };
    html = !c
      ? fill(tips.view.none, v) // (no graph: nothing in the library at all)
      : fill(c.type === "line" ? tips.view.person : c.type === "film" ? tips.view.film : isFranchise(c.name) ? tips.view.franchise : tips.view.studio, v);
    // then, with anyone isolated, that instead (see isolationHint), and how to let go
    if (iso.length) html = isolationHint(iso) + "<br>" + fill(S.touchInput ? tips.touch.isolatedActions : tips.isolatedActions, {});
  }
  if (html === hintShown) return;
  hintShown = html;
  placeHints();
  $("hint").innerHTML = html;
}

/** Whose graph it is, with what they are: "Director [A]", "the [Riddick] Franchise" ("[The Addams Family]
 *  Franchise"), "Studio [Searchlight]", "[The Master]". */
function hintSubject(c: IsoCenter): string {
  const v = subjectVars(c);
  if (c.type === "line") return v.subjectPerson ? `${v.subjectRole} ${v.subjectPerson}` : "";
  if (c.type === "film") return v.subjectFilm ?? "";
  if (v.franchise) return `${/^the\s/i.test(c.name) ? "" : "the "}${v.franchise} ${hintRole("Franchise")}`;
  return `${hintRole("Studio")} ${v.studio}`;
}

/** Both hints span the room left of the sidebar, wherever it is (--hint-right: from the window's right edge to the
 *  gap before it). */
function placeHints() {
  const side = document.querySelector(".sidebar")?.getBoundingClientRect();
  if (side) document.documentElement.style.setProperty("--hint-right", `${Math.max(16, innerWidth - side.left + 14)}px`);
}
addEventListener("resize", placeHints);

/** The sidebar's hint, at the bottom right beside it: what the control under the mouse does (tips.sidebar). */
let sideHover: HTMLElement | null = null;
function updateSideHint() {
  const el = $("sideHint");
  const t = sideHover;
  const s = sideTips();
  let html = "";
  const c = isoCenter();
  const subjectName = c ? hintSubject(c) : "";
  const subject = c?.type === "line" ? personLine(c.key) : undefined;
  // (a role's row, or one of its buttons: see buildRoleRows)
  const row = t?.closest<HTMLElement>("[data-role]");
  const k = row?.dataset.role as Kind | undefined;
  if (k) {
    const act = t!.dataset.act;
    const n = S.graph.lines.filter((l) => hasRole(l, k)).length;
    // ("{role}s": plural unless there's just one)
    // ("{role}s": the plural; "{count} {roles}", plural unless there's just one: see counted)
    const role = hintRole(ROLE_LABEL[k]);
    const vars: Record<string, string> = { role, roles: hintRole(ROLE_LABEL[k] + "s"), count: String(n), subject: subjectName };
    const counted = (m: number) => ({ ...vars, count: String(m), roles: hintRole(ROLE_LABEL[k] + (m === 1 ? "" : "s")) });
    // (someone as they'd be in the graph: in the role they're picked in)
    const as = (l: Line) => hintPerson(l.kind === k ? l : { ...l, kind: k });
    const conns = ({ n: m, ext }: { n: number; ext: boolean }) => `${m} ${ext ? "unlabeled " : ""}connection${m === 1 ? "" : "s"}`;
    if (c) {
      const p = picks(c);
      const next = nextPick(c, k, S.graph);
      if (act === "less") {
        const l = lastPick(c, k);
        html = fillHint(l ? s.roleLess : s.roleLessNone, { ...vars, person: l ? as(l) : "", links: l ? conns(linkCount(c, l.key, S.graph)) : "" });
      } else if (act === "more") {
        const tpl = !next
          ? s.roleMoreNone
          : roomFor(c) <= 0
            ? s.roleMoreFull
          : c.type === "film"
              ? next.cand.own
                ? s.roleMoreOwn
                : s.roleMoreFilm
              : next.cand.own
                ? s.roleMore
                : s.roleMoreGraph;
        html = fillHint(tpl, { ...vars, person: next ? as(next.cand.l) : "", links: next ? conns(linkCount(c, next.cand.l.key, S.graph, next.cand)) : "", max: String(MAX_PEOPLE) });
      } else if (act === "star") {
        const st = starTarget(c, k, S.graph);
        const v = st ? { ...counted(n + st.add), add: String(st.add), from: String(st.from), to: String(st.to), max: String(MAX_PEOPLE) } : vars;
        html = fillHint(!st ? s.roleStarNone : st.add > roomFor(c) ? s.roleStarFull : s.roleStar, v);
      }
      else if (!n) {
        const back = p.prev.get(k)?.length ?? 0;
        html = back
          ? fillHint(s.roleRowBack, counted(back))
          : next
            ? fillHint(s.roleRowNone, { ...vars, person: as(next.cand.l) })
            : fillHint(s.roleRowEmpty, vars);
      } else if (subject && subject.kind === k) {
        // (a person's graph, in their own role: they stay when it's emptied, see the role stack's click)
        html = fillHint(n > 1 ? s.roleRowSubject : next ? s.roleRowSubjectOnly : s.roleRowSubjectAlone, counted(n - 1));
      } else html = fillHint(c.type === "film" ? s.roleRowFilm : s.roleRow, counted(n));
    }
  } else if (t) {
    const id = t.id || t.dataset.hint || "";
    const co = c?.type === "company" ? c.name : null;
    if (id === "companyBtn")
      html = co && !isFranchise(co)
        ? fillHint(s.studioActive, { studio: hintStudio(studioLabel(co)), role: hintRole("Studio") })
        : fillHint(s.studio, { role: hintRole("Studio"), count: String(companyNames().filter((x) => x.listed).length) });
    else if (id === "franchiseBtn")
      html = co && isFranchise(co)
        ? fillHint(s.franchiseActive, { franchise: hintStudio(co), role: hintRole("Franchise") })
        : fillHint(s.franchise, { role: hintRole("Franchise"), count: String(franchiseList().length) });
    else if (id === "fit") html = fillHint(s.fit, {});
    else if (id === "reset") html = fillHint(s.reset, {});
  }
  placeHints();
  if (el.innerHTML !== html) el.innerHTML = html;
  // (while it shows, the graph's hint is hidden: see .side-hinting)
  document.body.classList.toggle("side-hinting", !!html);
}

export function bindControls() {
  buildRoleRows();
  // the sidebar's hint follows the control under the mouse; between controls (the gaps, a row's padding) it keeps
  // the last one's, until the mouse reaches another or leaves the controls (off the sidebar, or onto the card)
  const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
  sidebar.addEventListener("pointerover", (e) => {
    const el = e.target as HTMLElement;
    const t = el.closest("#panel")
      ? null
      : (el.closest<HTMLElement>(".role-row [data-act]:not(.label), .roles-free [data-role], #companyBtn, #franchiseBtn, .stepper button, [data-hint], #fit, #reset") ?? sideHover);
    if (t === sideHover) return;
    sideHover = t;
    updateSideHint();
  });
  sidebar.addEventListener("pointerleave", () => ((sideHover = null), updateSideHint()));
  for (const id of ["randomPerson", "randomRole"]) {
    $(id).addEventListener("pointerenter", () => ((randomHover = true), updateHint()));
    $(id).addEventListener("pointerleave", () => ((randomHover = false), updateHint()));
  }

  $("fit").addEventListener("click", () => fitAll(500));
  // Reset: the graph's people as it started (its automatic picks); on a phone, every role switched back on
  $("reset").addEventListener("click", () => {
    const c = isoCenter();
    if (!c) return;
    if (MOBILE) setShownRoles(new Set(LITE_ROLES));
    else picksFor.delete(isoKey(c));
    repick();
  });
  // (a phone starts with the card folded down to its name: the graph is what there's room for)
  if (MOBILE) {
    document.body.classList.add("card-collapsed");
    $("cardToggle").setAttribute("aria-expanded", "false");
    $("cardToggle").setAttribute("aria-label", "Unfold the card");
  }
  // (phones: fold the card down to its name, or back; the graph refits to the room it leaves, unless moved by hand)
  $("cardToggle").addEventListener("click", () => {
    const folded = document.body.classList.toggle("card-collapsed");
    $("cardToggle").setAttribute("aria-expanded", String(!folded));
    $("cardToggle").setAttribute("aria-label", folded ? "Unfold the card" : "Fold the card");
    if (!S.userMoved) {
      resetFitMargins();
      fitAll(300);
    }
  });
  // (narrow screens: Controls shows the roles and layout controls in the details panel's place, and back)
  $("controlsBtn").addEventListener("click", () => {
    const on = document.body.classList.toggle("controls");
    $("controlsBtn").setAttribute("aria-expanded", String(on));
  });
  // random person, optionally of a chosen role: "Random [person ▾]"
  // "Random [person ▾]": the button picks someone (of the chosen role); the menu, in the button's own style,
  // picks a role and immediately someone with it
  const roleBtn = $<HTMLButtonElement>("randomRole");
  const roleMenu = $("roleMenu");
  showRole();
  // film first, then anyone, each role, and last a company (one with 5+ films on the chart); each with how many
  // there are to pick from (as the studio menu has its films), counted when it opens
  const pool = (k: string) =>
    k === "film"
      ? library.nodes.filter(pickableFilm).length
      : k === "company"
        ? companyNames().filter((c) => c.listed).length
        : k === "franchise"
          ? franchiseList().length
        : k
          ? library.lines.filter((l) => l.credits[k as Kind] >= 3).length
          : library.lines.filter((l) => MAIN_ROLES.has(l.kind) && l.total >= 3).length;
  const fillRoleMenu = () =>
    ["film", "", ...ROWS, "company", "franchise"]
      .map((k) => `<li><button type="button" data-pick="${k}">${roleName(k)}<span class="n">${pool(k)}</span></button></li>`)
      .join("");
  const pick = () => {
    if (settings.randomRole === "film") {
      const t = randomFilm();
      if (t) isolateCenter(t);
      return;
    }
    if (settings.randomRole === "franchise") {
      const cur = isoCenter();
      const frs = franchiseList().filter((f) => !(cur?.type === "company" && cur.name === f.name));
      if (frs.length) goCompany(frs[Math.floor(Math.random() * frs.length)].name);
      return;
    }
    if (settings.randomRole === "company") {
      const cur = isoCenter();
      const cos = companyNames().filter((c) => c.listed && !(cur?.type === "company" && cur.name.toLowerCase() === c.name.toLowerCase()));
      if (cos.length) goCompany(cos[Math.floor(Math.random() * cos.length)].name);
      return;
    }
    const role = (settings.randomRole || undefined) as Kind | undefined;
    const t = randomPerson(role);
    if (t) isolateCenter(t);
  };
  dropdown({
    btn: roleBtn,
    menu: roleMenu,
    align: true,
    fill: fillRoleMenu,
    pick: (v) => {
      settings.randomRole = v;
      showRole();
      pick();
    },
  });
  $("randomPerson").addEventListener("click", pick);
  // the wordmark starts over: a graph at random, as a visit starts, with no history behind it
  $("home").addEventListener("click", () => {
    const c = randomStart();
    if (!c) return;
    S.trail = [c];
    showLevel(true);
  });
  bindHistory();

  // the Roles panel's studio and franchise rows: each a menu (studios as in search: 5+ films, 2+ directors, most
  // films first; franchises A to Z); choosing one opens its view
  const picker = (btnId: string, menuId: string, list: () => { name: string; count: number }[]) =>
    dropdown({
      btn: $(btnId),
      menu: $(menuId),
      fill: () => list().map((c) => `<li><button type="button" data-pick="${esc(c.name)}">${esc(c.name)}<span class="n">${c.count}</span></button></li>`).join(""),
      pick: goCompany,
    });
  // (studios with several repeat directors; a single director's studio is found by searching, and leads to them)
  picker("companyBtn", "companyMenu", () => companyNames().filter((c) => c.listed).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)));
  picker("franchiseBtn", "franchiseMenu", () => franchiseList().sort((a, b) => a.name.replace(/^(The|A) /, "").localeCompare(b.name.replace(/^(The|A) /, ""))));
}

/** Whether a film's or person's graph would show more than the one person (with the roles now switched on). */
function viable(t: Target) {
  const c = toIso(t);
  const r = ranking(c);
  return c.type === "line" ? !!r.subject && r.initial.length >= 1 : r.initial.length >= 2;
}
/** One of `pool` at random whose graph shows more than one person (any, if a few dozen tries find none). */
function randomViable(all: Target[]): Target | null {
  // (never one of the recent views, the current one included)
  const recent = new Set(S.trail.map(isoKey));
  const pool = all.filter((t) => !recent.has(isoKey(toIso(t))));
  if (!pool.length) return null;
  for (let i = 0; i < 40; i++) {
    const t = pool[Math.floor(Math.random() * pool.length)];
    if (viable(t)) return t;
  }
  return pool[Math.floor(Math.random() * pool.length)];
}
/** A film Random can pick: one in the corpus with four or more people on it in the main roles. */
const pickableFilm = (n: FilmNode) => !n.m.external && n.lines.filter((l) => MAIN_ROLES.has(l.kind)).length >= 4;
/** A film with a few people on it, or someone with a career here, at random. */
function randomFilm(): Target | null {
  const cur = isoCenter();
  const films = library.nodes.filter((n) => pickableFilm(n) && !(cur?.type === "film" && cur.id === n.m.id));
  return randomViable(films.map((n) => ({ type: "film", n })));
}
/** Someone with a career here; with a role, someone with 3+ credits in it. */
function randomPerson(role?: Kind): Target | null {
  const cur = isoCenter();
  // (never the person already showing: picking them again would look like nothing happened)
  // (only people with 3+ covered films: lines can come from uncovered films alone, but random picks don't)
  // (with a role: anyone with 3+ films in it; without, anyone in the roles shown by default with 3+ films)
  const people = library.lines.filter((l) => (role ? l.credits[role] >= 3 : MAIN_ROLES.has(l.kind) && l.total >= 3) && !(cur?.type === "line" && cur.key === l.key));
  // (never someone whose graph would be just them)
  return randomViable(people.map((line) => ({ type: "line", line })));
}

/** A category's name, in title case ("Random: Production Designer"). */
const roleName = (k: string) =>
  (k === "company" ? "Studio" : k === "franchise" ? "Franchise" : k === "film" ? "Film" : k ? ROLE_LABEL[k as Kind] : "Person").replace(/\b[a-z]/g, (c) => c.toUpperCase());
/** The Random button's category, shown on it. */
const showRole = () => ($("randomRole").textContent = roleName(settings.randomRole));

/** How big a graph a visit may start on: enough films to be worth looking at, not so many it's a tangle (fewer on
 *  a phone's screen), and a few people. */
const START_FILMS = MOBILE ? [10, 35] : [12, 50];
const START_PEOPLE_MIN = 6;
/**
 * Where a visit (or Home) starts: a graph at random from any of Random's categories (a film, a person in any role,
 * a studio or a franchise), of a size to start on (see START_FILMS); Random is left on that category. Never one of
 * the recent views. Falls back on any director with 3+ films if a few dozen tries find nothing.
 */
function randomStart(): IsoCenter | null {
  const recent = new Set(S.trail.map(isoKey));
  const cats = ["film", "", ...ROWS, "company", "franchise"];
  const any = <T,>(xs: T[]) => (xs.length ? xs[Math.floor(Math.random() * xs.length)] : null);
  const candidate = (cat: string): IsoCenter | null => {
    if (cat === "film") {
      const n = any(library.nodes.filter(pickableFilm));
      return n && { type: "film", id: n.m.id };
    }
    if (cat === "company" || cat === "franchise") {
      const names = cat === "company" ? companyNames().filter((c) => c.listed).map((c) => c.name) : franchiseList().map((f) => f.name);
      const name = any(names);
      return name ? { type: "company", name } : null;
    }
    const role = (cat || undefined) as Kind | undefined;
    const l = any(library.lines.filter((l) => (role ? l.credits[role] >= 3 : MAIN_ROLES.has(l.kind) && l.total >= 3)));
    return l && { type: "line", key: l.key };
  };
  const fits = (c: IsoCenter) => {
    if (recent.has(isoKey(c))) return false;
    const g = isoGraph(c);
    if (!g) return false;
    const people = g.lines.filter((l) => !isWire(l)).length;
    return g.nodes.length >= START_FILMS[0] && g.nodes.length <= START_FILMS[1] && people >= START_PEOPLE_MIN;
  };
  for (let i = 0; i < 40; i++) {
    const cat = any(cats)!;
    const c = candidate(cat);
    if (c && fits(c)) {
      settings.randomRole = cat;
      showRole();
      return c;
    }
  }
  const t = randomViable(library.lines.filter((l) => l.kind === "director" && l.credits.director >= 3).map((line) => ({ type: "line", line })));
  return t && toIso(t);
}

const initialHash = location.hash; // (captured before showing a graph rewrites it)
export function restoreSelection() {
  const h = parseHash(initialHash);
  S.trail = h.trail.filter(isoExists).slice(-RECENT);
  // nothing in the link: start somewhere at random
  if (!S.trail.length) {
    const c = randomStart();
    if (c) S.trail = [c];
  }
  showLevel(false); // (with nothing to show, if there's nobody to start on at all)
}

