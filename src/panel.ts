// The card: a film's, person's, studio's or franchise's details beside the graph.
import tips from "./tooltips.json";
import { type FilmNode, type IsoCenter, type Kind, type Line, ROLE_LABEL, ROLE_TYPE, ROLES, rolesOn } from "./graph";
import { companyFamily } from "./companies";
import { $, allPinned, esc, fmtDate, S, sameTarget, type Target, togglePin } from "./base";
import { requestDraw, requestHover } from "./draw";
import { swatch } from "./view";
import { go, goCompany, isoCenter, isolateIso, toIso } from "./nav";
import { goPerson } from "./controls";
import { companyFilms, companyOwner, distributorOf, filmNode, franchises, imdbByTmdb, isFranchise, isListed, library, logoUrl, peopleInfo, personLine, posters, productionOf, studioInfo, studioOf } from "./library";
import { isoKey } from "./model";
// ---------- panel ----------
const panel = $("panel");
export const panelBody = $("panelBody");

/** Hold these films and people. The panel keeps showing the view's own page (`details` false: the caller shows
 *  it); someone else's shows only while they're hovered (see previewCard). On a touch screen, with no hover, the
 *  one just tapped is shown instead (their card, until you tap empty space). */
export function select(ts: Target[], details = true, picked?: Target) {
  const added = ts.length > S.held.length;
  S.held = ts;
  S.lastPicked = added ? (picked ?? null) : null;
  S.relabel = true; // labels are placed afresh for what's held (see draw)
  const t = added && S.touchInput ? (picked ?? S.held[S.held.length - 1]) : undefined;
  const c = t ? toIso(t) : isoCenter();
  if (!details) {
    // (shown by the caller)
  } else if (c) showDetails(c);
  else panel.classList.remove("open"); // (nothing showing: nobody's page to go back to)
  requestDraw();
}


function personLink(_kind: Kind, id: string, name: string) {
  // (people whose roles are hidden are links too: following one switches their role on)
  const l = library.byPerson.get(id);
  return l ? `<a href="#" data-line="${l.key}" class="person">${esc(name)}</a>` : esc(name);
}

/** A film's panel header (title, date and runtime, watched; the poster beside it): the panel, and the hover card. */
function filmHead(n: FilmNode, posterSize = "w342", roles = false, credits = "", links = "") {
  const m = n.m;
  // watched or not: just the film-strip icon, at the start of the date line (its title says which)
  const statusIcon = `<span class="status-icon" title="${esc(m.user.played && !m.external ? tips.status.watched : tips.status.unwatched)}">${strip(m.external ? "missing" : m.user.played ? "seen" : "unseen")}</span>`;
  const poster = m.tmdb ? posters[m.tmdb] : undefined;
  // (the hover card also lists who's on it, by role, like the person card's role list)
  const who = roles
    ? `<table class="sheet">${ROLES.map((k) => {
        const names = n.lines.filter((l) => (l.roles.get(m.id) ?? [l.kind]).includes(k)).map((l) => l.name);
        return names.length ? `<tr><td>${swatch(k)}${esc(names.join(", "))}</td></tr>` : "";
      }).join("")}</table>`
    : "";
  return `
    <div class="head">
      <div>
        <h2>${esc(m.title)}</h2>
        <p class="meta">${statusIcon}${[fmtDate(n.t), m.runtimeMin && `${m.runtimeMin} min`, m.rating].filter(Boolean).map((x) => `<span class="nw">${esc(String(x))}</span>`).join(" · ")}${m.user.favorite ? " · ★" : ""}</p>
        ${who}
        ${credits}
      </div>
      <div class="poster-col">
        ${poster ? `<a class="photo-frame" href="https://www.themoviedb.org/movie/${m.tmdb}" target="_blank" rel="noopener" title="TMDB" style="--src:url(https://image.tmdb.org/t/p/${posterSize}${poster})"><img class="photo" alt="" src="https://image.tmdb.org/t/p/${posterSize}${poster}" /></a>` : ""}
        ${links ? `<p class="links under">${links}</p>` : ""}
      </div>
    </div>`;
}

