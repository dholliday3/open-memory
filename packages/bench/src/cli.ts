#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { loadScenarios } from "./load.js";
import { formatResult, runScenario } from "./runner.js";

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
  for (const { scenario } of await loadScenarios(where)) {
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
