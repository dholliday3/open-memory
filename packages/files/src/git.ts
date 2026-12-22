import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface GitAuthor {
  name: string;
  email: string;
}

/** Paths that must never be committed, whatever `.gitignore` says: they're taken back out after `add`. */
const NEVER = [".open-memory/lock", ".open-memory/lock.*", ".open-memory/tmp", ".open-memory/cache"];

/**
 * Commits the memory folder after each logged change. Only paths inside the folder are added and
 * committed. Hooks and signing are turned off: a memory write shouldn't run a project's pre-commit checks.
 *
 * By default the folder must be its own repository (one is started if it isn't in any). A folder inside
 * another repository would put every note, personal ones included, into that repository's history and
 * wherever it's pushed, so commits are skipped there unless `sharedRepo` is set.
 */
export class Git {
  private ready?: Promise<boolean>;

  constructor(
    private readonly dir: string,
    private readonly author: GitAuthor,
    private readonly sharedRepo: boolean,
    private readonly warn: (message: string, fields?: Record<string, unknown>) => void,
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

  /** True when commits may be made. */
  private init(): Promise<boolean> {
    this.ready ??= (async () => {
      try {
        await run("git", ["--version"]);
      } catch {
        this.warn("files({ git: true }) needs git on the PATH; changes aren't committed");
        return false;
      }
      let top: string | undefined;
      try {
        top = (await this.git(["rev-parse", "--show-toplevel"])).stdout.trim();
      } catch {
        await this.git(["init", "-q"]);
        return true;
      }
      if ((await realpath(top)) === (await realpath(this.dir)) || this.sharedRepo) return true;
      this.warn(
        "the memory folder is inside another git repository, so changes aren't committed: every note, personal ones included, would go into that repository's history. Make the folder its own repository, or set git: { sharedRepo: true }",
        { repository: top },
      );
      return false;
    })();
    return this.ready;
  }

  async commit(message: string): Promise<void> {
    if (!(await this.init())) return;
    await this.git(["add", "-A", "--", "."]);
    await this.git(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...NEVER]);
    const { stdout } = await this.git(["diff", "--cached", "--name-only", "--", "."]);
    if (stdout.trim() === "") return;
    await this.git(["commit", "-q", "--no-verify", "-m", message, "--", "."]);
  }
}
