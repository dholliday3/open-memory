import { checkFiles } from "@open-memory/files";
import { migrateDatabase } from "@open-memory/pg";

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const USAGE = `usage: open-memory <command>

  check [dir]                 report memory files that can't be read as notes (default dir: ./memory)
  migrate [--schema <name>]   create or upgrade the Postgres tables (default schema: open_memory);
                              connects with DATABASE_URL`;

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
