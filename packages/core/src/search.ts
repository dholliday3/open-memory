import type { SearchHit } from "./interfaces.js";
import { stem } from "./stem.js";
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

/** How much a match by stem (billed, billing) or by prefix (bill, billable) counts beside the word itself. */
const STEM_MATCH = 0.9;
const PREFIX_MATCH = 0.5;
const ENGLISH = /^[a-z]+$/;

/** Porter turns a final y into i before it drops endings, so deploy and deployment would part without this. */
const root = (word: string) => stem(word).replace(/i$/, "y");

interface Words {
  exact: Set<string>;
  stems: Set<string>;
}

const wordsOf = (text: string): Words => {
  const words = terms(text);
  return { exact: new Set(words), stems: new Set(words.filter((w) => ENGLISH.test(w)).map(root)) };
};

/** 1 when the text has the word, less when it has only another form of it, 0 when it has neither. */
function matched(text: Words, word: string, stemmed: string | undefined): number {
  if (text.exact.has(word)) return 1;
  if (stemmed !== undefined && text.stems.has(stemmed)) return STEM_MATCH;
  if (word.length >= 3) for (const w of text.exact) if (w.startsWith(word)) return PREFIX_MATCH;
  return 0;
}

/**
 * Word-overlap search over titles, entities, tags, extra index keys and bodies. Deterministic. A word also
 * matches its other English forms, and with three or more letters the words it begins, as in Postgres.
 */
export function keywordSearch(
  notes: Array<{ note: Note; keys?: string[] }>,
  text: string,
  limit: number,
): SearchHit[] {
  const q = terms(text).map((word) => ({ word, stemmed: ENGLISH.test(word) ? root(word) : undefined }));
  if (q.length === 0) return [];
  const hits: SearchHit[] = [];
  for (const { note, keys = [] } of notes) {
    const title = wordsOf(note.title);
    const tagged = wordsOf([note.entity ?? "", ...note.tags, ...keys].join(" "));
    const body = wordsOf(note.body);
    let score = 0;
    for (const { word, stemmed } of q)
      score +=
        3 * matched(title, word, stemmed) + 2 * matched(tagged, word, stemmed) + matched(body, word, stemmed);
    if (score > 0) hits.push({ id: note.id, score: score / q.length });
  }
  return hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
}
