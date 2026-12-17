import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseScenario, type Scenario } from "./scenario.js";

/** Every `*.yaml` or `*.yml` scenario in a directory, sorted by file name. */
export async function loadScenarios(dir: string): Promise<Array<{ file: string; scenario: Scenario }>> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml")).sort();
  return Promise.all(
    files.map(async (file) => ({
      file,
      scenario: parseScenario(await readFile(join(dir, file), "utf8"), file),
    })),
  );
}
