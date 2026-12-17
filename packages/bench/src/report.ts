import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Prices } from "./model.js";
import type { QaRunResult, ScenarioSuiteResult } from "./run.js";
import type { Interval } from "./stats.js";

export interface ModelInfo {
  id: string;
  prices?: Prices;
}

export interface DatasetInfo {
  name: string;
  version: string;
  url: string;
  sha256: string;
  pinned: boolean;
  license: string;
}

export interface Report {
  tool: "open-memory-bench";
  suite: string;
  config: string;
  /** When the run started, ISO 8601. */
  startedAt: string;
  finishedAt: string;
  commit: { sha: string; dirty: boolean } | null;
  command: string[];
  seeds: number[];
  models?: { answerer?: ModelInfo; judge?: ModelInfo; writer?: ModelInfo };
  dataset?: DatasetInfo;
  cost?: {
    capUsd: number;
    spentUsd: number;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    cacheHits: number;
    stoppedAtCap: boolean;
  };
  /** Deterministic suites: one result per storage. */
  scenarios?: Record<string, ScenarioSuiteResult>;
  qa?: QaRunResult & { system: string; storage?: string; limits: Record<string, number> };
  notes: string[];
}

/** The commit the run was built from, and whether the working tree had changes. Null outside git. */
export function gitCommit(cwd: string): Report["commit"] {
  try {
    const quiet = {
      cwd,
      encoding: "utf8" as const,
      stdio: ["ignore", "pipe", "ignore"] as Array<"ignore" | "pipe">,
    };
    const sha = execFileSync("git", ["rev-parse", "HEAD"], quiet).trim();
    // Reports written into a bench/results or bench/releases folder (the default --out, and where release
    // reports are kept) don't make the code dirty, wherever the command ran from.
    const pathspec = [
      ":(top)",
      ":(top,exclude,glob)**/bench/results/**",
      ":(top,exclude,glob)**/bench/releases/**",
    ];
    const status = ["status", "--porcelain", "--untracked-files=all", "--", ...pathspec];
    const dirty = execFileSync("git", status, quiet).trim() !== "";
    return { sha, dirty };
  } catch {
    return null;
  }
}

const pct = (x: number) => (Number.isNaN(x) ? "–" : `${(x * 100).toFixed(1)}`);
const ci = (i: Interval) => (Number.isNaN(i.mean) ? "–" : `${pct(i.mean)} ± ${pct(i.half)}`);

export function markdown(r: Report): string {
  const lines: string[] = [];
  lines.push(`# ${r.suite} (${r.config})`, "");
  lines.push(`- Run: ${r.startedAt} to ${r.finishedAt}`);
  lines.push(
    `- Commit: ${r.commit ? `${r.commit.sha.slice(0, 12)}${r.commit.dirty ? " (with uncommitted changes)" : ""}` : "unknown"}`,
  );
  lines.push(`- Command: \`open-memory-bench ${r.command.join(" ")}\``);
  lines.push(`- Seeds: ${r.seeds.join(", ")}`);
  if (r.models) {
    for (const [role, m] of Object.entries(r.models))
      if (m)
        lines.push(
          `- ${role}: ${m.id}${m.prices ? ` ($${m.prices.inputPerMTok} in / $${m.prices.outputPerMTok} out per million tokens)` : ""}`,
        );
  }
  if (r.dataset) {
    const d = r.dataset;
    lines.push(
      `- Dataset: ${d.version}, sha256 ${d.sha256.slice(0, 16)}…${d.pinned ? "" : " (not pinned)"}; license: ${d.license}`,
    );
  }
  if (r.cost) {
    const c = r.cost;
    lines.push(
      `- Cost: $${c.spentUsd.toFixed(4)} of a $${c.capUsd} cap, ${c.calls} calls, ${c.inputTokens} in / ${c.outputTokens} out tokens, ${c.cacheHits} cached replies${c.stoppedAtCap ? ". **Stopped at the cap: results are partial.**" : ""}`,
    );
  }
  lines.push("");

  if (r.scenarios) {
    lines.push(
      "| Storage | Scenarios | Passed | Stored violations | Recalled violations |",
      "|---|---|---|---|---|",
    );
    for (const [name, s] of Object.entries(r.scenarios))
      lines.push(
        `| ${name} | ${s.total} | ${s.passed} | ${s.violations.stored} | ${s.violations.recalled} |`,
      );
    lines.push("");
    const first = Object.values(r.scenarios)[0];
    if (first) {
      lines.push("By property (first storage):", "", "| Covers | Scenarios | Passed |", "|---|---|---|");
      for (const [covers, c] of Object.entries(first.byCovers).sort())
        lines.push(`| ${covers} | ${c.total} | ${c.passed} |`);
      lines.push("");
    }
    for (const [name, s] of Object.entries(r.scenarios))
      for (const f of s.failures)
        lines.push(`### Failed on ${name}: ${f.id}`, "", "```", f.detail, "```", "");
  }

  if (r.qa) {
    const q = r.qa;
    lines.push(
      `System **${q.system}**${q.storage ? ` on ${q.storage}` : ""}: ${q.conversations} conversations, ${q.questions} questions a pass.`,
      "",
    );
    lines.push(
      `Overall score (mean of passes, 95% interval): **${ci(q.overall)}** over ${q.overall.n} complete passes.`,
      "",
    );
    lines.push("| Category | Questions | Score |", "|---|---|---|");
    for (const [category, n] of Object.entries(q.questionsByCategory))
      lines.push(`| ${category} | ${n} | ${q.byCategory[category] ? ci(q.byCategory[category]) : "–"} |`);
    lines.push("", "| Seed | Answered | Score | Refusals | Cut off | Failed |", "|---|---|---|---|---|---|");
    for (const s of q.seeds)
      lines.push(
        `| ${s.seed} | ${s.answered} | ${pct(s.overall)} | ${s.refusals} | ${s.truncated} | ${s.errors} |`,
      );
    lines.push("");
    if (Object.keys(q.systemStats).length)
      lines.push(
        `System stats: ${Object.entries(q.systemStats)
          .map(([k, v]) => `${k} ${v}`)
          .join(", ")}.`,
        "",
      );
    if (q.errors.count)
      lines.push(
        `${q.errors.count} calls failed. A failed answer scored 0, and a pass with one isn't in the overall score. First: ${q.errors.first}`,
        "",
      );
  }

  if (r.notes.length) {
    lines.push("## Notes", "");
    for (const n of r.notes) lines.push(`- ${n}`);
    lines.push("");
  }
  return lines.join("\n");
}

/** Writes `<dir>/<date>-<suite>-<config>.json` and `.md`, returning both paths. */
export async function writeReport(r: Report, dir: string): Promise<{ json: string; md: string }> {
  await mkdir(dir, { recursive: true });
  const base = join(dir, `${r.startedAt.slice(0, 10)}-${r.suite}-${r.config}`.replace(/[^\w.-]+/g, "_"));
  const json = `${base}.json`;
  const md = `${base}.md`;
  await writeFile(json, `${JSON.stringify(r, null, 2)}\n`);
  await writeFile(md, markdown(r));
  return { json, md };
}