function filmHtml(n: FilmNode) {
  const m = n.m;
  // each person once, under their highest role (director first, producer last), and only people who are in the
  // database (so every name listed can be followed)
  const RANK: Kind[] = ["director", "writer", "actor", "cinematographer", "editor", "composer", "production", "costume", "vfx", "casting", "producer"];
  const placed = new Set<string>();
  const known = (id: string) => library.byPerson.has(id);
  const byRole = new Map<Kind, { id: string; name: string }[]>();
  // a person with several roles on it goes under their main role if it's one of them (Andrew Lloyd Webber:
  // composer, though also writer and producer here), otherwise their highest-ranked one
  const rolesOn = new Map<string, Set<Kind>>();
  for (const p of m.people) for (const k of RANK) if (p.type === ROLE_TYPE[k]) (rolesOn.get(p.id) ?? rolesOn.set(p.id, new Set()).get(p.id)!).add(k);
  const roleFor = (id: string) => {
    const mine = rolesOn.get(id)!;
    const main = library.byPerson.get(id)?.kind;
    if (mine.has("director") && !known(id)) return "director"; // (someone not in the database: shown as director)
    return main && mine.has(main) && main !== "producer" ? main : RANK.find((k) => mine.has(k))!;
  };
  for (const kind of RANK)
    for (const p of m.people) {
      // (directors are always shown, even when they aren't in the database: then just their name, no link)
      if (p.type !== ROLE_TYPE[kind] || placed.has(p.id) || (!known(p.id) && kind !== "director") || roleFor(p.id) !== kind) continue;
      placed.add(p.id);
      (byRole.get(kind) ?? byRole.set(kind, []).get(kind)!).push(p);
    }
  const credits = (kind: Kind, limit: number) =>
    (byRole.get(kind) ?? []).slice(0, limit).map((p) => personLink(kind, p.id, p.name)).join(", ");
  // (no role-color swatches: they took width the names need)
  const row = (_kind: Kind | null, k: string, v: string) => (v ? `<dt>${k}</dt><dd>${v}</dd>` : "");
  // under the title, beside the poster: who directed it and the companies behind it (each once, whether it
  // produced or distributed it), with no labels
  const zone = studioOf.get(m.id);
  const link = (c: string) => (isListed(c) ? `<a href="#" class="person" data-company="${esc(companyFamily(c))}">${esc(c)}</a>` : esc(c));
  const dist = distributorOf.get(m.id);
  const companies: string[] = [];
  // (only companies you can go to: not directors' own companies, which just mean the director, nor ones with
  // too few films here to have a view)
  for (const c of [...productionOf(m), ...(dist ? [dist] : []), ...(zone ? [zone] : [])])
    if (isListed(c) && !companyOwner(c) && !companies.some((x) => companyFamily(x).toLowerCase() === companyFamily(c).toLowerCase())) companies.push(c);
  // the same links for every film, under the companies: TMDB, and IMDb when known
  const imdbId = m.imdb ?? (m.tmdb ? imdbByTmdb[m.tmdb] : undefined);
  const links = [
    m.tmdb && `<a href="https://www.themoviedb.org/movie/${m.tmdb}" target="_blank" rel="noopener">TMDB</a>`,
    imdbId && `<a href="https://www.imdb.com/title/${imdbId}/" target="_blank" rel="noopener">IMDb</a>`,
  ].filter(Boolean).join("");
  // the franchises it's part of (each a link to its view)
  const partOf = m.tmdb ? [...franchises].filter(([, ids]) => ids.has(m.tmdb!)).map(([name]) => name) : [];
  const top = `
    ${credits("director", 4) ? `<p class="who-line">${credits("director", 4)}</p>` : ""}
    ${companies.map((c) => `<p class="who-line co">${link(c)}</p>`).join("")}
    ${links ? `<p class="links under">${links}</p>` : ""}`;
  // everything else below, labeled (scrolls if it doesn't fit, without a scrollbar)
  return `${filmHead(n, "w342", false, top)}
    <div class="scroll scrolls">
    <dl>
      ${row("writer", "Writers", credits("writer", 6))}
      ${row("cinematographer", "Camera", credits("cinematographer", 3))}
      ${row("editor", "Editing", credits("editor", 3))}
      ${row("composer", "Music", credits("composer", 3))}
      ${row("production", "Design", credits("production", 3))}
      ${row("costume", "Costumes", credits("costume", 3))}
      ${row("producer", "Producers", credits("producer", 6))}
      ${row("casting", "Casting", credits("casting", 3))}
      ${row("vfx", "VFX", credits("vfx", 3))}
      ${row("actor", "Cast", credits("actor", 12))}
      ${row(null, "Part of", partOf.map((f) => `<a href="#" class="person" data-company="${esc(f)}">${esc(f)}</a>`).join(", "))}
      ${row(null, "Critics", m.critic != null ? `${m.critic}%` : "")}
    </dl>
    </div>`;
}

