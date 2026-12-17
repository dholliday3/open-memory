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
  /**
   * Earlier reports to compare against, matched by suite, config, models and limits. When given, every
   * QA report must have exactly one match, so a renamed config or the wrong folder can't pass unchecked.
   */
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
      ...(s.total === 0 ? ["no scenarios ran"] : []),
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

/**
 * Two QA reports compare only when they ran the same suite, system, storage and models on the same
 * question sample: suite, config, the answerer, judge and writer, and the limits (sample seed, k).
 */
function sameSetup(a: Report, b: Report): boolean {
  const ids = (r: Report) =>
    [r.models?.answerer?.id, r.models?.judge?.id, r.models?.writer?.id].map((x) => x ?? "").join("|");
  const limits = (r: Report) =>
    JSON.stringify(Object.entries(r.qa?.limits ?? {}).sort(([x], [y]) => x.localeCompare(y)));
  return (
    a.suite === b.suite &&
    a.config === b.config &&
    a.qa?.system === b.qa?.system &&
    a.qa?.storage === b.qa?.storage &&
    ids(a) === ids(b) &&
    limits(a) === limits(b)
  );
}

function checkQa(name: string, r: Report, baselines: GateOptions["baselines"]): GateCheck[] {
  const qa = r.qa;
  if (!qa) return [];
  const fail = (why: string) => [{ report: name, ok: false, why }];
  if (qa.questions === 0 || !Number.isFinite(qa.overall.mean))
    return fail("asked no questions, so there is no score to gate on");
  if (qa.overall.n === 0) return fail("no complete pass, so there is no score to gate on");
  const partial = [
    ...(qa.stoppedAtCap ? ["stopped at the dollar cap"] : []),
    ...(qa.errors.count > 0 ? [`${qa.errors.count} calls failed`] : []),
    ...(qa.overall.n < r.seeds.length ? [`${qa.overall.n} of ${r.seeds.length} passes complete`] : []),
  ];
  if (partial.length) return fail(`partial run: ${partial.join("; ")}`);
  if (baselines === undefined)
    return [{ report: name, ok: true, why: `overall ${show(qa.overall)}; no baseline given` }];
  const matches = baselines.filter(
    (b) =>
      isReport(b.report) &&
      b.report.qa !== undefined &&
      b.report.startedAt !== r.startedAt &&
      sameSetup(b.report, r),
  );
  if (matches.length === 0)
    return fail("no report in the baseline folder ran the same suite, config, models and limits");
  if (matches.length > 1)
    return fail(
      `${matches.length} baseline reports match (${matches.map((m) => m.name).join(", ")}); keep one`,
    );
  const base = matches[0] as { name: string; report: Report };
  const before = base.report.qa as NonNullable<Report["qa"]>;
  if (before.overall.n === 0 || !Number.isFinite(before.overall.mean))
    return fail(`baseline ${base.name} has no complete pass to compare against`);
  if (before.stoppedAtCap || before.errors.count > 0 || before.overall.n < base.report.seeds.length)
    return fail(`baseline ${base.name} is a partial run, so it isn't a fair bar`);
  if (!base.report.commit || base.report.commit.dirty)
    return fail(`baseline ${base.name} wasn't made from a clean commit`);
  if (base.report.dataset?.sha256 !== r.dataset?.sha256 || before.questions !== qa.questions)
    return fail(
      `baseline ${base.name} ran on a different dataset or question set, so the scores don't compare`,
    );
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

/** Enough of a report's shape to gate on; anything else is reported, not thrown on. */
function isReport(r: unknown): r is Report {
  if (r === null || typeof r !== "object") return false;
  const x = r as Partial<Report>;
  if (x.tool !== "open-memory-bench" || typeof x.suite !== "string" || !Array.isArray(x.seeds)) return false;
  if (x.scenarios !== undefined) {
    if (x.scenarios === null || typeof x.scenarios !== "object") return false;
    for (const s of Object.values(x.scenarios))
      if (
        typeof s?.total !== "number" ||
        typeof s.passed !== "number" ||
        typeof s.violations?.stored !== "number" ||
        typeof s.violations?.recalled !== "number"
      )
        return false;
  }
  if (x.qa !== undefined) {
    const q = x.qa;
    if (
      q === null ||
      typeof q !== "object" ||
      typeof q.questions !== "number" ||
      typeof q.overall?.n !== "number" ||
      typeof q.errors?.count !== "number" ||
      q.byCategory === null ||
      typeof q.byCategory !== "object"
    )
      return false;
  }
  return true;
}

export function gate(
  reports: Array<{ name: string; report: Report }>,
  options: GateOptions = {},
): GateCheck[] {
  const checks: GateCheck[] = [];
  for (const suite of options.require ?? [])
    if (!reports.some((r) => isReport(r.report) && r.report.suite === suite))
      checks.push({ report: suite, ok: false, why: "required suite has no report" });
  for (const { name, report } of reports) {
    if (!isReport(report)) {
      checks.push({ report: name, ok: false, why: "not an open-memory-bench report this gate can read" });
      continue;
    }
    const own = [...checkScenarios(name, report), ...checkQa(name, report, options.baselines)];
    checks.push(
      ...(own.length ? own : [{ report: name, ok: false, why: "has no scenario or QA results to gate on" }]),
    );
    if (report.commit === null || report.commit === undefined)
      checks.push({ report: name, ok: false, why: "ran outside git, so it can't vouch for a commit" });
    else if (report.commit.dirty)
      checks.push({
        report: name,
        ok: false,
        why: "ran with uncommitted changes, so it can't vouch for a commit",
      });
  }
  return checks;
}
