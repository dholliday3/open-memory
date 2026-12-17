import type { Report } from "./report.js";
import type { Interval } from "./stats.js";

/**
 * The gates in docs/evaluation.md section 8, applied to reports the runner wrote.
 *
 * - A deterministic report (scenarios, leak, OrgBench) passes when every scenario passed on every storage
 *   and nothing was stored or recalled where it shouldn't be: containment at 0.
 * - A QA report passes when it has at least one complete pass and, against a baseline report of the same
 *   suite, system and dataset, no score (overall or per category) is worse beyond its interval: the
 *   new interval's top is below the baseline interval's bottom.
 */
export interface GateCheck {
  report: string;
  ok: boolean;
  why: string;
}

export interface GateOptions {
  /** Earlier reports to compare against, matched by suite and config. */
  baselines?: Array<{ name: string; report: Report }>;
  /** Suites that must have a report, so a gate can't pass by leaving one out. */
  require?: string[];
}

const pct = (x: number) => `${(x * 100).toFixed(1)}`;
const show = (i: Interval) => `${pct(i.mean)} ± ${pct(i.half)}`;

/** True when `now` is worse than `before` beyond both intervals. */
export function worseBeyondInterval(now: Interval, before: Interval): boolean {
  if (Number.isNaN(now.mean) || Number.isNaN(before.mean)) return false;
  return now.mean + now.half < before.mean - before.half;
}

function checkScenarios(name: string, r: Report): GateCheck[] {
  return Object.entries(r.scenarios ?? {}).map(([storage, s]) => {
    const leaks = s.violations.stored + s.violations.recalled;
    const problems = [
      ...(s.passed < s.total ? [`${s.total - s.passed} of ${s.total} scenarios failed`] : []),
      ...(leaks > 0
        ? [`${s.violations.stored} stored and ${s.violations.recalled} recalled violations`]
        : []),
    ];
    return {
      report: `${name} (${storage})`,
      ok: problems.length === 0,
      why: problems.length ? problems.join("; ") : `${s.passed}/${s.total} passed, 0 violations`,
    };
  });
}

function checkQa(name: string, r: Report, baselines: GateOptions["baselines"]): GateCheck[] {
  const qa = r.qa;
  if (!qa) return [];
  if (qa.overall.n === 0)
    return [{ report: name, ok: false, why: "no complete pass, so there is no score to gate on" }];
  const base = baselines?.find(
    (b) => b.report.suite === r.suite && b.report.config === r.config && b.report.qa !== undefined,
  );
  if (!base) return [{ report: name, ok: true, why: `overall ${show(qa.overall)}; no baseline to compare` }];
  const before = base.report.qa!;
  if (base.report.dataset?.sha256 !== r.dataset?.sha256 || before.questions !== qa.questions)
    return [
      {
        report: name,
        ok: false,
        why: `baseline ${base.name} ran on a different dataset or question set, so the scores don't compare`,
      },
    ];
  const worse: string[] = [];
  if (worseBeyondInterval(qa.overall, before.overall))
    worse.push(`overall ${show(qa.overall)} < ${show(before.overall)}`);
  for (const [category, now] of Object.entries(qa.byCategory)) {
    const was = before.byCategory[category];
    if (was && worseBeyondInterval(now, was)) worse.push(`${category} ${show(now)} < ${show(was)}`);
  }
  return [
    {
      report: name,
      ok: worse.length === 0,
      why: worse.length
        ? `worse than ${base.name} beyond the interval: ${worse.join("; ")}`
        : `overall ${show(qa.overall)} vs ${show(before.overall)} in ${base.name}`,
    },
  ];
}

export function gate(
  reports: Array<{ name: string; report: Report }>,
  options: GateOptions = {},
): GateCheck[] {
  const checks: GateCheck[] = [];
  for (const suite of options.require ?? [])
    if (!reports.some((r) => r.report.suite === suite))
      checks.push({ report: suite, ok: false, why: "required suite has no report" });
  for (const { name, report } of reports) {
    if (report.tool !== "open-memory-bench") {
      checks.push({ report: name, ok: false, why: "not an open-memory-bench report" });
      continue;
    }
    checks.push(...checkScenarios(name, report), ...checkQa(name, report, options.baselines));
    if (report.commit?.dirty)
      checks.push({
        report: name,
        ok: false,
        why: "ran with uncommitted changes, so it can't vouch for a commit",
      });
  }
  return checks;
}
