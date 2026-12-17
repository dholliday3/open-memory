import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, utimes } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * A lock shared by every process using the same folder: an exclusive lock file holding a token, plus an
 * in-process queue so calls in one process don't race each other for it.
 *
 * - The holder touches the file every `staleMs / 4`, so a long write (a big first import, a slow git) keeps it.
 * - A lock file untouched for `staleMs` was left by a crashed process. It's moved aside under a unique
 *   name, so only one waiter can take it, and put back if it turns out to be fresh after all.
 * - The holder removes the file only if it still holds its own token.
 */
export class FolderLock {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly options: { staleMs: number; waitMs: number },
  ) {}

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(async () => {
      const token = await this.acquire();
      const beat = setInterval(
        () => void this.touch(token).catch(() => undefined),
        Math.max(10, this.options.staleMs / 4),
      );
      beat.unref?.();
      try {
        return await fn();
      } finally {
        clearInterval(beat);
        await this.release(token);
      }
    });
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async holds(token: string): Promise<boolean> {
    try {
      return (await readFile(this.file, "utf8")).trim() === token;
    } catch {
      return false;
    }
  }

  private async touch(token: string): Promise<void> {
    if (await this.holds(token)) {
      const now = new Date();
      await utimes(this.file, now, now);
    }
  }

  private async release(token: string): Promise<void> {
    if (await this.holds(token)) await rm(this.file, { force: true });
  }

  private async acquire(): Promise<string> {
    await mkdir(dirname(this.file), { recursive: true });
    const token = `${process.pid}-${randomUUID()}`;
    const deadline = Date.now() + this.options.waitMs;
    for (let attempt = 0; ; attempt++) {
      try {
        const handle = await open(this.file, "wx");
        await handle.writeFile(`${token}\n`);
        await handle.close();
        return token;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (await this.breakIfStale()) continue;
      if (Date.now() > deadline)
        throw new Error(`The memory folder is locked by another process (${this.file}). Try again shortly.`);
      await new Promise((r) => setTimeout(r, Math.min(5 * 2 ** Math.min(attempt, 4), 50)));
    }
  }

  /** Moves a stale lock aside. Returns true when the lock file is gone and acquiring can be tried again. */
  private async breakIfStale(): Promise<boolean> {
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(this.file);
    } catch {
      return true;
    }
    if (Date.now() - info.mtimeMs <= this.options.staleMs) return false;
    const aside = `${this.file}.stale-${randomUUID()}`;
    try {
      await rename(this.file, aside);
    } catch {
      return true; // Someone else moved it first.
    }
    try {
      const moved = await stat(aside);
      if (Date.now() - moved.mtimeMs <= this.options.staleMs) {
        // Between our look and the move, another waiter took the lock: give it back if the place is free.
        try {
          const handle = await open(this.file, "wx");
          await handle.writeFile(await readFile(aside, "utf8"));
          await handle.close();
        } catch {
          // Someone holds the lock now; the moved file is no one's.
        }
        return false;
      }
    } finally {
      await rm(aside, { force: true });
    }
    return true;
  }
}
