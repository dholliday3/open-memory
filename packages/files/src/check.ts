import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { type FileProblem, STATE_DIR, scan } from "./layout.js";

export type { FileProblem };

export interface CheckResult {
  dir: string;
  notes: number;
  problems: FileProblem[];
}

/** Reads a memory folder without changing it and reports every file that can't be read as a note. */
export async function checkFiles(dir: string): Promise<CheckResult> {
  const where = resolve(dir);
  let names: string[];
  try {
    names = await readdir(where);
  } catch (error) {
    return {
      dir: where,
      notes: 0,
      problems: [{ path: ".", message: `can't be read (${(error as Error).message})` }],
    };
  }
  const known = ["company", "departments", "channels", "personal", "log.md", STATE_DIR];
  if (!names.some((n) => known.includes(n)))
    return {
      dir: where,
      notes: 0,
      problems: [
        {
          path: ".",
          message:
            "doesn't look like a memory folder: it has no company/, departments/, channels/, personal/ or log.md",
        },
      ],
    };
  const { files, problems } = await scan(where);
  return { dir: where, notes: files.length, problems };
}
