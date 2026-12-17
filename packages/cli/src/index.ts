import { checkFiles } from "@open-memory/files";

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const USAGE = `usage: open-memory <command>

  check [dir]   report memory files that can't be read as notes (default dir: ./memory)`;

/** Runs a CLI command and returns the exit code. */
export async function main(
  argv: string[],
  io: Io = { out: console.log, err: console.error },
): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "check":
      return check(rest, io);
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
