import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { type Note, openMemory } from "@dholliday3/open-memory-core";
import { parse } from "yaml";
import type { StorageFactory } from "./run.js";

export interface SearchSet {
  name: string;
  language: string;
  notes: Array<{ id: string; title: string; body: string; entity?: string; tags?: string[] }>;
  questions: Array<{ q: string; want: string }>;
}

export interface SearchScore {
  set: string;
  questions: number;
  /** Questions whose note came first, among the first three, and at all. */
  first: number;
  top3: number;
  found: number;
  /** Notes returned per question, on average. */
  returned: number;
  /** The questions whose note wasn't found. */
  missed: string[];
}

/** The fixed question sets in `search/questions.yaml`. */
export async function loadSearchSets(
  file = fileURLToPath(new URL("../search/questions.yaml", import.meta.url)),
): Promise<SearchSet[]> {
  return (parse(await readFile(file, "utf8")) as { sets: SearchSet[] }).sets;
}

/** Asks each question of `memory.search` over the set's notes, all readable by the asker, in a fresh storage. */
export async function runSearchQuality(set: SearchSet, make: StorageFactory): Promise<SearchScore> {
  const { storage, close } = await make();
  try {
    const email = "ana@acme.test";
    const memory = openMemory({ storage, people: { ana: { email, groups: [] } } });
    const at = "2026-01-01T09:00:00.000Z";
    for (const n of set.notes) {
      const note: Note = {
        id: n.id,
        title: n.title,
        body: n.body,
        ...(n.entity ? { entity: n.entity } : {}),
        tags: n.tags ?? [],
        scope: "company",
        audience: ["public"],
        owner: `user:${email}`,
        sources: [],
        validFrom: at,
        status: "approved",
        pinned: false,
        createdBy: `user:${email}`,
        version: 1,
      };
      await storage.create(note);
    }
    const principal = { id: "ana", email, kind: "user" as const };
    const score: SearchScore = {
      set: set.name,
      questions: set.questions.length,
      first: 0,
      top3: 0,
      found: 0,
      returned: 0,
      missed: [],
    };
    for (const { q, want } of set.questions) {
      const hits = await memory.search({ principal, room: { kind: "web", principal }, query: q });
      const at = hits.findIndex((h) => h.note.id === want);
      if (at === 0) score.first++;
      if (at >= 0 && at < 3) score.top3++;
      if (at >= 0) score.found++;
      else score.missed.push(q);
      score.returned += hits.length / set.questions.length;
    }
    return score;
  } finally {
    await close?.();
  }
}

export function searchTable(rows: ReadonlyArray<SearchScore & { storage: string }>): string {
  return [
    "| Questions | Storage | First | In the first 3 | Found | Notes returned |",
    "|---|---|---|---|---|---|",
    ...rows.map(
      (r) =>
        `| ${r.set} | ${r.storage} | ${r.first}/${r.questions} | ${r.top3}/${r.questions} | ${r.found}/${r.questions} | ${r.returned.toFixed(1)} |`,
    ),
  ].join("\n");
}
