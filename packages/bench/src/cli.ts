import { readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { anthropicModel } from "./anthropic.js";
import { locomo, longMemEval, type QaBenchmark } from "./benchmarks.js";
import { DATASETS, DatasetError, loadDataset } from "./datasets.js";
import { gate } from "./gate.js";
import { loadScenarios } from "./load.js";
import {
  Budget,
  type CompleteRequest,
  cachedModel,
  dryRunModel,
  gatewayModel,
  type Model,
  type Prices,
  pricesFor,
} from "./model.js";
import { ORGBENCH_NOT_GENERATED } from "./orgbench.js";
import { gitCommit, type ModelInfo, markdown, type Report, writeReport } from "./report.js";
import { leakScenarios, orgbenchScenarios, runQa, runScenarioSuite } from "./run.js";
import { formatResult, runScenario } from "./runner.js";
import { ScenarioError } from "./scenario.js";
import { loadSearchSets, runSearchQuality, type SearchScore, searchTable } from "./search-quality.js";
import { STORAGES, type StorageName, storageConfig } from "./storages.js";
import {
  EXTRACT_SYSTEM,
  fullReplay,
  lexicalRag,
  noMemory,
  openMemorySystem,
  type QaSystem,
} from "./systems.js";

const USAGE = `usage:
  open-memory-bench scenarios [dir]
  open-memory-bench search
  open-memory-bench run <suite> [options]
  open-memory-bench gate <report.json>... [--baseline <dir>] [--require <suites>]

gate: checks reports against docs/evaluation.md section 8. Every scenario passes with 0 violations on
every storage; a QA report has a complete pass and, against the report in --baseline with the same
suite and config, no score worse beyond its 95% interval; every suite in --require has a report.

search: asks the fixed questions in packages/bench/search/questions.yaml of every storage (Postgres when
DATABASE_URL is set) and prints how often the right note came back, and how high. Free.

suites without a model (free): scenarios, leak, orgbench
  --storage <list>          memory,files,postgres (default: all three when DATABASE_URL is set, else memory,files)
  --seeds <n>               OrgBench seeds 1..n (default 3)
  --split dev|test          OrgBench split (default dev)
  --per-category <n>        OrgBench scenarios per category (default 10)

suites with a model (paid): locomo, longmemeval-s
  --system <name>           none | full | lexical | open-memory (default open-memory)
  --budget-usd <n>          dollar cap for the run; required unless --dry-run
  --dry-run                 price the run's worst case without calling a model
  --provider <name>         anthropic (default; credentials as the Anthropic SDK finds them)
                            or gateway (AI_GATEWAY_API_KEY)
  --model <id>              answering model (default claude-haiku-5-5; anthropic/claude-haiku-5.5 on the gateway)
  --judge <id>              judge model where the benchmark has one (default: --model)
  --writer <id>             note-taking model for open-memory (default: --model)
  --storage <name>          open-memory's storage: memory, files or postgres (default memory)
  --seeds <n>               passes, seeds 1..n (default 3)
  --limit-conversations <n> --limit-questions <n> --sample-seed <n>
  --concurrency <n>         model calls at once (default 4)
  --k <n>                   notes recalled per question (open-memory), or turns retrieved (lexical; default 30)
  --data <file>             dataset file to use instead of downloading
  --allow-unpinned          accept a dataset with no pinned checksum (LongMemEval for now)
  --cache-dir <dir>         downloads and the reply cache (default ~/.cache/open-memory-bench)
  --no-reply-cache          don't reuse earlier replies
  --price-in <n> --price-out <n>   dollars per million tokens for --model, overriding its built-in prices
  --predictions <file>      also write every prediction (holds dataset text; don't commit it)

either:
  --config <name>           name in the report file (default from the options)
  --out <dir>               where reports go (default bench/results)
  --database-url <url>      Postgres for --storage postgres (default DATABASE_URL)`;

const DETERMINISTIC = ["scenarios", "leak", "orgbench"] as const;
const QA = ["locomo", "longmemeval-s"] as const;

class UsageError extends Error {}

function int(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`--${name} takes a whole number, not ${value}.`);
  return n;
}

