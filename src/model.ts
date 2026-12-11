// Who each graph shows: everyone on its own films ranked by how connected they are, picked per role, and the graph
// built from those picks (cut from the library).
import { chainLine, type FilmNode, type Graph, type IsoCenter, type Kind, type Line, ROLES, subgraph } from "./graph";
import { companyFilms, library } from "./library";
import { MOBILE } from "./device";

/** The roles a film's graph starts with (the others come in with + in the sidebar), and that Random picks from
 *  when it isn't asked for a role. */
export const MAIN_ROLES = new Set<Kind>(["director", "writer", "actor", "producer"]);


const WIRE_KEY = "~unlinked";

export const isWire = (l: Line) => l.key === WIRE_KEY;

export const isoKey = (c: IsoCenter) =>
  c.type === "film" ? `film=${c.id}` : c.type === "company" ? `company=${encodeURIComponent(c.name)}` : `person=${encodeURIComponent(c.key)}`;

// ---------- who's shown: picked per role, by how connected they are (the role-counts experiment) ----------
// Connected means through the graph's own films (a studio's or franchise's, a person's, or the film itself): in
// each role, + brings in whoever is on the most of them, then, among those on as many (and once everyone on any of
// them is in), whoever is on the most of the graph's other, unlabeled films. − takes out the least connected
// (whoever shares the fewest of those with someone else in the graph). ★ adds as many more, in that order, as it
// takes to join two fragments of the graph's own films (see starTarget). At most MAX_PEOPLE in all. A film's graph starts with everyone who made it (in the roles shown by
// default); the others start with START_PEOPLE people, in any role.

/** How many people a graph starts with (only people on two or more of its own films, but a film's; more, if others
 *  in a role are on as many as its least connected one in, up to MAX_PEOPLE). */
const START_PEOPLE = 10;
/** The most people a graph shows at once (its subject aside): past it, − one role to + another. */
export const MAX_PEOPLE = MOBILE ? 25 : 50;

/** The phone version's roles that are on (null: the desktop version, where each role is stepped instead). A graph
 *  is filled from these alone: anyone else on its films isn't a candidate at all. */
let shownRoles: Set<Kind> | null = null;
export const isShown = (k: Kind) => !shownRoles || shownRoles.has(k);
/** Switch the phone version's roles; every graph's picks are worked out afresh for them. */
export function setShownRoles(roles: Set<Kind>) {
  shownRoles = new Set(roles);
  rankCache.clear();
  picksFor.clear();
}
/** A candidate for a graph: their line (everyone-on), the role they'd have in it (the one they're most credited in
 *  on its own films; their main role, if on none), and how many of its own films they're on. */
type Cand = { l: Line; role: Kind; own: number };
type Ranking = { cands: Map<string, Cand>; byRole: Map<Kind, Cand[]>; own: Set<string>; initial: string[]; subject?: Line };
const rankCache = new Map<string, Ranking>();
const careerOf = (l: Line) => (l.extra ? [...l.films, ...l.extra] : l.films);
/** How connected someone is to a graph, as one number to sort by: on the most of its own films, then by role (see
 *  ROLE_PRECEDENCE), then on the most of its unlabeled ones, then (a tie, even at none: say, the only way to a film
 *  nobody else is on) the most prolific, by films in the library. */
const connScore = (own: number, role: Kind, unlabeled: number, l: Line) =>
  own * 1e10 + (ROLE_PRECEDENCE.length - ROLE_PRECEDENCE.indexOf(role)) * 1e8 + Math.min(9999, unlabeled) * 1e4 + Math.min(9999, careerOf(l).length);
