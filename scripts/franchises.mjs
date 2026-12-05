// Franchises: each a list of films, from TMDB collections, keywords (the MCU, the DCEU) and single films added by
// title, erring on the side of inclusion (spinoffs, remakes, reboots). Films not in the corpus get full credits,
// so they join everyone's lines. Writes data/<db>/franchises.json:
//   { franchises: [{ name, films: [tmdb id] }], films: { "<tmdb id>": { tmdb, title, originalTitle, date,
//     overview, votes, rating, people } } }   (films: only those not in the corpus)
// Caches: data/tmdb-franchise/ (collections, keyword pages, searches) and data/tmdb/<id>.json (credits, shared
// with tmdb-directors.mjs).
// Usage: node scripts/franchises.mjs [--db blankcheck]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ROOT, DATA, DB_DIR, personIds } from "./db.mjs";

const FR = [
  // ---- covered on the show, at least in part
  { name: "James Bond", collections: [645], movies: [["Never Say Never Again", 1983]] }, // (not the 1967 Casino Royale)
  { name: "Marvel Cinematic Universe", keywords: [180547] },
  { name: "DC Extended Universe", keywords: [229266] },
  {
    name: "Batman",
    collections: [120794, 263, 948485],
    movies: [["Batman", 1966], ["Batman: Mask of the Phantasm", 1993], ["The Lego Batman Movie", 2017], ["Batman v Superman: Dawn of Justice", 2016], ["Justice League", 2017], ["Zack Snyder's Justice League", 2021]],
  },
  { name: "Superman", collections: [8537, 1540907], movies: [["Superman Returns", 2006], ["Man of Steel", 2013], ["Batman v Superman: Dawn of Justice", 2016]] },
  { name: "Spider-Man", collections: [556, 125574, 531241, 573436] },
  { name: "Resident Evil", collections: [17255], movies: [["Resident Evil: Welcome to Raccoon City", 2021], ["Resident Evil", 2026]] },
  { name: "Alien", collections: [8091, 1434946, 135416, 115762] },
  { name: "Predator", collections: [399, 115762], movies: [["Prey", 2022], ["Predator: Killer of Killers", 2025], ["Predator: Badlands", 2025]] },
  { name: "The Terminator", collections: [528] },
  { name: "RoboCop", collections: [5547], movies: [["RoboCop", 2014]] },
  { name: "Planet of the Apes", collections: [1709, 173710], movies: [["Planet of the Apes", 2001]] },
  { name: "Star Trek", collections: [151, 115570, 115575] },
  { name: "Mission: Impossible", collections: [87359] },
  { name: "Star Wars", collections: [10], movies: [["Rogue One: A Star Wars Story", 2016], ["Solo: A Star Wars Story", 2018], ["Star Wars: The Clone Wars", 2008], ["The Mandalorian and Grogu", 2026]] },
  { name: "Jurassic Park", collections: [328] },
  { name: "Indiana Jones", collections: [84] },
  { name: "Mad Max", collections: [8945], movies: [["Furiosa: A Mad Max Saga", 2024]] },
  { name: "The Matrix", collections: [2344] },
  { name: "Toy Story", collections: [10194], movies: [["Lightyear", 2022]] },
  { name: "Halloween", collections: [91361] },
  { name: "Evil Dead", collections: [1960, 1826734] },
  { name: "Teenage Mutant Ninja Turtles", collections: [1582, 401562], movies: [["Teenage Mutant Ninja Turtles: Mutant Mayhem", 2023]] },
  { name: "Riddick", collections: [2794] },
  { name: "Back to the Future", collections: [264] },
  { name: "Die Hard", collections: [1570] },
  { name: "Ocean's", collections: [304], movies: [["Ocean's Eleven", 1960]] },
  { name: "Men in Black", collections: [86055] },
  { name: "Austin Powers", collections: [1006] },
  { name: "Ghostbusters", collections: [2980] },
  { name: "Look Who's Talking", collections: [9521] },
  { name: "Jaws", collections: [2366] },
  // ---- likely to be covered
  { name: "X-Men", collections: [748, 448150, 453993], movies: [["The New Mutants", 2020]] },
  { name: "Wizarding World", collections: [1241, 435259] },
  { name: "The Hunger Games", collections: [131635, 1701563] },
  { name: "Middle-earth", collections: [119, 121938], movies: [["The Lord of the Rings", 1978], ["The Lord of the Rings: The War of the Rohirrim", 2024]] },
  { name: "Pirates of the Caribbean", collections: [295] },
  { name: "Fast & Furious", collections: [9485], movies: [["Fast & Furious Presents: Hobbs & Shaw", 2019]] },
  { name: "John Wick", collections: [404609], movies: [["Ballerina", 2025]] },
  { name: "Bourne", collections: [31562] },
  { name: "Rocky", collections: [1575, 553717] },
  // (TMDB's MonsterVerse collections are empty, and its "Godzilla Collection" is the MonsterVerse's Godzillas)
  { name: "MonsterVerse", movies: [["Godzilla", 2014], ["Kong: Skull Island", 2017], ["Godzilla: King of the Monsters", 2019], ["Godzilla vs. Kong", 2021], ["Godzilla x Kong: The New Empire", 2024]] },
  { name: "Godzilla (Toho)", collections: [374509, 374511, 374512], movies: [["Shin Godzilla", 2016], ["Godzilla Minus One", 2023]] },
  { name: "Transformers", collections: [8650], movies: [["The Transformers: The Movie", 1986], ["Transformers One", 2024]] },
  { name: "Twilight", collections: [33514] },
  { name: "Shrek", collections: [2150, 94602] },
  { name: "Dune", collections: [726871], movies: [["Dune", 1984]] },
  // ---- often discussed
  { name: "Friday the 13th", collections: [9735], movies: [["Freddy vs. Jason", 2003]] },
  { name: "A Nightmare on Elm Street", collections: [8581], movies: [["Freddy vs. Jason", 2003], ["A Nightmare on Elm Street", 2010]] },
  { name: "The Texas Chain Saw Massacre", collections: [111751, 425175] },
  { name: "Scream", collections: [2602] },
  { name: "Saw", collections: [656] },
  { name: "Child's Play", collections: [10455] },
  { name: "Hellraiser", collections: [8917] },
  { name: "Final Destination", collections: [8864] },
  { name: "The Conjuring Universe", collections: [313086, 402074, 968052], movies: [["The Curse of La Llorona", 2019]] },
  { name: "Rambo", collections: [5039] },
  { name: "Lethal Weapon", collections: [945] },
  { name: "Police Academy", collections: [9338] },
  { name: "National Lampoon's Vacation", search: "National Lampoon's Vacation" },
  // ---- Special Features March Madness: covered
  { name: "Tabletop Games", movies: [["Clue", 1985], ["Dungeons & Dragons", 2000], ["Battleship", 2012], ["Ouija", 2014], ["Ouija: Origin of Evil", 2016], ["Dungeons & Dragons: Honor Among Thieves", 2023]] },
  { name: "Dracula", movies: [["Dracula", 1931], ["Horror of Dracula", 1958], ["Dracula", 1979], ["Bram Stoker's Dracula", 1992], ["Dracula 2000", 2000], ["Dracula Untold", 2014], ["Dracula", 2025]] },
  { name: "Andrew Lloyd Webber", movies: [["Jesus Christ Superstar", 1973], ["Evita", 1996], ["The Phantom of the Opera", 2004], ["Cats", 2019]] },
  { name: "Oz", movies: [["The Wizard of Oz", 1939], ["The Wiz", 1978], ["Return to Oz", 1985], ["Oz the Great and Powerful", 2013], ["Wicked", 2024], ["Wicked: For Good", 2025]] },
  { name: "Mortal Kombat", movies: [["Mortal Kombat", 1995], ["Mortal Kombat: Annihilation", 1997], ["Mortal Kombat", 2021], ["Mortal Kombat II", 2026]] },
  {
    name: "The Mummy",
    movies: [["The Mummy", 1932], ["The Mummy's Hand", 1940], ["The Mummy's Tomb", 1942], ["The Mummy's Ghost", 1944], ["The Mummy's Curse", 1944], ["The Mummy", 1959],
      ["The Mummy", 1999], ["The Mummy Returns", 2001], ["The Scorpion King", 2002], ["The Mummy: Tomb of the Dragon Emperor", 2008], ["The Mummy", 2017]],
  },
  { name: "Qatsi Trilogy", docs: true, movies: [["Koyaanisqatsi", 1982], ["Powaqqatsi", 1988], ["Naqoyqatsi", 2002]] },
  { name: "90s Indie Comics", movies: [["The Mask", 1994], ["The Crow", 1994], ["Tank Girl", 1995], ["Judge Dredd", 1995], ["Barb Wire", 1996], ["Spawn", 1997], ["Mystery Men", 1999], ["Dredd", 2012]] },
  { name: "The Jelly Trilogy", movies: [["Analyze This", 1999], ["Mickey Blue Eyes", 1999], ["Analyze That", 2002]] },
  { name: "Hotel Transylvania", search: "Hotel Transylvania" },
  // ---- Special Features March Madness: not covered (yet)
  { name: "The Apu Trilogy", movies: [["Pather Panchali", 1955], ["Aparajito", 1956], ["The World of Apu", 1959]] },
  { name: "Antoine Doinel", movies: [["The 400 Blows", 1959], ["Stolen Kisses", 1968], ["Bed and Board", 1970], ["Love on the Run", 1979]] },
  { name: "Three Colours", movies: [["Three Colors: Blue", 1993], ["Three Colors: White", 1994], ["Three Colors: Red", 1994]] },
  { name: "Six Moral Tales", movies: [["Suzanne's Career", 1963], ["La Collectionneuse", 1967], ["My Night at Maud's", 1969], ["Claire's Knee", 1970], ["Love in the Afternoon", 1972]] },
  { name: "The Before Trilogy", movies: [["Before Sunrise", 1995], ["Before Sunset", 2004], ["Before Midnight", 2013]] },
  { name: "The Dollars Trilogy", movies: [["A Fistful of Dollars", 1964], ["For a Few Dollars More", 1965], ["The Good, the Bad and the Ugly", 1966]] },
  { name: "The Exorcist", search: "The Exorcist", movies: [["Dominion: Prequel to the Exorcist", 2005], ["The Exorcist: Believer", 2023]] },
  { name: "The Fly", movies: [["The Fly", 1958], ["Return of the Fly", 1959], ["Curse of the Fly", 1965], ["The Fly", 1986], ["The Fly II", 1989]] },
  {
    name: "Frankenstein",
    movies: [["Frankenstein", 1931], ["Bride of Frankenstein", 1935], ["Son of Frankenstein", 1939], ["The Ghost of Frankenstein", 1942], ["Frankenstein Meets the Wolf Man", 1943],
      ["House of Frankenstein", 1944], ["The Curse of Frankenstein", 1957], ["Young Frankenstein", 1974], ["Mary Shelley's Frankenstein", 1994], ["Frankenstein", 2025]],
  },
  { name: "Body Snatchers", movies: [["Invasion of the Body Snatchers", 1956], ["Invasion of the Body Snatchers", 1978], ["Body Snatchers", 1993], ["The Invasion", 2007]] },
  { name: "Psycho", movies: [["Psycho", 1960], ["Psycho II", 1983], ["Psycho III", 1986], ["Psycho", 1998]] },
  {
    name: "Living Dead",
    movies: [["Night of the Living Dead", 1968], ["Dawn of the Dead", 1978], ["Day of the Dead", 1985], ["Night of the Living Dead", 1990], ["Dawn of the Dead", 2004],
      ["Land of the Dead", 2005], ["Diary of the Dead", 2007], ["Survival of the Dead", 2009]],
  },
  { name: "Blair Witch", movies: [["The Blair Witch Project", 1999], ["Book of Shadows: Blair Witch 2", 2000], ["Blair Witch", 2016]] },
  { name: "The Ring", movies: [["Ring", 1998], ["Ring 2", 1999], ["The Ring", 2002], ["The Ring Two", 2005], ["Rings", 2017]] },
  { name: "The Purge", search: "The Purge" },
  { name: "Cube", movies: [["Cube", 1997], ["Cube 2: Hypercube", 2002], ["Cube Zero", 2004]] },
  { name: "Dirty Harry", search: "Dirty Harry" },
  { name: "The Equalizer", search: "The Equalizer" },
  { name: "Highlander", search: "Highlander" },
  { name: "Jack Ryan", search: "Jack Ryan" },
  { name: "Robert Langdon", search: "Robert Langdon" },
  { name: "The Karate Kid", search: "The Karate Kid", movies: [["The Karate Kid", 2010], ["Karate Kid: Legends", 2025]] },
  { name: "Tomb Raider", search: "Lara Croft: Tomb Raider", movies: [["Tomb Raider", 2018]] },
  { name: "Conan", movies: [["Conan the Barbarian", 1982], ["Conan the Destroyer", 1984], ["Red Sonja", 1985], ["Conan the Barbarian", 2011]] },
  { name: "Universal Soldier", search: "Universal Soldier" },
  { name: "Shaft", movies: [["Shaft", 1971], ["Shaft's Big Score!", 1972], ["Shaft in Africa", 1973], ["Shaft", 2000], ["Shaft", 2019]] },
  { name: "The Toxic Avenger", search: "The Toxic Avenger", movies: [["The Toxic Avenger", 2023]] },
  { name: "Police Story", search: "Police Story" },
  { name: "Jumanji", movies: [["Jumanji", 1995], ["Zathura: A Space Adventure", 2005], ["Jumanji: Welcome to the Jungle", 2017], ["Jumanji: The Next Level", 2019]] },
  { name: "Spy Kids", search: "Spy Kids", movies: [["Spy Kids: Armageddon", 2023]] },
  { name: "Rugrats", search: "Rugrats" },
  { name: "Cars", search: "Cars", movies: [["Planes", 2013], ["Planes: Fire & Rescue", 2014]] },
  { name: "Alvin and the Chipmunks", search: "Alvin and the Chipmunks" },
  { name: "LEGO", movies: [["The Lego Movie", 2014], ["The Lego Batman Movie", 2017], ["The Lego Ninjago Movie", 2017], ["The Lego Movie 2: The Second Part", 2019]] },
  {
    name: "The Muppets",
    movies: [["The Muppet Movie", 1979], ["The Great Muppet Caper", 1981], ["The Muppets Take Manhattan", 1984], ["The Muppet Christmas Carol", 1992], ["Muppet Treasure Island", 1996],
      ["Muppets from Space", 1999], ["The Muppets", 2011], ["Muppets Most Wanted", 2014]],
  },
  { name: "The Mighty Ducks", search: "The Mighty Ducks" },
  { name: "The Addams Family", movies: [["The Addams Family", 1991], ["Addams Family Values", 1993], ["The Addams Family", 2019], ["The Addams Family 2", 2021]] },
  { name: "American Pie", search: "American Pie" },
  { name: "Bill & Ted", search: "Bill & Ted" },
  { name: "The Naked Gun", search: "The Naked Gun", movies: [["The Naked Gun", 2025]] },
  { name: "Monty Python", movies: [["And Now for Something Completely Different", 1971], ["Monty Python and the Holy Grail", 1975], ["Life of Brian", 1979], ["The Meaning of Life", 1983]] },
  {
    name: "The Marx Brothers",
    movies: [["The Cocoanuts", 1929], ["Animal Crackers", 1930], ["Monkey Business", 1931], ["Horse Feathers", 1932], ["Duck Soup", 1933], ["A Night at the Opera", 1935],
      ["A Day at the Races", 1937], ["Room Service", 1938], ["At the Circus", 1939], ["Go West", 1940], ["The Big Store", 1941], ["A Night in Casablanca", 1946], ["Love Happy", 1949]],
  },
  { name: "Ernest", search: "Ernest" },
  {
    name: "Cheech & Chong",
    movies: [["Up in Smoke", 1978], ["Cheech & Chong's Next Movie", 1980], ["Nice Dreams", 1981], ["Things Are Tough All Over", 1982], ["Still Smokin", 1983], ["Cheech & Chong's The Corsican Brothers", 1984]],
  },
  { name: "Arthur", movies: [["Arthur", 1981], ["Arthur 2: On the Rocks", 1988], ["Arthur", 2011]] },
  { name: "Oh, God!", movies: [["Oh, God!", 1977], ["Oh, God! Book II", 1980], ["Oh, God! You Devil", 1984]] },
  { name: "Major League", search: "Major League" },
  { name: "Barbershop", movies: [["Barbershop", 2002], ["Barbershop 2: Back in Business", 2004], ["Beauty Shop", 2005], ["Barbershop: The Next Cut", 2016]] },
  { name: "Bridget Jones", search: "Bridget Jones" },
  { name: "Magic Mike", search: "Magic Mike" },
  { name: "My Big Fat Greek Wedding", search: "My Big Fat Greek Wedding" },
  { name: "High School Musical", search: "High School Musical" },
  { name: "Airport", search: "Airport" },
  {
    name: "Hercule Poirot",
    movies: [["Murder on the Orient Express", 1974], ["Death on the Nile", 1978], ["Evil Under the Sun", 1982], ["Murder on the Orient Express", 2017], ["Death on the Nile", 2022], ["A Haunting in Venice", 2023]],
  },
  { name: "Sony's Spider-Man Universe", movies: [["Venom", 2018], ["Venom: Let There Be Carnage", 2021], ["Morbius", 2022], ["Madame Web", 2024], ["Venom: The Last Dance", 2024], ["Kraven the Hunter", 2024]] },
  {
    name: "Asterix & Obelix",
    movies: [["Asterix & Obelix Take On Caesar", 1999], ["Asterix & Obelix: Mission Cleopatra", 2002], ["Asterix at the Olympic Games", 2008], ["Asterix & Obelix: God Save Britannia", 2012], ["Asterix & Obelix: The Middle Kingdom", 2023]],
  },
];
// Studios whose every film joins the chart, as franchise films do (but not a franchise: they're found as studios)
const STUDIOS = [{ name: "Happy Madison Productions", tmdb: 878 }];

