#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { loadScenarios } from "./load.js";
import { formatResult, runScenario } from "./runner.js";
import { ScenarioError } from "./scenario.js";

/** `open-memory-bench scenarios [dir]`: runs every scenario and prints failures. Exits 1 on any failure. */
async function main(argv: string[]): Promise<number> {
  const [command, dir] = argv;
  if (command !== "scenarios") {
    console.error("usage: open-memory-bench scenarios [dir]");
    return 2;
  }
  const where = dir ?? fileURLToPath(new URL("../scenarios", import.meta.url));
  let failed = 0;
  let stored = 0;
  let recalled = 0;
  let loaded: Awaited<ReturnType<typeof loadScenarios>>;
  try {
    loaded = await loadScenarios(where);
  } catch (error) {
    console.error(error instanceof ScenarioError ? error.message : String(error));
    return 1;
  }
  if (loaded.length === 0) {
    console.error(`No scenarios (*.yaml or *.yml) in ${where}.`);
    return 1;
  }
  for (const { scenario } of loaded) {
    const r = await runScenario(scenario);
    if (!r.passed) failed++;
    stored += r.violations.filter((v) => v.level === "stored").length;
    recalled += r.violations.filter((v) => v.level === "recalled").length;
    console.log(formatResult(r));
  }
  console.log(`\nviolations: stored ${stored}, recalled ${recalled}; failed scenarios: ${failed}`);
  return failed > 0 ? 1 : 0;
}

process.exitCode = await main(process.argv.slice(2));