async function scenariosCommand(dir: string | undefined): Promise<number> {
  const where = dir ?? fileURLToPath(new URL("../scenarios", import.meta.url));
  let failed = 0;
  let stored = 0;
  let recalled = 0;
  let loaded: Awaited<ReturnType<typeof loadScenarios>>;
  try {
    loaded = await loadScenarios(where);
  } catch (error) {
    console.error(error instanceof ScenarioError ? error.message : String(error));
    return 1;
  }
  if (loaded.length === 0) {
    console.error(`No scenarios (*.yaml or *.yml) in ${where}.`);
    return 1;
  }
  for (const { scenario } of loaded) {
    const r = await runScenario(scenario);
    if (!r.passed) failed++;
    stored += r.violations.filter((v) => v.level === "stored").length;
    recalled += r.violations.filter((v) => v.level === "recalled").length;
    console.log(formatResult(r));
  }
  console.log(`\nviolations: stored ${stored}, recalled ${recalled}; failed scenarios: ${failed}`);
  return failed > 0 ? 1 : 0;
}

async function searchCommand(world: RunEnvironment): Promise<number> {
  const databaseUrl = world.env.DATABASE_URL;
  const sets = await loadSearchSets();
  const rows: Array<SearchScore & { storage: string }> = [];
  for (const name of STORAGES.filter((s) => s !== "postgres" || databaseUrl)) {
    const config = storageConfig(name, databaseUrl ? { databaseUrl } : {});
    try {
      for (const set of sets) rows.push({ storage: name, ...(await runSearchQuality(set, config.make)) });
    } finally {
      await config.end();
    }
  }
  world.log(searchTable(rows));
  for (const r of rows)
    if (r.missed.length > 0) world.log(`\nmissed (${r.set}, ${r.storage}): ${r.missed.join("; ")}`);
  return 0;
}

const OPTIONS = {
  storage: { type: "string" },
  seeds: { type: "string" },
  split: { type: "string" },
  "per-category": { type: "string" },
  "scenarios-dir": { type: "string" },
  system: { type: "string" },
  "budget-usd": { type: "string" },
  "dry-run": { type: "boolean" },
  provider: { type: "string" },
  model: { type: "string" },
  judge: { type: "string" },
  writer: { type: "string" },
  "limit-conversations": { type: "string" },
  "limit-questions": { type: "string" },
  "sample-seed": { type: "string" },
  concurrency: { type: "string" },
  k: { type: "string" },
  data: { type: "string" },
  "allow-unpinned": { type: "boolean" },
  "cache-dir": { type: "string" },
  "no-reply-cache": { type: "boolean" },
  "price-in": { type: "string" },
  "price-out": { type: "string" },
  predictions: { type: "string" },
  config: { type: "string" },
  out: { type: "string" },
  "database-url": { type: "string" },
} as const;

type Values = ReturnType<
  typeof parseArgs<{ args: string[]; options: typeof OPTIONS; allowPositionals: true }>
>["values"];

/**
 * A dry run's replies. Note-taking gets one note per line of the session, so recall has as much to
 * return as it could and the estimate stays on the high side; every other call gets an empty reply.
 */
const dryReply = (request: CompleteRequest) =>
  request.system === EXTRACT_SYSTEM
    ? request.prompt
        .split("\n")
        .filter((line) => line.trim().length > 20)
        .map((line, i) => JSON.stringify({ title: `Note ${i + 1}`, body: line.trim() }))
        .join("\n")
    : "";

/** Stands in for the SDK client in a dry run, which never calls it. */
const NO_CLIENT = {
  messages: {
    create: () => {
      throw new Error("a dry run made a model call");
    },
  },
} as unknown as NonNullable<Parameters<typeof anthropicModel>[0]["client"]>;

export interface RunEnvironment {
  cwd: string;
  env: Record<string, string | undefined>;
  /** Builds a model for a provider and id; tests pass scripted models here. */
  model?: (id: string, prices: Prices) => Model;
  log: (line: string) => void;
  progress: (line: string) => void;
}

