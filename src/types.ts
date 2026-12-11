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
  /** true for films pulled from TMDB that aren't in the corpus */
  external?: boolean;
  votes?: number; // TMDB vote count (external films)
  franchise?: boolean; // in a franchise (scripts/franchises.mjs): always on the chart, whatever its votes
  hasPoster: boolean;
  user: { played: boolean; playCount: number; lastPlayed: string | null; favorite: boolean; progress: number | null };
}