/**
 * The key for watched / unwatched / not in the corpus: a one-hole strip of film like the graph's plates (solid
 * when watched, paper when not), half holes where it's cut.
 */
export function strip(kind: "seen" | "unseen" | "missing") {
  // (round holes for every kind, like the graph)
  const hole = "M4 5.8 a2.2 2.2 0 1 0 0.001 0 Z";
  const top = "M1.8 0 a2.2 2.2 0 0 0 4.4 0 Z";
  const bottom = "M1.8 16 a2.2 2.2 0 0 1 4.4 0 Z";
  return `<svg class="strip ${kind}" viewBox="0 0 8 16" width="8" height="16" aria-hidden="true"><path fill-rule="evenodd" d="M0 0 H8 V16 H0 Z ${hole} ${top} ${bottom}"/></svg>`;
}

/** A franchise's panel: its name, years and watched tally, and its films in order (oldest first, as a series). */
function franchiseHtml(name: string) {
  const films = [...companyFilms(name)].sort((a, b) => a.t - b.t);
  const watched = films.filter((n) => n.m.user.played && !n.m.external).length;
  const y0 = films[0]?.year, y1 = films[films.length - 1]?.year;
  return `
    <div class="head">
      <div>
        <p class="kind">Franchise</p>
        <h2>${esc(name)}</h2>
        ${y0 ? `<p class="life">${y0}${y1 !== y0 ? ` – ${y1}` : ""}</p>` : ""}
        <p class="meta"><span class="status-icon" title="watched">${strip("seen")}</span>${watched}/${films.length}</p>
      </div>
    </div>
    <div class="scroll scrolls">
      <dl class="filmo">
        ${films
          .map((n) => `<dt>${n.year}</dt><dd>${strip(n.m.user.played && !n.m.external ? "seen" : "unseen")}<a href="#" class="person" data-film="${n.m.id}">${esc(n.m.title)}</a></dd>`)
          .join("")}
      </dl>
    </div>`;
}

/** A studio's panel: its logo, name, years, where it's based, who founded it and who owns it, its links and
 *  watched tally; below, Wikipedia's summary and the films it made, newest first. */
function companyHtml(name: string) {
  if (isFranchise(name)) return franchiseHtml(name);
  const films = [...companyFilms(name)].sort((a, b) => b.t - a.t);
  const watched = films.filter((n) => n.m.user.played && !n.m.external).length;
  const info = studioInfo[companyFamily(name).toLowerCase()];
  const years = info?.founded ? `${info.founded} – ${info.dissolved ?? ""}` : "";
  const facts = [
    info?.hq && esc(info.hq),
    info?.founders?.length && `Founded by ${esc(info.founders.join(", "))}`,
    info?.parent && companyFamily(info.parent) !== companyFamily(name) && `Part of ${isListed(info.parent) ? `<a href="#" class="person" data-company="${esc(companyFamily(info.parent))}">${esc(info.parent)}</a>` : esc(info.parent)}`,
  ].filter(Boolean);
  const links = [
    info?.wiki && `<a href="https://en.wikipedia.org/wiki/${encodeURIComponent(info.wiki)}" target="_blank" rel="noopener">Wikipedia</a>`,
    info?.tmdb && `<a href="https://www.themoviedb.org/company/${info.tmdb}" target="_blank" rel="noopener">TMDB</a>`,
    info?.website && `<a href="${esc(info.website)}" target="_blank" rel="noopener">Website</a>`,
  ].filter(Boolean).join("");
  return `
    <div class="head co-head">
      <div>
        ${info?.logo ? `<img class="co-logo" alt="" src="${logoUrl(info.logo)}" onerror="this.remove()" />` : ""}
        <h2>${esc(name)}</h2>
        ${years ? `<p class="life">${years}</p>` : ""}
        <p class="meta"><span class="status-icon" title="watched">${strip("seen")}</span>${watched}/${films.length}</p>
        ${facts.map((f) => `<p class="who-line co">${f}</p>`).join("")}
        ${links ? `<p class="links under">${links}</p>` : ""}
      </div>
    </div>
    <div class="scroll scrolls">
      ${info?.summary ? `<p class="bio">${esc(info.summary)}</p>` : ""}
      <dl class="filmo">
        ${films
          .map((n) => `<dt>${n.year}</dt><dd>${strip(n.m.user.played && !n.m.external ? "seen" : "unseen")}<a href="#" class="person" data-film="${n.m.id}">${esc(n.m.title)}</a></dd>`)
          .join("")}
      </dl>
    </div>`;
}