const CACHE = join(DATA, "tmdb-franchise");
mkdirSync(CACHE, { recursive: true });
mkdirSync(join(DATA, "tmdb"), { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function tmdbKey() {
  if (process.env.TMDB_API_KEY) return process.env.TMDB_API_KEY.trim();
  const envPath = join(ROOT, "celluloid.env");
  if (existsSync(envPath))
    for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*(TMDB_API_KEY|TMDB_TOKEN|TMDB)\s*[:=]\s*(.+?)\s*$/);
      if (m) return m[2];
    }
  return null;
}
const key = tmdbKey();
if (!key) throw new Error("No TMDB_API_KEY in environment or celluloid.env");
const bearer = key.startsWith("eyJ");
async function tmdb(path, q = {}) {
  const u = new URL(`https://api.themoviedb.org/3${path}`);
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  if (!bearer) u.searchParams.set("api_key", key);
  for (let attempt = 0; attempt < 6; attempt++) {
    let res;
    try {
      res = await fetch(u, { headers: bearer ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(30000) });
    } catch {
      await sleep(2000);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      await sleep((+res.headers.get("retry-after") || 2) * 1000);
      continue;
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`TMDB ${res.status} for ${path}`);
    return res.json();
  }
  throw new Error(`TMDB kept failing for ${path}`);
}
async function cached(name, fetcher) {
  const file = join(CACHE, `${name.replace(/[^\w.-]+/g, "_")}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const d = await fetcher();
  writeFileSync(file, JSON.stringify(d));
  return d;
}
const slim = (m) => ({
  tmdb: String(m.id), title: m.title, originalTitle: m.original_title, date: m.release_date || null,
  overview: m.overview || null, votes: m.vote_count ?? 0, rating: m.vote_average ?? 0,
});

const today = new Date().toISOString().slice(0, 10);
const info = new Map(); // tmdb id -> slim film
/** A film's details (runtime, genres, poster), in the same cache as posters.mjs. */
mkdirSync(join(DATA, "tmdb-movie"), { recursive: true });
async function details(id) {
  const file = join(DATA, "tmdb-movie", `${id}.json`);
  if (existsSync(file)) {
    const c = JSON.parse(readFileSync(file, "utf8"));
    if (c && "poster" in c) return c;
  }
  const d = await tmdb(`/movie/${id}`);
  if (!d) return null;
  const s = {
    title: d.title, original_title: d.original_title, release_date: d.release_date, runtime: d.runtime,
    genres: (d.genres ?? []).map((g) => g.name), overview: d.overview, tagline: d.tagline, imdb_id: d.imdb_id,
    companies: (d.production_companies ?? []).map((c) => c.name), countries: (d.production_countries ?? []).map((c) => c.name),
    vote_count: d.vote_count, vote_average: d.vote_average, poster: d.poster_path || null,
  };
  writeFileSync(file, JSON.stringify(s));
  return s;
}
const out = [];
for (const fr of FR) {
  const f = fr;
  const ids = new Set();
  const add = (m) => {
    if (!m?.id) return;
    const s = slim(m);
    if (!s.date || s.date > today) return; // (released films only)
    info.set(s.tmdb, s);
    ids.add(s.tmdb);
  };
  for (const c of f.collections ?? []) for (const m of (await cached(`collection-${c}`, () => tmdb(`/collection/${c}`)))?.parts ?? []) add(m);
  for (const k of f.keywords ?? []) {
    for (let page = 1; page < 20; page++) {
      const d = await cached(`keyword-${k}-${page}`, () => tmdb("/discover/movie", { with_keywords: k, page, sort_by: "primary_release_date.asc" }));
      for (const m of d?.results ?? []) add(m);
      if (!d || page >= d.total_pages) break;
    }
  }
  if (f.search) {
    const c = (await cached(`search-collection-${f.search}`, () => tmdb("/search/collection", { query: f.search })))?.results?.[0];
    if (c) for (const m of (await cached(`collection-${c.id}`, () => tmdb(`/collection/${c.id}`)))?.parts ?? []) add(m);
  }
  for (const [title, year] of f.movies ?? []) {
    const r = await cached(`search-${title}-${year}`, () => tmdb("/search/movie", { query: title, year }));
    // (the year's own film first: searching by year also finds older films re-released that year)
    const res = r?.results ?? [];
    const same = (x) => x.title.toLowerCase() === title.toLowerCase();
    const m = res.find((x) => same(x) && x.release_date?.startsWith(String(year))) ?? res.find(same) ?? res[0];
    if (!m) console.log(`  ${f.name}: no match for ${title} (${year})`);
    add(m);
  }
  // (no shorts, 40 minutes or less, and no documentaries: the MCU keyword brings its one-shots and making-ofs)
  for (const id of [...ids]) {
    const d = await details(id);
    const f = info.get(id);
    if (d) Object.assign(f, { runtime: d.runtime || null, poster: d.poster, imdb: d.imdb_id || null, companies: d.companies });
    if ((d?.runtime && d.runtime <= 40) || (d?.genres?.includes("Documentary") && !fr.docs) || /podcast/i.test(f.title)) ids.delete(id);
  }
  const films = [...ids].sort((a, b) => (info.get(a).date < info.get(b).date ? -1 : 1));
  out.push({ name: f.name, films });
  console.log(`${f.name} (${films.length}): ${films.map((id) => `${info.get(id).title} ${info.get(id).date.slice(0, 4)}`).join("; ")}`);
}

// every film of the STUDIOS (released, no shorts or documentaries)
const extra = new Set();
for (const st of STUDIOS) {
  const ids = [];
  for (let page = 1; page < 20; page++) {
    const d = await cached(`company-${st.tmdb}-${page}`, () => tmdb("/discover/movie", { with_companies: st.tmdb, page, sort_by: "primary_release_date.asc" }));
    for (const m of d?.results ?? []) {
      const s = slim(m);
      if (!s.date || s.date > today) continue;
      const det = await details(s.tmdb);
      if (!det || (det.runtime && det.runtime <= 40) || det.genres?.includes("Documentary") || /^Adam Sandler:/.test(s.title)) continue; // (nor stand-up specials)
      info.set(s.tmdb, Object.assign(info.get(s.tmdb) ?? s, { runtime: det.runtime || null, poster: det.poster, imdb: det.imdb_id || null, companies: det.companies }));
      extra.add(s.tmdb);
      ids.push(`${s.title} ${s.date.slice(0, 4)}`);
    }
    if (!d || page >= d.total_pages) break;
  }
  console.log(`${st.name} (${ids.length}): ${ids.join("; ")}`);
}

// full credits for films not in the corpus (the same people mapping as tmdb-directors.mjs, so lines join up)
const JOBS = {
  Director: "Director", "Director of Photography": "Cinematographer", Editor: "Editor", "Original Music Composer": "Composer",
  Music: "Composer", "Costume Design": "Costume Designer", "Production Design": "Production Designer", Producer: "Producer",
  Casting: "Casting Director", "Casting Director": "Casting Director", "Visual Effects Supervisor": "Visual Effects Supervisor",
};
async function credits(id) {
  const file = join(DATA, "tmdb", `${id}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const d = await tmdb(`/movie/${id}/credits`);
  if (!d) return null;
  const s = {
    crew: d.crew.map((c) => ({ id: c.id, name: c.name, job: c.job, department: c.department })),
    cast: d.cast.map((c) => ({ id: c.id, name: c.name, character: c.character, order: c.order })),
  };
  writeFileSync(file, JSON.stringify(s));
  return s;
}
const lib = JSON.parse(readFileSync(join(DB_DIR, "movies.json"), "utf8"));
const have = new Set(lib.movies.map((m) => m.tmdb).filter(Boolean));
const pid = personIds(lib.movies);
const kept = new Set([...out.flatMap((f) => f.films), ...extra]);
const todo = [...info.values()].filter((f) => kept.has(f.tmdb) && !have.has(f.tmdb));
const films = {};
let k = 0, done = 0;
await Promise.all(
  Array.from({ length: 8 }, async () => {
    while (k < todo.length) {
      const f = todo[k++];
      const c = await credits(f.tmdb);
      const people = [];
      const seen = new Set();
      const put = (x, type) => {
        const id = pid(x);
        if (seen.has(`${type}:${id}`)) return;
        seen.add(`${type}:${id}`);
        people.push({ id, name: x.name, type });
      };
      if (c) {
        for (const x of c.crew) {
          if (JOBS[x.job]) put(x, JOBS[x.job]);
          else if (x.department === "Writing") put(x, "Writer");
        }
        for (const x of [...c.cast].sort((a, b) => a.order - b.order)) put(x, "Actor");
      }
      films[f.tmdb] = { ...f, people };
      if (++done % 100 === 0 || done === todo.length) console.log(`credits ${done}/${todo.length}`);
    }
  }),
);
writeFileSync(join(DB_DIR, "franchises.json"), JSON.stringify({ franchises: out, films }));
console.log(`franchises.json: ${out.length} franchises, ${kept.size} films (${todo.length} not in the corpus)`);
