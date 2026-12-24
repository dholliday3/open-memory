import { stem } from "@dholliday3/open-memory-core";

/**
 * Long-conversation question answering, the shape LoCoMo and LongMemEval share: conversations made of
 * dated sessions, and questions about them. Each benchmark's adapter turns its file into this shape and
 * keeps its own prompts and scoring.
 */

export interface Turn {
  speaker: string;
  text: string;
  /** A caption for an image the speaker shared (LoCoMo). */
  caption?: string;
}

export interface Session {
  id: string;
  /** The date as the dataset writes it, such as "1:56 pm on 8 May, 2023". */
  date: string;
  turns: Turn[];
}

export interface Question {
  id: string;
  question: string;
  /** The reference answer, or for an unanswerable question the explanation. */
  answer: string;
  /** The benchmark's own category name, such as `temporal` or `knowledge-update`. */
  category: string;
  /** When the question is asked, where the benchmark gives one. */
  date?: string;
  /** The question has no answer in the conversation. */
  abstain?: boolean;
  /** LoCoMo's adversarial questions: the wrong answer offered beside "Not mentioned". */
  distractor?: string;
}

export interface Conversation {
  id: string;
  sessions: Session[];
  questions: Question[];
}

/** LoCoMo's `normalize_answer`: no commas, lower case, no punctuation, no a, an, the or and. */
export function normalizeAnswer(s: string): string {
  const noCommas = s.replace(/,/g, "");
  const lower = noCommas.toLowerCase();
  const noPunct = [...lower].filter((ch) => !PUNCT.has(ch)).join("");
  const noArticles = noPunct.replace(/\b(a|an|the|and)\b/g, " ");
  return noArticles.split(/\s+/).filter(Boolean).join(" ");
}
const PUNCT = new Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~");

/** Token F1 over stemmed, normalized words. */
export function tokenF1(prediction: string, truth: string): number {
  const p = normalizeAnswer(prediction).split(" ").filter(Boolean).map(stem);
  const t = normalizeAnswer(truth).split(" ").filter(Boolean).map(stem);
  const counts = new Map<string, number>();
  for (const w of t) counts.set(w, (counts.get(w) ?? 0) + 1);
  let same = 0;
  for (const w of p) {
    const c = counts.get(w) ?? 0;
    if (c > 0) {
      same++;
      counts.set(w, c - 1);
    }
  }
  if (same === 0) return 0;
  const precision = same / p.length;
  const recall = same / t.length;
  return (2 * precision * recall) / (precision + recall);
}

/** LoCoMo's multi-answer F1: each comma-separated part of the truth matched by its best predicted part. */
export function multiAnswerF1(prediction: string, truth: string): number {
  const preds = prediction.split(",").map((x) => x.trim());
  const truths = truth.split(",").map((x) => x.trim());
  const scores = truths.map((t) => Math.max(...preds.map((p) => tokenF1(p, t))));
  return scores.reduce((a, b) => a + b, 0) / scores.length;
}