/** A person's panel header (name, years, roles, watched; the photo beside it): the panel, and the hover card. */
function personHead(l: Line, photoSize = "w342", links = "") {
  const info = peopleInfo[l.key];
  const all = new Map<string, FilmNode>();
  for (const n of [...l.films, ...(l.extra ?? [])]) all.set(n.m.id, n);
  const films = [...all.values()];
  const watched = films.filter((n) => n.m.user.played).length;
  const perRole = new Map<Kind, number>();
  for (const n of films) for (const k of l.roles.get(n.m.id) ?? [l.kind]) perRole.set(k, (perRole.get(k) ?? 0) + 1);
  const roles = [...perRole].sort((a, b) => b[1] - a[1]);
  const life = info && (info.born || info.died) ? `${info.born ?? "?"} – ${info.died ?? ""}` : "";
  return `
    <div class="head">
      <div>
        <h2>${esc(l.name)}</h2>
        ${life ? `<p class="life">${life}</p>` : ""}
        <p class="meta"><span class="status-icon" title="watched">${strip("seen")}</span>${watched}/${films.length}</p>
        <p class="who-line roles-line">${roles.map(([k, n]) => `<span class="nw">${swatch(k)}${ROLE_LABEL[k]} (${n})</span>`).join("<br>")}</p>
        ${links ? `<p class="links under">${links}</p>` : ""}
      </div>
      ${info?.photo ? `<a class="photo-frame" ${info.tmdb ? `href="https://www.themoviedb.org/person/${info.tmdb}" target="_blank" rel="noopener" title="TMDB"` : ""} style="--src:url(https://image.tmdb.org/t/p/${photoSize}${info.photo})"><img class="photo" alt="" src="https://image.tmdb.org/t/p/${photoSize}${info.photo}" /></a>` : ""}
    </div>`;
}

function lineHtml(l: Line) {
  const info = peopleInfo[l.key];
  // the external link under their roles, as a film's are under its companies
  const links = info?.tmdb ? `<a href="https://www.themoviedb.org/person/${info.tmdb}" target="_blank" rel="noopener">TMDB</a>` : "";
  // their films below, newest first: year, title (each a link), and their role on it when they have several
  const all = new Map<string, FilmNode>();
  for (const n of [...l.films, ...(l.extra ?? [])]) all.set(n.m.id, n);
  const films = [...all.values()].sort((a, b) => b.t - a.t);
  const multi = new Set(films.flatMap((n) => l.roles.get(n.m.id) ?? [l.kind])).size > 1;
  return `${personHead(l, "w342", links)}
    <div class="scroll scrolls">
    <dl class="filmo">
      ${films
        .map((n) => {
          const roles = (l.roles.get(n.m.id) ?? [l.kind]).map((k) => ROLE_LABEL[k]).join(", ");
          return `<dt>${n.year}</dt><dd>${strip(n.m.user.played && !n.m.external ? "seen" : "unseen")}${library.byFilm.has(n.m.id) ? `<a href="#" class="person" data-film="${n.m.id}">${esc(n.m.title)}</a>` : esc(n.m.title)}${multi ? ` <span class="role">${esc(roles)}</span>` : ""}</dd>`;
        })
        .join("")}
    </dl>
    </div>`;
}

