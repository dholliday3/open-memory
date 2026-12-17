import type { SearchHit } from "./interfaces.js";
import type { Note } from "./types.js";

const WORD = /[\p{L}\p{N}]+/gu;
const STOP = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "the",
  "to",
  "was",
  "what",
  "with",
]);

export function terms(text: string): string[] {
  return [...new Set((text.toLowerCase().match(WORD) ?? []).filter((w) => !STOP.has(w)))];
}

/** Word-overlap search over titles, entities, tags, extra index keys and bodies. Deterministic. */
export function keywordSearch(
  notes: Array<{ note: Note; keys?: string[] }>,
  text: string,
  limit: number,
): SearchHit[] {
  const q = terms(text);
  if (q.length === 0) return [];
  const hits: SearchHit[] = [];
  for (const { note, keys = [] } of notes) {
    const title = new Set(terms(note.title));
    const tagged = new Set(terms([note.entity ?? "", ...note.tags, ...keys].join(" ")));
    const body = new Set(terms(note.body));
    let score = 0;
    for (const w of q) score += (title.has(w) ? 3 : 0) + (tagged.has(w) ? 2 : 0) + (body.has(w) ? 1 : 0);
    if (score > 0) hits.push({ id: note.id, score: score / q.length });
  }
  return hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
}