/** Among people on as many of a graph's own films, the roles shown first (before more unlabeled films). */
const ROLE_PRECEDENCE: Kind[] = ["director", "actor", "writer", "producer", "composer", "cinematographer", "editor", "costume", "vfx", "production", "casting"];
/** The role a person has most on these films (their main role, if none of them). */
function roleOn(l: Line, ids: Iterable<string>): Kind {
  const n = new Map<Kind, number>();
  // (on a phone, only roles that are on: a director who also produced is in as a producer while directors are off)
  for (const id of ids) for (const k of l.roles.get(id) ?? []) if (isShown(k)) n.set(k, (n.get(k) ?? 0) + 1);
  let best: Kind = l.kind, most = 0;
  for (const [k, v] of n) if (v > most || (v === most && k === l.kind)) (best = k), (most = v);
  return best;
}
/** Everyone on a graph's own films (see Cand), and whom it starts with. */
export function ranking(c: IsoCenter): Ranking {
  const ev = library;
  const key = isoKey(c);
  const hit = rankCache.get(key);
  if (hit) return hit;
  let subject: Line | undefined;
  let ownIds: string[] = [];
  if (c.type === "line") {
    subject = ev.byPerson.get(c.key);
    if (subject) ownIds = careerOf(subject).map((n) => n.m.id);
  } else if (c.type === "company") ownIds = companyFilms(c.name).map((n) => n.m.id);
  else if (ev.byFilm.has(c.id)) ownIds = [c.id];
  const own = new Set(ownIds);
  const on = new Map<Line, string[]>();
  for (const id of own) for (const l of ev.byFilm.get(id)?.lines ?? []) if (l !== subject) (on.get(l) ?? on.set(l, []).get(l)!).push(id);
  const cands = new Map<string, Cand>();
  for (const [l, ids] of on) {
    const role = roleOn(l, ids);
    if (isShown(role)) cands.set(l.key, { l, role, own: ids.length });
  }
  let initial: string[] = [];
  if (c.type === "film") initial = [...cands.values()].filter((x) => (shownRoles ? shownRoles.has(x.role) : MAIN_ROLES.has(x.role))).map((x) => x.l.key).slice(0, MAX_PEOPLE);
  else {
    // then one at a time: on the most own films, then by role (see ROLE_PRECEDENCE), then the most unlabeled films
    // of those picked so far, then the most prolific
    const seen = new Set(own), shared = new Map<string, number>();
    const addFilms = (l: Line) => {
      for (const f of careerOf(l))
        if (!seen.has(f.m.id)) {
          seen.add(f.m.id);
          for (const p of f.lines) shared.set(p.key, (shared.get(p.key) ?? 0) + 1);
        }
    };
    if (subject) addFilms(subject);
    for (const k of initial) addFilms(cands.get(k)!.l);
    const picked = new Set(initial);
    while (initial.length < START_PEOPLE) {
      let best: Cand | null = null, bestScore = -1;
      for (const x of cands.values()) {
        if (picked.has(x.l.key) || x.own < 2) continue; // (to start, nobody on just one of its films)
        const s = connScore(x.own, x.role, shared.get(x.l.key) ?? 0, x.l);
        if (s > bestScore) (best = x), (bestScore = s);
      }
      if (!best) break;
      initial.push(best.l.key);
      picked.add(best.l.key);
      addFilms(best.l);
    }
    // then, in each role, whoever's on as many own films as its least connected one in (a tie isn't cut off
    // arbitrarily), up to MAX_PEOPLE
    const least = new Map<Kind, number>();
    for (const k of initial) {
      const x = cands.get(k)!;
      least.set(x.role, Math.min(least.get(x.role) ?? Infinity, x.own));
    }
    for (const x of [...cands.values()].sort((a, b) => b.own - a.own)) {
      if (initial.length >= MAX_PEOPLE) break;
      if (!picked.has(x.l.key) && x.own === least.get(x.role)) (initial.push(x.l.key), picked.add(x.l.key));
    }
  }
  const byRole = new Map<Kind, Cand[]>(ROLES.map((k) => [k, []]));
  for (const x of cands.values()) byRole.get(x.role)!.push(x);
  for (const list of byRole.values()) list.sort((a, b) => b.own - a.own);
  const out = { cands, byRole, own, initial, subject };
  rankCache.set(key, out);
  return out;
}