panelBody.addEventListener("click", (e) => {
  const to = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[data-go-film], a[data-go-line]");
  if (to) {
    e.preventDefault();
    isolateIso(to.dataset.goFilm ? { type: "film", id: to.dataset.goFilm } : { type: "line", key: to.dataset.goLine! });
    return;
  }
  const co = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[data-company]");
  if (co) {
    e.preventDefault();
    goCompany(co.dataset.company!);
    return;
  }
  const a = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[data-line], a[data-film]");
  if (!a) return;
  e.preventDefault();
  const t = panelTarget(a);
  // (someone or something not in this graph: nothing to pin, so it's opened instead)
  if (!t) return openPanelLink(a);
  // a second tap on what's pinned opens it (phones don't reliably send double-clicks: see hitAt)
  if (S.touchInput && S.lastPicked && sameTarget(S.lastPicked, t) && allPinned(t)) return openPanelLink(a);
  // pinned (or let go) as clicking it in the graph does; the panel stays as it is
  S.studioPinned = null;
  select(togglePin(t), false, t);
});
// Names and films in the panel act as in the graph: hovering one highlights it there, clicking pins it,
// double-clicking opens its graph.
/** A panel link's film or person in the current graph (null if they aren't in it). */
function panelTarget(a: HTMLElement): Target | null {
  if (a.dataset.line) {
    const line = S.graph.byPerson.get(a.dataset.line);
    return line ? { type: "line", line } : null;
  }
  const n = a.dataset.film ? S.graph.byFilm.get(a.dataset.film) : undefined;
  return n ? { type: "film", n } : null;
}
function openPanelLink(a: HTMLElement) {
  if (a.dataset.line) goPerson(a.dataset.line);
  else go({ type: "film", n: filmNode(a.dataset.film!)! });
}
panelBody.addEventListener("dblclick", (e) => {
  const a = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[data-line], a[data-film]");
  if (a) openPanelLink(a);
});
panelBody.addEventListener("pointerdown", (e) => (S.touchInput = e.pointerType === "touch"));
panelBody.addEventListener("mouseover", (e) => {
  const a = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[data-line], a[data-film]");
  requestHover(a ? panelTarget(a) : null);
});
panelBody.addEventListener("mouseleave", () => requestHover(null));

/** Panel for the isolation's center, always drawn from the full graph so it lists complete credits. */
/** Show a graph's card (the one showing, or with `goLink`, a film's or person's tapped in it on a phone: then with a
 *  link to their own graph, under their name, where it shows even with the card folded). */
export function showDetails(c: IsoCenter | null, goLink = false) {
  previewing = null;
  panel.classList.remove("temp");
  if (c?.type === "company") {
    panelBody.innerHTML = companyHtml(c.name);
    panel.classList.add("open");
    markOverflow();
    return;
  }
  const n = c?.type === "film" ? filmNode(c.id) : undefined;
  const l = c?.type === "line" ? personLine(c.key) : undefined;
  if (!n && !l) return; // nothing to show: keep showing the last one
  panelBody.innerHTML = n ? filmHtml(n) : lineHtml(l!);
  const cur = isoCenter();
  if (goLink && c && (!cur || isoKey(cur) !== isoKey(c)))
    panelBody.querySelector(".head")?.insertAdjacentHTML(
      "afterend",
      `<p class="go-graph">Go to <a href="#" data-go-${n ? "film" : "line"}="${esc(n ? n.m.id : l!.key)}">${esc(n ? n.m.title : l!.name)}’s graph</a></p>`,
    );
  panel.classList.add("open");
  panelBody.scrollTop = 0;
  markOverflow();
}
/** Whose card the panel is showing in place of the view's own, while they're hovered on the graph. */
export let previewing: string | null = null;
/** Show a hovered film's or person's card in the panel for as long as they're hovered (lifted on a heavier shadow,
 *  as it's only for the moment), then the view's own page again. */
export function previewCard(t: Target | null) {
  const key = t ? isoKey(toIso(t)) : null;
  if (key === previewing) return;
  const cur = isoCenter();
  if (!t || (cur && isoKey(cur) === key)) {
    if (previewing !== null) showDetails(cur);
    return;
  }
  const n = t.type === "film" ? filmNode(t.n.m.id) : undefined;
  const l = t.type === "line" ? personLine(t.line.key) : undefined;
  if (!n && !l) return;
  panelBody.innerHTML = n ? filmHtml(n) : lineHtml(l!);
  panel.classList.add("open", "temp");
  panelBody.scrollTop = 0;
  markOverflow();
  previewing = key;
}
/** The panel fades out at the bottom only when there's more of it than fits. */
function markOverflow() {
  const sc = panelBody;
  // fades at whichever ends have more text past them (the bottom one goes once you scroll to the end; a top one
  // appears once you've scrolled down)
  const more = sc.scrollHeight > sc.clientHeight + 1;
  sc.classList.toggle("overflowing", more && sc.scrollTop + sc.clientHeight < sc.scrollHeight - 1);
  sc.classList.toggle("scrolled", more && sc.scrollTop > 1);
}
panelBody.addEventListener("scroll", markOverflow, true);
new ResizeObserver(markOverflow).observe(panel);
// the text below the header is a link to the film's or person's TMDB page; links inside it (people, companies)
// still go where they point, and everything above it works as usual
panel.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  if (t.closest("a") || !t.closest(".scroll.linky")) return;
  const a = panelBody.querySelector<HTMLAnchorElement>(".links a");
  if (a) window.open(a.href, "_blank", "noopener");
});

