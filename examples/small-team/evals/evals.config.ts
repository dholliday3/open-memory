import { rm } from "node:fs/promises";
import { defineEvalConfig } from "eve/evals";

const dir = ".eve/memory-eval";

export default defineEvalConfig({
  maxConcurrency: 1,
  async setup() {
    await rm(dir, { recursive: true, force: true });
    process.env.MEMORY_DIR = dir;
  },
});