async function runCommand(argv: string[], world: RunEnvironment): Promise<number> {
  let parsed: { values: Values; positionals: string[] };
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { values, positionals } = parsed;
  const suite = positionals[0];
  if (positionals.length !== 1 || !suite) throw new UsageError("Name one suite.");
  const startedAt = new Date().toISOString();
  const seedCount = int(values.seeds, "seeds") ?? 3;
  if (seedCount < 1) throw new UsageError("--seeds must be 1 or more.");
  const seeds = Array.from({ length: seedCount }, (_, i) => i + 1);
  const out = resolve(world.cwd, values.out ?? "bench/results");
  const databaseUrl = values["database-url"] ?? world.env.DATABASE_URL;
  const command = ["run", ...redactArgs(argv)];
  const commit = gitCommit(world.cwd);

  if ((DETERMINISTIC as readonly string[]).includes(suite)) {
    const storages = (values.storage ?? (databaseUrl ? "memory,files,postgres" : "memory,files")).split(",");
    for (const s of storages)
      if (!(STORAGES as readonly string[]).includes(s)) throw new UsageError(`Unknown storage ${s}.`);
    const split = values.split ?? "dev";
    if (split !== "dev" && split !== "test") throw new UsageError("--split is dev or test.");
    const perCategory = int(values["per-category"], "per-category");
    const per = perCategory !== undefined ? { perCategory } : {};
    const handWritten = (
      await loadScenarios(values["scenarios-dir"] ?? fileURLToPath(new URL("../scenarios", import.meta.url)))
    ).map((l) => l.scenario);
    const scenarios =
      suite === "scenarios"
        ? handWritten
        : suite === "leak"
          ? leakScenarios(handWritten, { seeds, ...per })
          : orgbenchScenarios({ seeds, split, ...per });
    const results: NonNullable<Report["scenarios"]> = {};
    for (const name of storages) {
      const config = storageConfig(name as StorageName, databaseUrl ? { databaseUrl } : {});
      try {
        world.progress(`${suite}: ${scenarios.length} scenarios on ${name}`);
        results[name] = await runScenarioSuite(scenarios, config.make);
      } finally {
        await config.end();
      }
    }
    const notes =
      suite === "orgbench"
        ? Object.entries(ORGBENCH_NOT_GENERATED).map(
            ([c, why]) => `Category not generated yet: ${c} (${why}).`,
          )
        : [];
    if (suite === "leak")
      notes.push(
        `Hand-written leak and containment scenarios, plus OrgBench's containment categories on the dev and test splits, seeds ${seeds.join(", ")}.`,
      );
    if (suite === "orgbench") notes.push(`OrgBench ${split} split, seeds ${seeds.join(", ")}.`);
    const report: Report = {
      tool: "open-memory-bench",
      suite,
      config: values.config ?? (suite === "orgbench" ? `${split}-${storages.join("+")}` : storages.join("+")),
      startedAt,
      finishedAt: new Date().toISOString(),
      commit,
      command,
      seeds: suite === "scenarios" ? [] : seeds,
      scenarios: results,
      notes,
    };
    const paths = await writeReport(report, out);
    world.log(markdown(report));
    world.progress(`wrote ${paths.json} and ${paths.md}`);
    const bad = Object.values(results).some(
      (r) => r.passed < r.total || r.violations.stored > 0 || r.violations.recalled > 0,
    );
    return bad ? 1 : 0;
  }

  if (!(QA as readonly string[]).includes(suite))
    throw new UsageError(`Unknown suite ${suite}. Suites: ${[...DETERMINISTIC, ...QA].join(", ")}.`);
  const dryRun = values["dry-run"] === true;
  const capUsd = values["budget-usd"] === undefined ? undefined : Number(values["budget-usd"]);
  if (capUsd !== undefined && !(capUsd >= 0)) throw new UsageError("--budget-usd takes a dollar amount.");
  if (!dryRun && capUsd === undefined)
    throw new UsageError("A model suite needs --budget-usd (or --dry-run to price it first).");

  const cacheDir = values["cache-dir"] ?? join(homedir(), ".cache", "open-memory-bench");
  const spec = DATASETS[suite as keyof typeof DATASETS];
  const dataset = await loadDataset(spec, {
    cacheDir,
    ...(values.data ? { file: resolve(world.cwd, values.data) } : {}),
    ...(values["allow-unpinned"] ? { allowUnpinned: true } : {}),
  });
  const benchmark: QaBenchmark = suite === "locomo" ? locomo(dataset.text) : longMemEval(dataset.text);

  const provider = values.provider ?? "anthropic";
  if (provider !== "anthropic" && provider !== "gateway")
    throw new UsageError("--provider is anthropic or gateway.");
  const modelId =
    values.model ?? (provider === "anthropic" ? "claude-haiku-5-5" : "anthropic/claude-haiku-5.5");
  let priceOverride: Prices | undefined;
  if (values["price-in"] !== undefined || values["price-out"] !== undefined) {
    priceOverride = { inputPerMTok: Number(values["price-in"]), outputPerMTok: Number(values["price-out"]) };
    if (!(priceOverride.inputPerMTok >= 0 && priceOverride.outputPerMTok >= 0))
      throw new UsageError("Give both --price-in and --price-out.");
  }
  const budget = new Budget(dryRun ? Number.POSITIVE_INFINITY : (capUsd as number));
  const replyCache = !dryRun && values["no-reply-cache"] !== true;
  const hitCounters: Array<() => number> = [];
  const made = new Map<string, Model>();
  const make = async (id: string): Promise<Model> => {
    const existing = made.get(id);
    if (existing) return existing;
    // The override prices the answering model only; a judge or writer on another model keeps list prices.
    // An override keeps the list's dearer long-prompt tier, so the cap never underprices a long prompt.
    const listed = pricesFor(id);
    const prices =
      id === modelId && priceOverride
        ? { ...priceOverride, ...(listed?.above ? { above: listed.above } : {}) }
        : listed;
    if (!prices)
      throw new UsageError(
        id === modelId
          ? `No built-in prices for ${id}; give --price-in and --price-out.`
          : `No built-in prices for ${id}; --price-in and --price-out price --model only, so use a judge or writer with list prices.`,
      );
    let real: Model;
    if (dryRun) {
      const shaped = provider === "anthropic" ? anthropicModel({ id, prices, client: NO_CLIENT }) : undefined;
      const extra = shaped?.extraOutputTokens;
      real = dryRunModel(id, prices, { reply: dryReply, ...(extra ? { extraOutputTokens: extra } : {}) });
    } else if (world.model) real = world.model(id, prices);
    else if (provider === "anthropic") real = anthropicModel({ id, prices });
    else {
      const apiKey = world.env.AI_GATEWAY_API_KEY;
      if (!apiKey) throw new UsageError("The gateway needs AI_GATEWAY_API_KEY.");
      real = gatewayModel({ id, prices, apiKey });
    }
    let model = budget.wrap(real);
    if (replyCache) {
      const cached = await cachedModel(model, join(cacheDir, "replies.jsonl"));
      hitCounters.push(cached.hits);
      model = cached;
    }
    made.set(id, model);
    return model;
  };
  const answerer = await make(modelId);
  const judge = benchmark.judged ? await make(values.judge ?? modelId) : undefined;

  const systemName = values.system ?? "open-memory";
  const k = int(values.k, "k");
  let storageName: StorageName | undefined;
  let endStorage = async () => {};
  let writer: Model | undefined;
  let system: QaSystem;
  switch (systemName) {
    case "none":
      system = noMemory;
      break;
    case "full":
      system = fullReplay(benchmark);
      break;
    case "lexical":
      system = lexicalRag(benchmark, k ?? 30);
      break;
    case "open-memory": {
      const name = values.storage ?? "memory";
      if (!(STORAGES as readonly string[]).includes(name)) throw new UsageError(`Unknown storage ${name}.`);
      storageName = name as StorageName;
      const config = storageConfig(storageName, databaseUrl ? { databaseUrl } : {});
      endStorage = config.end;
      writer = await make(values.writer ?? modelId);
      system = openMemorySystem(benchmark, {
        storage: config.make,
        writer,
        ...(k !== undefined ? { k } : {}),
      });
      break;
    }
    default:
      throw new UsageError(`Unknown system ${systemName}.`);
  }

  const limitConversations = int(values["limit-conversations"], "limit-conversations");
  const limitQuestions = int(values["limit-questions"], "limit-questions");
  if (limitConversations === 0 || limitQuestions === 0)
    throw new UsageError("--limit-conversations and --limit-questions must be 1 or more.");
  const sampleSeed = int(values["sample-seed"], "sample-seed") ?? 0;
  const limits: Record<string, number> = { sampleSeed };
  if (limitConversations !== undefined) limits.conversations = limitConversations;
  if (limitQuestions !== undefined) limits.questionsPerConversation = limitQuestions;
  if (k !== undefined) limits.k = k;
  let result: Awaited<ReturnType<typeof runQa>>;
  try {
    let last = 0;
    result = await runQa({
      benchmark,
      system,
      answerer,
      ...(judge ? { judge } : {}),
      seeds,
      sampleSeed,
      concurrency: int(values.concurrency, "concurrency") ?? 4,
      keepPredictions: values.predictions !== undefined,
      ...(limitConversations !== undefined ? { limitConversations } : {}),
      ...(limitQuestions !== undefined ? { limitQuestions } : {}),
      onProgress: (done, total) => {
        if (done - last >= 50 || done === total) {
          last = done;
          world.progress(`${done}/${total} answers, $${budget.spentUsd.toFixed(4)} so far`);
        }
      },
    });
  } finally {
    await endStorage();
  }

  if (dryRun) {
    if (result.errors.count > 0) {
      world.log(`The dry run hit ${result.errors.count} errors. First: ${result.errors.first}`);
      return 1;
    }
    world.log(
      `Dry run of ${suite} with ${system.name}: ${result.conversations} conversations, ${result.questions} questions × ${seeds.length} passes, ${budget.calls} calls, about ${budget.inputTokens} input and ${budget.outputTokens} output tokens with every reply at its full limit. Worst case: $${budget.spentUsd.toFixed(2)}.`,
    );
    return 0;
  }

  const info = (m: Model | undefined): ModelInfo | undefined =>
    m ? { id: m.id, ...(m.prices ? { prices: m.prices } : {}) } : undefined;
  const { predictions, ...qa } = result;
  const notes = [...benchmark.notes];
  if (provider === "anthropic")
    notes.push(
      "Models ran through the Anthropic SDK with no sampling parameters (current models refuse them): Haiku 5.5 with thinking off, Sonnet 5.5 thinking between tool calls only (so not at all here), other models at low effort. The benchmarks' own runs used temperature 0.",
    );
  if (budget.stopped)
    notes.push("The run stopped at its dollar cap; passes it cut short aren't in the overall score.");
  const report: Report = {
    tool: "open-memory-bench",
    suite,
    config:
      values.config ??
      `${system.name}${storageName ? `-${storageName}` : ""}-${modelId.replace(/^anthropic\//, "")}`,
    startedAt,
    finishedAt: new Date().toISOString(),
    commit,
    command,
    seeds,
    models: {
      answerer: info(answerer),
      ...(judge ? { judge: info(judge) } : {}),
      ...(writer ? { writer: info(writer) } : {}),
    },
    dataset: {
      name: spec.name,
      version: spec.version,
      url: spec.url,
      sha256: dataset.sha256,
      pinned: dataset.pinned,
      license: spec.license,
    },
    cost: {
      capUsd: capUsd as number,
      spentUsd: budget.spentUsd,
      calls: budget.calls,
      inputTokens: budget.inputTokens,
      outputTokens: budget.outputTokens,
      cacheHits: hitCounters.reduce((n, hits) => n + hits(), 0),
      stoppedAtCap: budget.stopped,
    },
    qa: { ...qa, system: system.name, ...(storageName ? { storage: storageName } : {}), limits },
    notes,
  };
  const paths = await writeReport(report, out);
  if (values.predictions && predictions)
    await writeFile(
      resolve(world.cwd, values.predictions),
      `${predictions.map((p) => JSON.stringify(p)).join("\n")}\n`,
    );
  world.log(markdown(report));
  world.progress(`wrote ${paths.json} and ${paths.md}`);
  if (result.overall.n === 0) {
    world.log(
      budget.stopped
        ? "No pass finished under the cap, so there's no score. Raise --budget-usd or narrow the run."
        : "No pass finished without errors, so there's no score.",
    );
    return 1;
  }
  return result.errors.count > 0 ? 1 : 0;
}

