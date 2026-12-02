// Snapshot the Jellyfin Movies library into data/movies.json and cache posters.
// Usage: node scripts/sync.mjs [--no-images]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const DATA = join(ROOT, "data");
const POSTERS = join(DATA, "posters");

// --- config: env vars win, else celluloid.env (accepts "KEY=val" or "API: val") ---
function loadConfig() {
  const cfg = {
    url: process.env.JELLYFIN_URL || "https://jellyfin.loveactually.stream",
    key: process.env.JELLYFIN_API_KEY,
    user: process.env.JELLYFIN_USER || "zac",
    library: process.env.JELLYFIN_LIBRARY || "Movies",
  };
  const envPath = join(ROOT, "celluloid.env");
  if (!cfg.key && existsSync(envPath)) {
    for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z_]+)\s*[:=]\s*(.+?)\s*$/);
      if (!m) continue;
      const [, k, v] = m;
      if (k === "API" || k === "JELLYFIN_API_KEY") cfg.key = v;
      else if (k === "JELLYFIN_URL") cfg.url = v;
      else if (k === "JELLYFIN_USER") cfg.user = v;
      else if (k === "JELLYFIN_LIBRARY") cfg.library = v;
    }
  }
  if (!cfg.key) throw new Error("No API key: set JELLYFIN_API_KEY or add it to celluloid.env");
  cfg.url = cfg.url.replace(/\/$/, "");
  return cfg;
}

const cfg = loadConfig();
const headers = { Authorization: `MediaBrowser Token="${cfg.key}", Client="celluloid"` };

async function api(path) {
  const res = await fetch(cfg.url + path, { headers });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${path}`);
  return res.json();
}

const FIELDS = [
  "Overview", "Genres", "People", "Studios", "Tags", "ProductionLocations", "ProviderIds",
  "DateCreated", "Taglines", "PremiereDate", "OriginalTitle", "SortName", "MediaSources",
].join(",");

function slim(it) {
  const src = it.MediaSources?.[0];
  const video = src?.MediaStreams?.find((s) => s.Type === "Video");
  const audioLangs = [...new Set((src?.MediaStreams || [])
    .filter((s) => s.Type === "Audio" && s.Language).map((s) => s.Language))];
  return {
    id: it.Id,
    title: it.Name,
    originalTitle: it.OriginalTitle !== it.Name ? it.OriginalTitle ?? null : null,
    sortTitle: it.SortName,
    year: it.ProductionYear ?? null,
    premiere: it.PremiereDate ?? null,
    added: it.DateCreated ?? null,
    runtimeMin: it.RunTimeTicks ? Math.round(it.RunTimeTicks / 6e8) : null,
    rating: it.OfficialRating ?? null,
    community: it.CommunityRating ?? null,
    critic: it.CriticRating ?? null,
    genres: it.Genres ?? [],
    tags: it.Tags ?? [],
    countries: (it.ProductionLocations ?? []).filter(Boolean),
    studios: (it.Studios ?? []).map((s) => s.Name),
    people: (it.People ?? []).map((p) => ({ id: p.Id, name: p.Name, type: p.Type, role: p.Role || undefined })),
    overview: it.Overview ?? null,
    tagline: it.Taglines?.[0] ?? null,
    imdb: it.ProviderIds?.Imdb ?? null,
    tmdb: it.ProviderIds?.Tmdb ?? null,
    blurhash: it.ImageBlurHashes?.Primary?.[it.ImageTags?.Primary] ?? null,
    hasPoster: Boolean(it.ImageTags?.Primary),
    hasBackdrop: Boolean(it.BackdropImageTags?.length),
    file: src ? {
      container: src.Container ?? null,
      sizeMB: src.Size ? Math.round(src.Size / 2 ** 20) : null,
      width: video?.Width ?? null,
      height: video?.Height ?? null,
      codec: video?.Codec ?? null,
      hdr: video?.VideoRangeType && video.VideoRangeType !== "SDR" ? video.VideoRangeType : null,
      audioLangs,
    } : null,
    user: {
      played: it.UserData?.Played ?? false,
      playCount: it.UserData?.PlayCount ?? 0,
      lastPlayed: it.UserData?.LastPlayedDate ?? null,
      favorite: it.UserData?.IsFavorite ?? false,
      progress: it.UserData?.PlayedPercentage ?? null,
    },
  };
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

async function main() {
  const users = await api("/Users");
  const user = users.find((u) => u.Name.toLowerCase() === cfg.user.toLowerCase());
  if (!user) throw new Error(`User "${cfg.user}" not found`);
  const views = await api(`/Users/${user.Id}/Views`);
  const lib = views.Items.find((v) => v.Name === cfg.library);
  if (!lib) throw new Error(`Library "${cfg.library}" not found`);

  const PAGE = 200;
  const items = [];
  for (let start = 0; ; start += PAGE) {
    const q = `ParentId=${lib.Id}&IncludeItemTypes=Movie&Recursive=true&Fields=${FIELDS}` +
      `&EnableImageTypes=Primary,Backdrop&SortBy=SortName&StartIndex=${start}&Limit=${PAGE}`;
    const page = await api(`/Users/${user.Id}/Items?${q}`);
    items.push(...page.Items);
    process.stdout.write(`\rfetched ${items.length}/${page.TotalRecordCount}`);
    if (items.length >= page.TotalRecordCount || page.Items.length === 0) break;
  }
  console.log();

  const movies = items.map(slim);
  mkdirSync(DATA, { recursive: true });
  writeFileSync(join(DATA, "movies.json"), JSON.stringify({
    syncedAt: new Date().toISOString(), server: cfg.url, library: cfg.library, user: cfg.user, count: movies.length, movies,
  }));
  console.log(`wrote data/movies.json (${movies.length} movies)`);

  if (process.argv.includes("--no-images")) return;
  mkdirSync(POSTERS, { recursive: true });
  let done = 0, fetched = 0, failed = 0;
  const todo = movies.filter((m) => m.hasPoster);
  await pool(todo, 8, async (m) => {
    const out = join(POSTERS, `${m.id}.webp`);
    if (!existsSync(out)) {
      const res = await fetch(`${cfg.url}/Items/${m.id}/Images/Primary?maxWidth=342&quality=85&format=Webp`, { headers });
      if (res.ok) { writeFileSync(out, Buffer.from(await res.arrayBuffer())); fetched++; } else failed++;
    }
    if (++done % 50 === 0 || done === todo.length) process.stdout.write(`\rposters ${done}/${todo.length}`);
  });
  console.log(`\nposters: ${fetched} new, ${failed} failed`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
