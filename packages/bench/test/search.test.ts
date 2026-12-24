import { memoryStorage } from "@dholliday3/open-memory-core";
import { expect, it } from "vitest";
import { loadSearchSets, runSearchQuality } from "../src/index.js";

// At or a little below today's scores (docs/defaults.md), so a change that finds less has to say so.
const FOUND_AT_LEAST: Record<string, number> = {
  english: 32,
  "hindsight-comparison": 30,
  "other-languages": 16,
  "look-alikes": 8,
};

it("finds the right note about as often as it did", async () => {
  const sets = await loadSearchSets();
  expect(sets.map((s) => s.name).sort()).toEqual(Object.keys(FOUND_AT_LEAST).sort());
  for (const set of sets) {
    const r = await runSearchQuality(set, async () => ({ storage: memoryStorage(), close: async () => {} }));
    expect(r.found, set.name).toBeGreaterThanOrEqual(FOUND_AT_LEAST[set.name] as number);
    // The word itself comes before words that only look like it.
    if (set.name === "look-alikes") expect(r.top3).toBe(8);
  }
});
