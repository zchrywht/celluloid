export interface Person {
  id: string;
  name: string;
  type: "Actor" | "Director" | "Writer" | "Producer" | string;
  role?: string;
}

export interface Movie {
  id: string;
  title: string;
  originalTitle: string | null;
  year: number | null;
  premiere: string | null;
  runtimeMin: number | null;
  rating: string | null;
  community: number | null;
  critic: number | null;
  genres: string[];
  tags: string[];
  countries: string[];
  studios: string[];
  people: Person[];
  overview: string | null;
  tagline: string | null;
  imdb: string | null;
  tmdb: string | null;
  /** true for films pulled from TMDB that aren't in the library */
  external?: boolean;
  votes?: number; // TMDB vote count (external films)
  franchise?: boolean; // in a franchise (scripts/franchises.mjs): always on the chart, whatever its votes
  hasPoster: boolean;
  user: { played: boolean; playCount: number; lastPlayed: string | null; favorite: boolean; progress: number | null };
}

export interface Library {
  syncedAt: string;
  /** Jellyfin server URL (for "Open in Jellyfin" links); empty for corpora that aren't a Jellyfin library */
  server: string;
  /** the corpus's name, and how it words "watched" and "not in the corpus" (defaults: a personal library) */
  name?: string;
  words?: { watched?: string; missing?: string };
  count: number;
  movies: Movie[];
}

export interface Director {
  id: string;
  name: string;
  films: Movie[]; // sorted by year
  first: number;
  last: number;
}
