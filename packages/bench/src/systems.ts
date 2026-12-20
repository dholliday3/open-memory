import {
  type OpenMemory,
  openMemory,
  type Principal,
  type Room,
  type Storage,
} from "@dholliday3/open-memory-core";
import type { Context, QaBenchmark } from "./benchmarks.js";
import type { Model } from "./model.js";
import { stem } from "./porter.js";
import type { Conversation, Question, Session } from "./qa.js";

/**
 * The systems a QA benchmark compares. Each one turns a conversation's history into the context the
 * answering model sees for a question. The model, prompts and scoring stay the same across systems.
 */
export interface QaSystem {
  name: string;
  /** Called once per conversation, before its questions. */
  prepare(conversation: Conversation): Promise<PreparedConversation>;
}

export interface PreparedConversation {
  context(question: Question): Promise<Context>;
  /** What preparing cost in characters written to memory, for the report. */
  stats?: Record<string, number>;
  close?(): Promise<void>;
}

/** No memory: the floor. */
export const noMemory: QaSystem = {
  name: "none",
  prepare: async () => ({ context: async () => ({ kind: "history", text: "" }) }),
};

/** The whole history in the prompt: the ceiling where it fits, and the cost reference. */
export const fullReplay = (benchmark: QaBenchmark): QaSystem => ({
  name: "full",
  prepare: async (c) => {
    const text = benchmark.formatHistory(c.sessions);
    return { context: async () => ({ kind: "history", text }) };
  },
});

const WORD = /[\p{L}\p{N}]+/gu;
const STOP = new Set(
  "a an and are as at be but by did do does for from had has have he her his how i in is it its me my of on or our she so that the their them they this to was we were what when where which who why will with you your".split(
    " ",
  ),
);
const words = (t: string) =>
  (t.toLowerCase().match(WORD) ?? []).filter((w) => !STOP.has(w)).map((w) => stem(w));

/**
 * Lexical retrieval over turns (BM25 on Porter-stemmed words, k1 1.2, b 0.75): the k best turns, shown in their sessions in
 * history order. Stands in for "plain RAG over transcripts" without an embedding model.
 */
export const lexicalRag = (benchmark: QaBenchmark, k = 30): QaSystem => ({
  name: `lexical-k${k}`,
  prepare: async (c) => {
    const docs = c.sessions.flatMap((s, si) =>
      s.turns.map((t, ti) => ({ si, ti, w: words(`${t.speaker} ${t.text} ${t.caption ?? ""}`) })),
    );
    const df = new Map<string, number>();
    for (const d of docs) for (const w of new Set(d.w)) df.set(w, (df.get(w) ?? 0) + 1);
    const avg = docs.reduce((a, d) => a + d.w.length, 0) / Math.max(1, docs.length);
    return {
      context: async (q) => {
        const qw = new Set(words(q.question));
        const scored = docs
          .map((d) => {
            const tf = new Map<string, number>();
            for (const w of d.w) tf.set(w, (tf.get(w) ?? 0) + 1);
            let score = 0;
            for (const w of qw) {
              const f = tf.get(w);
              if (!f) continue;
              const n = df.get(w) ?? 0;
              const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
              score += (idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * d.w.length) / avg));
            }
            return { d, score };
          })
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score || a.d.si - b.d.si || a.d.ti - b.d.ti)
          .slice(0, k);
        const keep = new Map<number, Set<number>>();
        for (const { d } of scored) {
          const set = keep.get(d.si) ?? new Set<number>();
          set.add(d.ti);
          keep.set(d.si, set);
        }
        const sessions: Session[] = [...keep.keys()]
          .sort((a, b) => a - b)
          .map((si) => {
            const s = c.sessions[si] as Session;
            return { ...s, turns: s.turns.filter((_, ti) => keep.get(si)?.has(ti)) };
          });
        return { kind: "history", text: benchmark.formatHistory(sessions) };
      },
    };
  },
});

/** Reads a benchmark's session date: LoCoMo's "1:56 pm on 8 May, 2023" or LongMemEval's "2023/05/20 (Sat) 02:21". */
export function parseSessionDate(text: string): Date | undefined {
  const lm = /(\d{4})\/(\d{2})\/(\d{2})(?:\s*\(\w+\))?\s*(\d{1,2}):(\d{2})/.exec(text);
  if (lm) return new Date(Date.UTC(+lm[1]!, +lm[2]! - 1, +lm[3]!, +lm[4]!, +lm[5]!));
  const lc = /(\d{1,2}):(\d{2})\s*(am|pm)\s+on\s+(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})/i.exec(text);
  if (lc) {
    const month = MONTHS.indexOf((lc[5] as string).slice(0, 3).toLowerCase());
    if (month < 0) return undefined;
    let hour = +lc[1]! % 12;
    if ((lc[3] as string).toLowerCase() === "pm") hour += 12;
    return new Date(Date.UTC(+lc[6]!, month, +lc[4]!, hour, +lc[2]!));
  }
  const d = Date.parse(text);
  return Number.isNaN(d) ? undefined : new Date(d);
}
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export const EXTRACT_SYSTEM =
  "You keep long-term memory for an assistant. You read one conversation session and write down what is worth remembering to answer questions about it later.";

