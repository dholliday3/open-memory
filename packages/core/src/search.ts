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

/** How much another form of a word (billed for billing) or a longer word it starts (bill, billable) counts. */
const STEM_MATCH = 0.9;
const PREFIX_MATCH = 0.5;
/**
 * The same when some note has the word itself, so "billing" isn't lost among notes about Bill: low enough that a
 * look-alike in a title, the tags and the body together stays below the word once in a body.
 */
const BESIDE_THE_WORD = 0.15;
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
function matched(text: Words, word: string, stemmed: string | undefined, weight: number): number {
  if (text.exact.has(word)) return 1;
  if (stemmed !== undefined && text.stems.has(stemmed)) return weight;
  if (word.length >= 3)
    for (const w of text.exact) if (w.startsWith(word)) return Math.min(weight, PREFIX_MATCH);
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
  const read = notes.map(({ note, keys = [] }) => ({
    id: note.id,
    title: wordsOf(note.title),
    tagged: wordsOf([note.entity ?? "", ...note.tags, ...keys].join(" ")),
    body: wordsOf(note.body),
  }));
  const q = terms(text).map((word) => ({
    word,
    stemmed: ENGLISH.test(word) ? root(word) : undefined,
    weight: read.some((n) => [n.title, n.tagged, n.body].some((t) => t.exact.has(word)))
      ? BESIDE_THE_WORD
      : STEM_MATCH,
  }));
  if (q.length === 0) return [];
  const hits: SearchHit[] = [];
  for (const { id, title, tagged, body } of read) {
    let score = 0;
    for (const { word, stemmed, weight } of q)
      score +=
        3 * matched(title, word, stemmed, weight) +
        2 * matched(tagged, word, stemmed, weight) +
        matched(body, word, stemmed, weight);
    if (score > 0) hits.push({ id, score: score / q.length });
  }
  return hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
}