/** Who's picked in each role, by view (and before a role's name was clicked to empty it; and roles starred). */
type Picks = { by: Map<Kind, string[]>; prev: Map<Kind, string[]> };
export const picksFor = new Map<string, Picks>();
export function picks(c: IsoCenter): Picks {
  const key = isoKey(c);
  let p = picksFor.get(key);
  if (!p) {
    p = { by: autoPicks(c), prev: new Map() };
    picksFor.set(key, p);
  }
  return p;
}
/** A graph's automatic picks, by role: whom it starts with. */
function autoPicks(c: IsoCenter): Map<Kind, string[]> {
  const r = ranking(c);
  const by = new Map<Kind, string[]>(ROLES.map((k) => [k, []]));
  for (const k of r.initial) {
    const x = r.cands.get(k);
    if (x) by.get(x.role)!.push(k);
  }
  return by;
}
/** Whether a graph's picks are other than its automatic ones (what Reset would undo). */
export function picksChanged(c: IsoCenter): boolean {
  const p = picksFor.get(isoKey(c));
  if (!p) return false;
  const auto = autoPicks(c);
  return ROLES.some((k) => {
    const a = p.by.get(k)!, b = new Set(auto.get(k)!);
    return a.length !== b.size || a.some((x) => !b.has(x));
  });
}

/** For a graph: how many of its unlabeled films (not its own, see ranking) each person is on (`out`), and each of
 *  its people shares with someone else in it (`held`). */
type Shared = { out: Map<string, number>; held: Map<string, number> };
const sharedCache = new WeakMap<Graph, Shared>();
function sharedFilms(g: Graph, own: Set<string>): Shared {
  const hit = sharedCache.get(g);
  if (hit) return hit;
  const ev = library;
  const out = new Map<string, number>(), held = new Map<string, number>();
  for (const n of g.nodes) {
    if (own.has(n.m.id)) continue;
    for (const l of ev.byFilm.get(n.m.id)?.lines ?? []) out.set(l.key, (out.get(l.key) ?? 0) + 1);
    const here = n.lines.filter((l) => !isWire(l));
    if (here.length > 1) for (const l of here) held.set(l.key, (held.get(l.key) ?? 0) + 1);
  }
  const s = { out, held };
  sharedCache.set(g, s);
  return s;
}
/** Whom + could bring in, in role k, most connected first: on the most own films, then unlabeled ones (people on
 *  none of its own films: by their main role). */
type PoolCand = Cand & { score: number; links: number };
export function pool(c: IsoCenter, k: Kind, g: Graph): PoolCand[] {
  const p = picks(c), r = ranking(c), ev = library;
  const taken = new Set([...p.by.values()].flat());
  if (r.subject) taken.add(r.subject.key);
  const sh = sharedFilms(g, r.own);
  // (links: how many of the graph's films they'd join it on, own and unlabeled)
  const list: PoolCand[] = r.byRole.get(k)!.filter((x) => !taken.has(x.l.key)).map((x) => {
    const n = sh.out.get(x.l.key) ?? 0;
    return { ...x, score: connScore(x.own, x.role, n, x.l), links: x.own + n };
  });
  for (const [key, n] of sh.out) {
    if (taken.has(key) || r.cands.has(key)) continue;
    const l = ev.byPerson.get(key);
    if (l && l.kind === k) list.push({ l, role: k, own: 0, score: connScore(0, k, n, l), links: n });
  }
  return list.sort((a, b) => b.score - a.score);
}
/** How many of the graph's films a person in it joins it on: their own films in it, and unlabeled ones they share
 *  with someone else in it (what − would take away). */
function heldLinks(c: IsoCenter, key: string, g: Graph): number {
  const r = ranking(c);
  return (r.cands.get(key)?.own ?? 0) + (sharedFilms(g, r.own).held.get(key) ?? 0);
}
/** The connections a button shows for someone: how many of the graph's own films they're on, or, on none of
 *  those, how many unlabeled ones (ext): in the graph (picked), or that they'd join it on (a candidate, see pool). */
export function linkCount(c: IsoCenter, key: string, g: Graph, cand?: PoolCand): { n: number; ext: boolean } {
  const own = ranking(c).cands.get(key)?.own ?? 0;
  if (own) return { n: own, ext: false };
  return { n: cand ? cand.links : heldLinks(c, key, g), ext: true };
}
/** A role's picks, least connected last (by own films, then unlabeled ones shared with someone else in the graph,
 *  then the least prolific). */