/**
 * The command line as the report keeps it: no password in a database URL (`--database-url` in either form,
 * or any URL with `user:pass@`), and only the file name of a `--data` path.
 */
export function redactArgs(argv: string[]): string[] {
  return argv.map((a, i) => {
    const prev = argv[i - 1];
    if (prev === "--database-url") return "<database-url>";
    if (a.startsWith("--database-url=")) return "--database-url=<database-url>";
    if (prev === "--data") return basename(a);
    if (a.startsWith("--data=")) return `--data=${basename(a.slice("--data=".length))}`;
    if (/^postgres(ql)?:\/\//.test(a)) return "<database-url>";
    return a.replace(/:\/\/[^/@\s]*@/g, "://");
  });
}

async function gateCommand(argv: string[], world: RunEnvironment): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      options: { baseline: { type: "string" }, require: { type: "string" } },
      allowPositionals: true,
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const files = parsed.positionals;
  if (files.length === 0) throw new UsageError("Give the reports to gate.");
  const read = async (file: string) => {
    let text: string;
    try {
      text = await readFile(resolve(world.cwd, file), "utf8");
    } catch (error) {
      throw new UsageError(`Can't read ${file}: ${(error as Error).message}`);
    }
    try {
      return { name: basename(file), report: JSON.parse(text) as Report };
    } catch {
      throw new UsageError(`${file} isn't JSON.`);
    }
  };
  const reports = await Promise.all(files.map(read));
  const baselineDir = parsed.values.baseline as string | undefined;
  let baselineFiles: string[] | undefined;
  if (baselineDir) {
    try {
      baselineFiles = (await readdir(resolve(world.cwd, baselineDir))).filter((n) => n.endsWith(".json"));
    } catch (error) {
      throw new UsageError(`Can't read --baseline ${baselineDir}: ${(error as Error).message}`);
    }
  }
  const baselines = baselineFiles
    ? await Promise.all(baselineFiles.map((n) => read(join(baselineDir as string, n))))
    : undefined;
  const required = (parsed.values.require as string | undefined)?.split(",").filter(Boolean);
  const checks = gate(reports, {
    ...(baselines ? { baselines } : {}),
    ...(required ? { require: required } : {}),
  });
  for (const c of checks) world.log(`${c.ok ? "pass" : "FAIL"}  ${c.report}: ${c.why}`);
  const failed = checks.filter((c) => !c.ok).length;
  world.log(failed ? `${failed} of ${checks.length} checks failed.` : `All ${checks.length} checks passed.`);
  return failed ? 1 : 0;
}

/** The command line. Returns the exit code: 0 ok, 1 a failure or violation, 2 a usage error. */
export async function main(argv: string[], world?: Partial<RunEnvironment>): Promise<number> {
  const env: RunEnvironment = {
    cwd: world?.cwd ?? process.cwd(),
    env: world?.env ?? process.env,
    log: world?.log ?? ((line) => console.log(line)),
    progress: world?.progress ?? ((line) => console.error(line)),
    ...(world?.model ? { model: world.model } : {}),
  };
  const [command, ...rest] = argv;
  try {
    if (command === "scenarios") return await scenariosCommand(rest[0]);
    if (command === "search") return await searchCommand(env);
    if (command === "run") return await runCommand(rest, env);
    if (command === "gate") return await gateCommand(rest, env);
    console.error(USAGE);
    return 2;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    if (error instanceof DatasetError) {
      console.error(error.message);
      return 1;
    }
    throw error;
  }
}
