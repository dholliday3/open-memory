import { fileURLToPath } from "node:url";
import { formatResult, loadScenarios, runScenario } from "@dholliday3/open-memory-bench";
import { describe, expect, it } from "vitest";
import { eveSurface } from "./scenario-surface.js";

const dir = fileURLToPath(new URL("../../bench/scenarios", import.meta.url));
const scenarios = (await loadScenarios(dir)).map((l) => l.scenario);

describe("the scenario library through the eve provider", () => {
  const totals = { viaEve: 0, direct: 0 };

  for (const scenario of scenarios) {
    it(scenario.id, async () => {
      const { surface, stats } = eveSurface();
      const result = await runScenario(scenario, { surface });
      totals.viaEve += stats.viaEve;
      totals.direct += stats.direct;
      expect(result.failures.length + result.violations.length, formatResult(result)).toBe(0);
    });
  }

  it("sends most steps through eve", () => {
    // Only agent principals, scheduled runs, pinning and unsourced writes go straight to the library.
    expect(totals.viaEve).toBeGreaterThan(totals.direct * 3);
  });
});
