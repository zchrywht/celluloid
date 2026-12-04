// Company families: credited names that count as one company for the chart (zones, search, the company menu,
// company views), though the sources keep them apart: production and distribution arms, parents and labels, and
// old and new names. The film panel still shows each film's exact credits.
//
// Hand-made on purpose (matching names automatically merged unrelated companies). Add a line to extend it: the
// first pattern that matches a credited name gives its family name.
const FAMILIES: [RegExp, string][] = [
  [/^(the )?walt disney|^disney\b|^buena vista (pictures|distribution|film distribution)/i, "Walt Disney Pictures"],
  [/^marvel\b/i, "Marvel Studios"],
  [/^dc( films| studios| entertainment| comics)?$/i, "DC Studios"],
  [/^pixar\b/i, "Pixar"],
  [/^lucasfilm\b/i, "Lucasfilm"],
  [/^warner (bros|brothers)\b|^warner home video/i, "Warner Bros."],
  [/^new line\b/i, "New Line Cinema"],
  [/^universal (pictures|studios|international|city studios|pictures international)\b|^universal$/i, "Universal Pictures"],
  [/^paramount\b/i, "Paramount Pictures"],
  [/^(20th|twentieth) century\b/i, "20th Century Studios"],
  [/^(fox )?searchlight\b/i, "Searchlight Pictures"],
  [/^columbia pictures\b|^columbia$/i, "Columbia Pictures"],
  [/^sony pictures (releasing|entertainment|motion picture group)\b/i, "Sony Pictures"],
  [/^tri-?star pictures\b/i, "TriStar Pictures"],
  [/^metro-goldwyn-mayer\b|^mgm\b/i, "Metro-Goldwyn-Mayer"],
  [/^united artists\b/i, "United Artists"],
  [/^lions ?gate\b/i, "Lionsgate"],
  [/^dreamworks (pictures|skg)\b|^dreamworks$/i, "DreamWorks Pictures"],
  [/^miramax\b/i, "Miramax"],
  [/^focus features\b/i, "Focus Features"],
  [/^amblin\b/i, "Amblin Entertainment"],
  [/^rko\b/i, "RKO Radio Pictures"],
  [/^orion pictures\b/i, "Orion Pictures"],
  [/^studio ?canal\b/i, "StudioCanal"],
  [/^toho\b/i, "Toho"],
];

const cache = new Map<string, string>();
/** The company family a credited name belongs to (the name itself if it's in none). */
export function companyFamily(name: string): string {
  let f = cache.get(name);
  if (f === undefined) {
    f = FAMILIES.find(([re]) => re.test(name.trim()))?.[1] ?? name;
    cache.set(name, f);
  }
  return f;
}
