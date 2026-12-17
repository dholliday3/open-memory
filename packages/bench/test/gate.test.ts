import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gate, main, type Report, worseBeyondInterval } from "../src/index.js";

const base = (over: Partial<Report> = {}): Report => ({
  tool: "open-memory-bench",
  suite: "leak",
  config: "memory+files",
  startedAt: "2026-12-17T00:00:00Z",
  finishedAt: "2026-12-17T00:01:00Z",
  commit: { sha: "abc", dirty: false },
  command: ["run", "leak"],
  seeds: [1],
  notes: [],
  ...over,
});

const suite = (passed: number, stored = 0, recalled = 0) => ({
  total: 10,
  passed,
  violations: { stored, recalled },
  byCovers: {},
  failures: [],
});

const interval = (mean: number, half: number, n = 3) => ({ mean, half, n });

const qaReport = (overall: number, half: number, single = overall, sha = "d1"): Report =>
  base({
    suite: "locomo",
    config: "open-memory-memory-claude-haiku-5-5",
    dataset: { name: "locomo", version: "x", url: "u", sha256: sha, pinned: true, license: "?" },
    qa: {
      conversations: 1,
      questions: 10,
      questionsByCategory: { "single-hop": 10 },
      seeds: [],
      overall: interval(overall, half),
      byCategory: { "single-hop": interval(single, half) },
      systemStats: {},
      stoppedAtCap: false,
      errors: { count: 0 },
      system: "open-memory",
      limits: {},
    },
  });

