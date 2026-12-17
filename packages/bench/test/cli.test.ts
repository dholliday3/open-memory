import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  leakScenarios,
  loadScenarios,
  main,
  ORGBENCH_CATEGORIES,
  orgbenchScenarios,
  type Prices,
  pricesFor,
  type Report,
  redactArgs,
  runScenarioSuite,
  scriptedModel,
  storageConfig,
} from "../src/index.js";
import { LOCOMO_FIXTURE } from "./fixtures.js";

const databaseUrl = process.env.OPEN_MEMORY_TEST_DATABASE_URL;
let dir: string;
const lines: string[] = [];
const world = () => ({ cwd: dir, env: {}, log: (l: string) => void lines.push(l), progress: () => {} });

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "om-bench-cli-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const reports = async (sub: string) => {
  const names = (await readdir(join(dir, sub))).filter((n) => n.endsWith(".json"));
  return Promise.all(names.map(async (n) => JSON.parse(await readFile(join(dir, sub, n), "utf8")) as Report));
};

describe("deterministic suites", () => {
  it("OrgBench passes with no violations on every storage it can reach", async () => {
    const scenarios = orgbenchScenarios({ seeds: [1], split: "test", perCategory: 1 });
    const generated = new Set(scenarios.map((s) => ORGBENCH_CATEGORIES.find((c) => s.id.includes(`-${c}-`))));
    expect(generated.size).toBeGreaterThan(5);
    const names = ["memory", "files", ...(databaseUrl ? ["postgres" as const] : [])] as const;
    for (const name of names) {
      const config = storageConfig(name, databaseUrl ? { databaseUrl } : {});
      try {
        const r = await runScenarioSuite(scenarios, config.make);
        expect(r.failures.map((f) => f.detail).join("\n"), name).toBe("");
        expect(r.violations, name).toEqual({ stored: 0, recalled: 0 });
        expect(r.total).toBe(scenarios.length);
      } finally {
        await config.end();
      }
    }
  });

  it("the leak suite takes the leak and containment scenarios from both sources", async () => {
    const handWritten = (await loadScenarios(new URL("../scenarios", import.meta.url).pathname)).map(
      (l) => l.scenario,
    );
    const leak = leakScenarios(handWritten, { seeds: [1], perCategory: 1 });
    expect(leak.some((s) => s.covers === "leak")).toBe(true);
    expect(leak.some((s) => s.id.startsWith("orgbench-") && s.id.includes("-test-"))).toBe(true);
    expect(
      leak.every((s) => s.covers === "leak" || s.covers === "containment" || s.id.startsWith("orgbench-")),
    ).toBe(true);
  });

  it("run orgbench writes a JSON and Markdown report and exits 0", async () => {
    const code = await main(
      ["run", "orgbench", "--storage", "memory", "--seeds", "1", "--per-category", "1", "--out", "out-org"],
      world(),
    );
    expect(code).toBe(0);
    const [report] = await reports("out-org");
    expect(report).toMatchObject({ suite: "orgbench", config: "dev-memory", seeds: [1] });
    expect(report?.scenarios?.memory?.violations).toEqual({ stored: 0, recalled: 0 });
    expect((await readdir(join(dir, "out-org"))).some((n) => n.endsWith(".md"))).toBe(true);
  });
});

describe("model suites", () => {
  const data = () => join(dir, "locomo-fixture.json");
  beforeAll(async () => {
    await writeFile(data(), LOCOMO_FIXTURE);
  });

  it("refuse to run without a cap, and reject unknown suites", async () => {
    expect(await main(["run", "locomo", "--data", data(), "--allow-unpinned"], world())).toBe(2);
    expect(await main(["run", "nope"], world())).toBe(2);
    expect(await main(["bogus"], world())).toBe(2);
  });

  it("refuse a dataset file that doesn't match the pinned checksum", async () => {
    expect(await main(["run", "locomo", "--data", data(), "--budget-usd", "1"], world())).toBe(1);
  });
});

