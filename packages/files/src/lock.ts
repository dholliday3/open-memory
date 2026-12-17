import { mkdir, open, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * A lock shared by every process using the same folder: an exclusive lock file, plus an in-process queue
 * so calls in one process don't race each other for it. A lock file older than `staleMs` is taken as left
 * behind by a crashed process and removed.
 */
export class FolderLock {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly options: { staleMs: number; waitMs: number },
  ) {}

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(async () => {
      await this.acquire();
      try {
        return await fn();
      } finally {
        await rm(this.file, { force: true });
      }
    });
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async acquire(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const deadline = Date.now() + this.options.waitMs;
    for (let attempt = 0; ; attempt++) {
      try {
        const handle = await open(this.file, "wx");
        await handle.writeFile(`${process.pid}\n`);
        await handle.close();
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      try {
        const info = await stat(this.file);
        if (Date.now() - info.mtimeMs > this.options.staleMs) {
          await rm(this.file, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline)
        throw new Error(`The memory folder is locked by another process (${this.file}). Try again shortly.`);
      await new Promise((r) => setTimeout(r, Math.min(5 * 2 ** Math.min(attempt, 4), 50)));
    }
  }
}
