import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type LintCheck,
  type OpenMemoryOptions,
  openMemory,
  type Principal,
} from "@dholliday3/open-memory-core";
import { checkFiles } from "@dholliday3/open-memory-files";
import { migrateDatabase } from "@dholliday3/open-memory-pg";

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const USAGE = `usage: open-memory <command>

  check [dir]                 report memory files that can't be read as notes (default dir: ./memory)
  migrate [--schema <name>]   create or upgrade the Postgres tables (default schema: open_memory);
                              connects with DATABASE_URL
  lint [--config <file>] [--check <name>]... [--json]
                              run lint once with the options your config file exports (default
                              ./open-memory.config.ts, .js or .mjs); exits 1 when it finds something`;

const LINT_PRINCIPAL: Principal = { id: "cli", email: "lint@open-memory.invalid", kind: "app" };
const CHECKS: readonly LintCheck[] = [
  "stale",
  "contradictions",
  "duplicates",
  "orphans",
  "oversize",
  "entity-split",
];

/** Runs a CLI command and returns the exit code. */
export async function main(
  argv: string[],
  io: Io = { out: console.log, err: console.error },
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "check":
      return check(rest, io);
    case "migrate":
      return migrate(rest, io, env);
    case "lint":
      return lint(rest, io);
    case undefined:
    case "help":
    case "--help":
    case "-h":
      io.out(USAGE);
      return command === undefined ? 2 : 0;
    default:
      io.err(`Unknown command "${command}".\n\n${USAGE}`);
      return 2;
  }
}

async function check(args: string[], io: Io): Promise<number> {
  if (args.length > 1) {
    io.err("usage: open-memory check [dir]");
    return 2;
  }
  const result = await checkFiles(args[0] ?? "./memory");
  const noun = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  for (const p of result.problems) io.err(`${p.path}: ${p.message}`);
  io.out(
    `${result.dir}: ${noun(result.notes, "note")}, ${noun(result.problems.length, "problem")}.` +
      (result.problems.length ? " Files with problems are left out of recall until they're fixed." : ""),
  );
  return result.problems.length > 0 ? 1 : 0;
}

async function migrate(args: string[], io: Io, env: Record<string, string | undefined>): Promise<number> {
  let schema = "open_memory";
  if (args.length === 2 && args[0] === "--schema") schema = args[1] as string;
  else if (args.length !== 0) {
    io.err("usage: open-memory migrate [--schema <name>]");
    return 2;
  }
  const url = env.DATABASE_URL;
  if (!url) {
    io.err("Set DATABASE_URL to the Postgres database to migrate.");
    return 2;
  }
  try {
    const applied = await migrateDatabase(url, { schema });
    io.out(
      applied.length === 0
        ? `${schema} is up to date.`
        : `${schema}: applied ${applied.length === 1 ? "migration" : "migrations"} ${applied.join(", ")}.`,
    );
    return 0;
  } catch (error) {
    // The driver's messages don't include the password; the URL itself is never printed.
    io.err(`Migration failed: ${(error as Error).message}`);
    return 1;
  }
}

/**
 * A config file's default export is the options, or a function returning them. It may also export `close()`,
 * called when lint is done, for example to end a Postgres pool.
 */
async function loadConfig(
  file: string | undefined,
): Promise<{ options: OpenMemoryOptions; close?: () => unknown } | string> {
  const candidates = file
    ? [file]
    : ["open-memory.config.ts", "open-memory.config.js", "open-memory.config.mjs"];
  let found: string | undefined;
  for (const c of candidates) {
    const path = resolve(c);
    try {
      await access(path);
      found = path;
      break;
    } catch {}
  }
  if (!found)
    return file
      ? `Config file ${file} not found.`
      : "No open-memory.config.ts, .js or .mjs here. Pass --config <file>; its default export is your openMemory options.";
  const mod = (await import(pathToFileURL(found).href)) as { default?: unknown; close?: () => unknown };
  const close = typeof mod.close === "function" ? mod.close : undefined;
  try {
    const exported = typeof mod.default === "function" ? await (mod.default as () => unknown)() : mod.default;
    if (!exported || typeof exported !== "object") {
      await safeClose(close);
      return `${found} must export default the openMemory options, or a function returning them.`;
    }
    return { options: exported as OpenMemoryOptions, ...(close ? { close } : {}) };
  } catch (error) {
    await safeClose(close);
    throw error;
  }
}

/** Runs the config's close(); a failure there is reported, not thrown over the real result. */
async function safeClose(close: (() => unknown) | undefined, io?: Io): Promise<void> {
  try {
    await close?.();
  } catch (error) {
    io?.err(`The config's close() failed: ${(error as Error).message}`);
  }
}

async function lint(args: string[], io: Io): Promise<number> {
  const usage = "usage: open-memory lint [--config <file>] [--check <name>]... [--json]";
  let file: string | undefined;
  let json = false;
  const checks: LintCheck[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") json = true;
    else if (a === "--config" && args[i + 1] !== undefined) file = args[++i];
    else if (a === "--check" && CHECKS.includes(args[i + 1] as LintCheck))
      checks.push(args[++i] as LintCheck);
    else {
      io.err(a === "--check" ? `--check takes one of ${CHECKS.join(", ")}.\n${usage}` : usage);
      return 2;
    }
  }
  let loaded: Awaited<ReturnType<typeof loadConfig>>;
  try {
    loaded = await loadConfig(file);
  } catch (error) {
    io.err(`Couldn't load the config: ${(error as Error).message}`);
    return 2;
  }
  if (typeof loaded === "string") {
    io.err(loaded);
    return 2;
  }
  try {
    const memory = openMemory(loaded.options);
    const result = await memory.lint({
      principal: LINT_PRINCIPAL,
      ...(checks.length > 0 ? { checks } : {}),
    });
    if (json) io.out(JSON.stringify(result, null, 2));
    else {
      for (const f of result.findings)
        io.out(`${f.owner}  ${f.check}  ${f.noteIds.join(", ")}\n  ${f.message}`);
      for (const u of result.unread) io.err(`couldn't read ${u.uri} for ${u.noteId}: ${u.reason}`);
      for (const f of result.undelivered)
        io.err(
          `not reported to ${f.owner} (${f.check}, ${f.noteIds.join(", ")}): they can't read every note in it`,
        );
      const n = result.findings.length;
      io.out(
        `${n} ${n === 1 ? "finding" : "findings"}; ${result.markedStale.length} marked stale; ` +
          `${result.archived.length} archived.` +
          (result.skipped.length ? ` Skipped: ${result.skipped.join(", ")}.` : ""),
      );
    }
    return result.findings.length > 0 ? 1 : 0;
  } catch (error) {
    io.err(`Lint failed: ${(error as Error).message}`);
    return 2;
  } finally {
    await safeClose(loaded.close, io);
  }
}