describe("model suites on a scripted model", () => {
  // The LongMemEval spec has no pinned checksum, so a fixture file loads with --allow-unpinned.
  const lme = JSON.stringify([
    {
      question_id: "q1",
      question_type: "single-session-user",
      question: "What is my dog's name?",
      answer: "Biscuit",
      question_date: "2023/06/01 (Thu) 10:00",
      haystack_session_ids: ["s1", "s2"],
      haystack_dates: ["2023/05/20 (Sat) 02:21", "2023/05/21 (Sun) 09:00"],
      haystack_sessions: [
        [{ role: "user", content: "My dog Biscuit chewed my shoes." }],
        [{ role: "user", content: "I'm planning a trip to Lisbon in June." }],
      ],
    },
  ]);
  const file = () => join(dir, "lme-fixture.json");
  beforeAll(async () => {
    await writeFile(file(), lme);
  });

  const scripted = (id: string) =>
    scriptedModel(
      id,
      (r) => {
        if (r.system?.startsWith("You keep long-term memory"))
          return r.prompt.includes("Biscuit")
            ? '{"title":"Dog","body":"The user\'s dog is called Biscuit (20 May 2023)."}'
            : '{"title":"Trip","body":"The user plans a trip to Lisbon in June 2023."}';
        if (r.prompt.startsWith("I will give you a question"))
          return r.prompt.includes("Model Response: Biscuit") ? "yes" : "no";
        return r.prompt.includes("Biscuit") ? "Biscuit" : "I don't know";
      },
      { inputPerMTok: 1, outputPerMTok: 1 },
    );

  it("runs open-memory end to end, caps spend, and records the run", async () => {
    lines.length = 0;
    const code = await main(
      [
        "run",
        "longmemeval-s",
        "--data",
        file(),
        "--allow-unpinned",
        "--budget-usd",
        "1",
        "--seeds",
        "2",
        "--cache-dir",
        join(dir, "cache"),
        "--out",
        "out-lme",
        "--predictions",
        "preds.jsonl",
      ],
      { ...world(), model: (id) => scripted(id) },
    );
    expect(code).toBe(0);
    const [report] = await reports("out-lme");
    expect(report?.qa?.overall.mean).toBe(1);
    expect(report?.qa?.systemStats).toMatchObject({ notesWritten: 2, writesRefused: 0 });
    expect(report?.dataset).toMatchObject({ name: "longmemeval-s", pinned: false });
    expect(report?.cost?.spentUsd).toBeGreaterThan(0);
    expect(report?.cost?.spentUsd).toBeLessThanOrEqual(1);
    expect(report?.config).toBe("open-memory-memory-claude-haiku-5-5");
    expect(report?.notes.join(" ")).toContain("Anthropic SDK");
    expect((await readFile(join(dir, "preds.jsonl"), "utf8")).trim().split("\n")).toHaveLength(2);

    // A rerun reuses every reply from the cache and spends nothing.
    const again = await main(
      [
        "run",
        "longmemeval-s",
        "--data",
        file(),
        "--allow-unpinned",
        "--budget-usd",
        "1",
        "--seeds",
        "2",
        "--cache-dir",
        join(dir, "cache"),
        "--out",
        "out-lme2",
      ],
      { ...world(), model: (id) => scripted(id) },
    );
    expect(again).toBe(0);
    const [second] = await reports("out-lme2");
    expect(second?.cost?.spentUsd).toBe(0);
    expect(second?.cost?.cacheHits).toBeGreaterThan(0);
  });

  it("prices a dry run without building a real model", async () => {
    lines.length = 0;
    const code = await main(
      [
        "run",
        "longmemeval-s",
        "--data",
        file(),
        "--allow-unpinned",
        "--dry-run",
        "--model",
        "claude-opus-5-5",
      ],
      {
        ...world(),
        model: () => {
          throw new Error("a dry run built a real model");
        },
      },
    );
    expect(code).toBe(0);
    const summary = lines.join("\n");
    expect(summary).toMatch(
      /Dry run of longmemeval-s with open-memory: 1 conversations, 1 questions × 3 passes/,
    );
    // Opus thinks, so its worst case counts the thinking allowance.
    expect(summary).toMatch(/Worst case: \$\d+\.\d\d/);
  });

  it("keeps a Postgres URL out of the report", async () => {
    const code = await main(
      [
        "run",
        "orgbench",
        "--storage",
        "memory",
        "--seeds",
        "1",
        "--per-category",
        "1",
        "--out",
        "out-url",
        "--database-url",
        "postgres://u:secret@h/db",
      ],
      world(),
    );
    expect(code).toBe(0);
    const [report] = await reports("out-url");
    expect(report?.command.join(" ")).not.toContain("secret");
    expect(report?.command).toContain("<database-url>");
  });

  it("redacts every form of a database URL and shortens a data path", () => {
    expect(
      redactArgs([
        "--database-url=postgres://u:secret@h/db",
        "--data",
        "/home/me/private/locomo10.json",
        "--data=/tmp/x/lme.json",
        "--note",
        "https://user:pw@example.test/path",
        "postgres://h/db?password=secret",
      ]),
    ).toEqual([
      "--database-url=<database-url>",
      "--data",
      "locomo10.json",
      "--data=lme.json",
      "--note",
      "https://example.test/path",
      "<database-url>",
    ]);
  });

  it("applies --price-in and --price-out to the answering model only", async () => {
    // The run hands each model the prices it chose.
    const priced = { ...world(), model: (id: string, prices: Prices) => ({ ...scripted(id), prices }) };
    const args = (judge: string, out: string) => [
      "run",
      "longmemeval-s",
      "--data",
      file(),
      "--allow-unpinned",
      "--budget-usd",
      "1",
      "--seeds",
      "1",
      "--system",
      "full",
      "--no-reply-cache",
      "--model",
      "custom-model",
      "--price-in",
      "3",
      "--price-out",
      "3",
      "--judge",
      judge,
      "--out",
      out,
    ];
    expect(await main(args("claude-haiku-5-5", "out-price"), priced)).toBe(0);
    const [report] = await reports("out-price");
    expect(report?.models?.answerer?.prices).toEqual({ inputPerMTok: 3, outputPerMTok: 3 });
    expect(report?.models?.judge?.prices).toEqual(pricesFor("claude-haiku-5-5"));
    expect(await main(args("another-custom-model", "out-price2"), priced)).toBe(2);
  });

  it("exits 1 when the cap stops the run before any pass finishes", async () => {
    lines.length = 0;
    const code = await main(
      [
        "run",
        "longmemeval-s",
        "--data",
        file(),
        "--allow-unpinned",
        "--budget-usd",
        "0.000001",
        "--no-reply-cache",
        "--out",
        "out-capped",
      ],
      { ...world(), model: (id) => scripted(id) },
    );
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("No pass finished under the cap");
  });
});