export const sortPicks = (c: IsoCenter, keys: string[], g: Graph) => {
  const r = ranking(c), sh = sharedFilms(g, r.own), ev = library;
  const score = (key: string) => {
    const l = ev.byPerson.get(key);
    return l ? connScore(r.cands.get(key)?.own ?? 0, r.cands.get(key)?.role ?? l.kind, sh.held.get(key) ?? 0, l) : 0;
  };
  return keys.sort((a, b) => score(b) - score(a));
};
/** Film ids in fragments (union-find), joined by whoever's added on two of them. */
function fragments(ids: Iterable<string>) {
  const parent = new Map<string, string>();
  for (const id of ids) parent.set(id, id);
  let count = parent.size;
  const find = (id: string): string => {
    let r = id;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(id, r);
    return r;
  };
  const add = (filmIds: Iterable<string>) => {
    let first: string | null = null;
    for (const id of filmIds) {
      if (!parent.has(id)) continue;
      const r = find(id);
      if (first === null) first = r;
      else if (r !== first) (parent.set(r, first), count--);
    }
  };
  return { add, get count() { return count; } };
}
/** The graph's own films in fragments: joined only directly, by someone in the graph on two of them (not through
 *  unlabeled films). */
function ownFragments(c: IsoCenter, g: Graph) {
  const fr = fragments(ranking(c).own);
  for (const l of g.lines) if (!isWire(l)) fr.add(l.films.map((f) => f.m.id));
  return fr;
}
/** What ★ does in role k: add, in +'s order, up to the first who'd join two fragments of the graph's own films
 *  (directly, on films in both). Null if nobody would. */
export function starTarget(c: IsoCenter, k: Kind, g: Graph): { add: number; from: number; to: number } | null {
  const fr = ownFragments(c, g);
  const from = fr.count;
  if (from < 2) return null;
  const left = pool(c, k, g).filter((x) => x.own > 0);
  for (let i = 0; i < left.length; i++) {
    fr.add(careerOf(left[i].l).map((f) => f.m.id));
    if (fr.count < from) return { add: i + 1, from, to: fr.count };
  }
  return null;
}
/** How many people the graph's picks hold, and how many more it has room for (see MAX_PEOPLE). */
export const roomFor = (c: IsoCenter) => MAX_PEOPLE - [...picks(c).by.values()].reduce((n, keys) => n + keys.length, 0);
/** Who + would bring in, in role k: the most connected (see pool). */
export function nextPick(c: IsoCenter, k: Kind, g: Graph): { cand: PoolCand } | null {
  const left = pool(c, k, g);
  return left.length ? { cand: left[0] } : null;
}

/**
 * The graph around a center: its subject (a person's line, a film, or a studio's or franchise's films, all of
 * them, even those nobody in it is on: two or more of those are joined by the gray wire, see addWire), and the
 * people picked in each role (see picks), each in that role.
 */
export function isoGraph(c: IsoCenter): Graph | null {
  const ev = library;
  const r = ranking(c), p = picks(c);
  const lines: Line[] = [];
  if (c.type === "line") {
    if (!r.subject) return null;
    lines.push(r.subject);
  }
  for (const [k, keys] of p.by)
    for (const key of keys) {
      const l = ev.byPerson.get(key);
      if (l) lines.push(l.kind === k ? l : { ...l, kind: k });
    }
  const extra = c.type === "company" ? companyFilms(c.name) : c.type === "film" ? [ev.byFilm.get(c.id)].filter((n): n is FilmNode => !!n) : [];
  if (!lines.length && !extra.length) return null;
  const subj = r.subject;
  const g = subgraph(ev, lines, (l) => (l.key === subj?.key && l.extra ? [...l.films, ...l.extra].sort((a, b) => a.t - b.t) : l.films), extra);
  addWire(g);
  return g;
}

/** Films in a graph that nobody in it is on: two or more, one piece of their own, joined in release order by a
 *  gray wire that's nobody's (one alone just sits there). */
function addWire(g: Graph) {
  const lone = g.nodes.filter((n) => !n.lines.length);
  if (lone.length < 2) return;
  const { line, links } = chainLine(lone, WIRE_KEY);
  g.lines.push(line);
  g.links.push(...links);
}

