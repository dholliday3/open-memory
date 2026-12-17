import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface GitAuthor {
  name: string;
  email: string;
}

/**
 * Commits the memory folder after each logged change. Only paths inside the folder are added and
 * committed, so a memory folder inside an app's repository never sweeps up the app's own staged work.
 * Hooks and signing are turned off: a memory write shouldn't run a project's pre-commit checks.
 */
export class Git {
  private ready?: Promise<void>;

  constructor(
    private readonly dir: string,
    private readonly author: GitAuthor,
  ) {}

  private git(args: string[]) {
    return run("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd: this.dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: this.author.name,
        GIT_AUTHOR_EMAIL: this.author.email,
        GIT_COMMITTER_NAME: this.author.name,
        GIT_COMMITTER_EMAIL: this.author.email,
      },
      maxBuffer: 16 * 1024 * 1024,
    });
  }

  private init(): Promise<void> {
    this.ready ??= (async () => {
      try {
        await run("git", ["--version"]);
      } catch {
        throw new Error("files({ git: true }) needs git on the PATH.");
      }
      try {
        await this.git(["rev-parse", "--is-inside-work-tree"]);
      } catch {
        await this.git(["init", "-q"]);
      }
    })();
    return this.ready;
  }

  async commit(message: string): Promise<void> {
    await this.init();
    await this.git(["add", "-A", "--", "."]);
    const { stdout } = await this.git(["status", "--porcelain", "--", "."]);
    if (stdout.trim() === "") return;
    await this.git(["commit", "-q", "--no-verify", "-m", message, "--", "."]);
  }
}