describe("gate", () => {
  it("compares intervals: worse only when the new top is below the old bottom", () => {
    expect(worseBeyondInterval(interval(0.5, 0.05), interval(0.6, 0.04))).toBe(true);
    expect(worseBeyondInterval(interval(0.55, 0.05), interval(0.6, 0.04))).toBe(false);
    expect(worseBeyondInterval(interval(Number.NaN, 0), interval(0.6, 0.04))).toBe(false);
  });

  it("passes clean scenario runs and fails a leak or a failed scenario", () => {
    const ok = gate([{ name: "a", report: base({ scenarios: { memory: suite(10), files: suite(10) } }) }]);
    expect(ok.every((c) => c.ok)).toBe(true);
    const bad = gate([
      { name: "b", report: base({ scenarios: { memory: suite(10, 0, 1), files: suite(9) } }) },
    ]);
    expect(bad.map((c) => c.ok)).toEqual([false, false]);
    expect(bad[0]?.why).toContain("1 recalled");
    expect(bad[1]?.why).toContain("1 of 10 scenarios failed");
  });

  it("fails a report made with uncommitted changes, and a missing required suite", () => {
    const checks = gate(
      [
        {
          name: "a",
          report: base({ commit: { sha: "abc", dirty: true }, scenarios: { memory: suite(10) } }),
        },
      ],
      { require: ["leak", "orgbench"] },
    );
    expect(checks.filter((c) => !c.ok).map((c) => c.report)).toEqual(["orgbench", "a"]);
  });

  it("gates a QA report on its baseline, per category too", () => {
    const baselines = [
      { name: "v0.1", report: { ...qaReport(0.6, 0.02), startedAt: "2026-11-01T00:00:00Z" } },
    ];
    expect(gate([{ name: "same", report: qaReport(0.59, 0.02) }], { baselines })[0]?.ok).toBe(true);
    const worse = gate([{ name: "worse", report: qaReport(0.5, 0.02) }], { baselines })[0];
    expect(worse?.ok).toBe(false);
    expect(worse?.why).toContain("overall");
    const category = gate([{ name: "cat", report: qaReport(0.6, 0.02, 0.4) }], { baselines })[0];
    expect(category?.why).toContain("single-hop");
    const other = gate([{ name: "other", report: qaReport(0.6, 0.02, 0.6, "d2") }], { baselines })[0];
    expect(other?.ok).toBe(false);
    expect(other?.why).toContain("different dataset");
    const none = qaReport(0.6, 0);
    none.qa!.overall = interval(Number.NaN, 0, 0);
    expect(gate([{ name: "none", report: none }])[0]?.ok).toBe(false);
  });

  it("fails when a baseline is given but nothing in it matches, or it can't be compared", () => {
    const old = { ...qaReport(0.8, 0.02), startedAt: "2026-11-01T00:00:00Z" };
    const renamed = { ...old, config: "renamed" };
    const unmatched = gate([{ name: "r", report: qaReport(0.3, 0.02) }], {
      baselines: [{ name: "b", report: renamed }],
    });
    expect(unmatched[0]?.ok).toBe(false);
    expect(unmatched[0]?.why).toContain("no report in the baseline folder");
    expect(gate([{ name: "r", report: qaReport(0.3, 0.02) }], { baselines: [] })[0]?.ok).toBe(false);
    const otherJudge = { ...old, models: { judge: { id: "claude-sonnet-5-5" } } } as Report;
    expect(
      gate([{ name: "r", report: qaReport(0.8, 0.02) }], {
        baselines: [{ name: "b", report: otherJudge }],
      })[0]?.ok,
    ).toBe(false);
    const itself = qaReport(0.6, 0.02);
    expect(
      gate([{ name: "r", report: itself }], { baselines: [{ name: "r", report: itself }] })[0]?.why,
    ).toContain("no report in the baseline folder");
    const withSelf = gate([{ name: "r", report: itself }], {
      baselines: [
        { name: "r", report: itself },
        { name: "b", report: old },
      ],
    })[0];
    expect(withSelf?.why).toContain("worse than b");
    const cappedBase = { ...old, qa: { ...old.qa!, stoppedAtCap: true } };
    expect(
      gate([{ name: "r", report: qaReport(0.8, 0.02) }], {
        baselines: [{ name: "b", report: cappedBase }],
      })[0]?.why,
    ).toContain("partial run");
    const noQuestions = qaReport(0.6, 0);
    noQuestions.qa!.questions = 0;
    noQuestions.qa!.overall = interval(Number.NaN, Number.NaN, 1);
    expect(gate([{ name: "q", report: noQuestions }])[0]?.why).toContain("asked no questions");
    const nul = gate([{ name: "x", report: null as unknown as Report }], { require: ["locomo"] });
    expect(nul.length).toBe(2);
    expect(nul.every((c) => !c.ok)).toBe(true);
    const empty = { ...old, qa: { ...old.qa!, overall: interval(Number.NaN, 0, 0) } };
    expect(
      gate([{ name: "r", report: qaReport(0.3, 0.02) }], { baselines: [{ name: "b", report: empty }] })[0]
        ?.why,
    ).toContain("no complete pass");
    const twice = gate([{ name: "r", report: qaReport(0.8, 0.02) }], {
      baselines: [
        { name: "b1", report: old },
        { name: "b2", report: old },
      ],
    });
    expect(twice[0]?.why).toContain("2 baseline reports match");
  });

  it("fails partial QA runs, empty runs, empty reports and reports from outside git", () => {
    const capped = qaReport(0.6, 0);
    capped.qa!.stoppedAtCap = true;
    expect(gate([{ name: "c", report: capped }])[0]?.why).toContain("dollar cap");
    const errored = qaReport(0.6, 0);
    errored.qa!.errors = { count: 4 };
    expect(gate([{ name: "e", report: errored }])[0]?.why).toContain("4 calls failed");
    const short = { ...qaReport(0.6, 0), seeds: [1, 2, 3, 4] };
    expect(gate([{ name: "s", report: short }])[0]?.why).toContain("3 of 4 passes");
    const zero = gate([{ name: "z", report: base({ scenarios: { memory: { ...suite(0), total: 0 } } }) }]);
    expect(zero[0]?.why).toContain("no scenarios ran");
    expect(gate([{ name: "n", report: base() }])[0]?.why).toContain("no scenario or QA results");
    const outside = gate([{ name: "o", report: base({ commit: null, scenarios: { memory: suite(10) } }) }]);
    expect(outside.find((c) => !c.ok)?.why).toContain("outside git");
  });
});

describe("gate command", () => {
  let dir: string;
  const lines: string[] = [];
  const world = () => ({ cwd: dir, env: {}, log: (l: string) => void lines.push(l), progress: () => {} });
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "om-gate-"));
    await writeFile(join(dir, "leak.json"), JSON.stringify(base({ scenarios: { memory: suite(10) } })));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("exits 0 when every check passes and 1 when a required suite is missing", async () => {
    expect(await main(["gate", "leak.json", "--require", "leak"], world())).toBe(0);
    lines.length = 0;
    expect(await main(["gate", "leak.json", "--require", "leak,orgbench"], world())).toBe(1);
    expect(lines.join("\n")).toContain("FAIL  orgbench: required suite has no report");
    expect(await main(["gate"], world())).toBe(2);
    expect(await main(["gate", "missing.json"], world())).toBe(2);
    expect(await main(["gate", "leak.json", "--baseline", "no-such-dir"], world())).toBe(2);
    await writeFile(join(dir, "bad.json"), "{");
    expect(await main(["gate", "bad.json"], world())).toBe(2);
  });
});
