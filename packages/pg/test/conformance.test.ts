import { describe, expect, it } from "vitest";
import { storageConformance } from "../../../testing/conformance/src/storage.js";
import { formatResult, loadScenarios, runScenario } from "../../bench/src/index.js";
import { postgres } from "../src/index.js";
import { databaseUrl, freshSchema, pool } from "./helpers.js";

const schemaOf = new WeakMap<object, string>();

describe.skipIf(!databaseUrl)("postgres", () => {
  const db = databaseUrl ? pool() : undefined;
  storageConformance(
    "postgres",
    async () => {
      const schema = await freshSchema(db as NonNullable<typeof db>);
      const storage = postgres(db as NonNullable<typeof db>, { schema });
      schemaOf.set(storage, schema);
      return storage;
    },
    {
      // Another process: its own pool over the same schema.
      reopen: (s) => postgres(pool(), { schema: schemaOf.get(s) as string }),
    },
  );

  describe("postgres: whole scenarios", async () => {
    const scenarios = await loadScenarios(new URL("../../bench/scenarios", import.meta.url).pathname);
    for (const { scenario } of scenarios)
      it(scenario.id, async () => {
        const schema = await freshSchema(db as NonNullable<typeof db>);
        const result = await runScenario(scenario, {
          storage: postgres(db as NonNullable<typeof db>, { schema }),
        });
        expect(formatResult(result)).toBe(
          `PASS ${scenario.id}${result.skipped.map((x) => `\n  skipped ${x}`).join("")}`,
        );
      });
  });
});
