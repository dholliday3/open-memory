import { resolve } from "node:path";
import { type FileProblem, scan } from "./layout.js";

export type { FileProblem };

export interface CheckResult {
  dir: string;
  notes: number;
  problems: FileProblem[];
}

/** Reads a memory folder without changing it and reports every file that can't be read as a note. */
export async function checkFiles(dir: string): Promise<CheckResult> {
  const where = resolve(dir);
  const { files, problems } = await scan(where);
  return { dir: where, notes: files.length, problems };
}