/** The note-taking prompt open-memory's system uses for each session. Ours, not a benchmark's. */
export function extractPrompt(session: Session, formatted: string): string {
  return [
    `Session date: ${session.date}`,
    "",
    formatted.trim(),
    "",
    "Write the facts from this session worth remembering: events and when they happened, plans, preferences, decisions, people and relationships, possessions, places, numbers, and anything that changed from before.",
    '- Turn relative dates ("yesterday", "last week") into dates, using the session date.',
    "- Each note stands alone: name the people, and put the session date in the body.",
    "- Give a note the same title as an earlier note on the same subject only when it replaces it.",
    'Reply with JSON Lines only, one note per line: {"title": "short subject", "body": "the fact, with names and dates"}',
  ].join("\n");
}

/** Reads the model's notes: JSON Lines, or one JSON array. Anything else is skipped. */
export function parseNotes(reply: string): Array<{ title: string; body: string }> {
  const out: Array<{ title: string; body: string }> = [];
  const take = (v: unknown) => {
    if (v && typeof v === "object") {
      const { title, body } = v as Record<string, unknown>;
      if (typeof title === "string" && typeof body === "string" && title.trim() && body.trim())
        out.push({ title: title.trim().slice(0, 200), body: body.trim().slice(0, 4000) });
    }
  };
  const trimmed = reply.trim().replace(/^```(?:json|jsonl)?\s*|\s*```$/g, "");
  if (trimmed.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmed) as unknown;
      if (Array.isArray(arr)) arr.forEach(take);
      return out;
    } catch {
      // Fall through to lines.
    }
  }
  for (const line of trimmed.split("\n")) {
    const l = line.trim().replace(/,$/, "");
    if (!l.startsWith("{")) continue;
    try {
      take(JSON.parse(l));
    } catch {
      // Skip a broken line.
    }
  }
  return out;
}

export interface OpenMemorySystemOptions {
  /** A fresh storage for each conversation. */
  storage: () => Promise<{ storage: Storage; close?: () => Promise<void> }>;
  /** The model that takes notes after each session. */
  writer: Model;
  /** Notes recalled per question (open-memory's `recall.k`). Default the library default. */
  k?: number;
  name?: string;
}

/**
 * open-memory as an assistant would use it: after each session a model writes notes into the user's
 * personal memory (in a DM), and for each question the assistant recalls with the question as the
 * query. The answering model sees the always-loaded index and the recalled notes.
 */
export function openMemorySystem(benchmark: QaBenchmark, options: OpenMemorySystemOptions): QaSystem {
  return {
    name: options.name ?? "open-memory",
    prepare: async (c) => {
      const { storage, close } = await options.storage();
      // A writer error or the refusal check below must not leave the storage open.
      try {
        let now = new Date("2023-01-01T00:00:00Z");
        let counter = 0;
        const principal: Principal = { id: "user", email: "user@bench.test", kind: "user" };
        const room: Room = { kind: "dm", principal };
        const memory: OpenMemory = openMemory({
          storage,
          // One company member: `everyone` carries the default personal-write grant, and DM notes stay theirs.
          groups: () => ["everyone"],
          clock: () => new Date(now),
          ids: (title) =>
            `${title
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .slice(0, 60)}-${++counter}`,
          ...(options.k ? { recall: { k: options.k } } : {}),
        });
        let written = 0;
        let refused = 0;
        let chars = 0;
        let firstRefusal: unknown;
        for (const session of c.sessions) {
          now = parseSessionDate(session.date) ?? new Date(now.getTime() + 86_400_000);
          const reply = await options.writer.complete({
            system: EXTRACT_SYSTEM,
            prompt: extractPrompt(session, benchmark.formatHistory([session])),
            maxTokens: 1500,
          });
          for (const note of parseNotes(reply.text)) {
            try {
              await memory.write({ principal, room, title: note.title, body: note.body });
              written++;
              chars += note.body.length;
            } catch (error) {
              refused++;
              firstRefusal ??= error;
            }
          }
        }
        // A writer that produced notes none of which could be stored is a broken setup, not a weak system.
        if (written === 0 && refused > 0) {
          const why = firstRefusal instanceof Error ? firstRefusal.message : String(firstRefusal);
          throw new Error(`open-memory refused every note write: ${why}`);
        }
        const last = now;
        return {
          stats: { notesWritten: written, writesRefused: refused, charsWritten: chars },
          context: async (q) => {
            now = (q.date && parseSessionDate(q.date)) || new Date(last.getTime() + 86_400_000);
            const r = await memory.recall({ principal, room, query: q.question });
            const notes = r.notes.map((n) => n.text.trim()).join("\n\n");
            const text = [r.index.trim() ? `Index of all notes:\n${r.index.trim()}` : "", notes]
              .filter(Boolean)
              .join("\n\n");
            return { kind: "notes", text };
          },
          close: async () => {
            await close?.();
          },
        };
      } catch (error) {
        await close?.();
        throw error;
      }
    },
  };
}
