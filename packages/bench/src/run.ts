import { createHash } from "node:crypto";
import type { Storage } from "@dholliday3/open-memory-core";
import type { Context, QaBenchmark } from "./benchmarks.js";
import { BudgetExceeded, type Model } from "./model.js";
import { ORGBENCH_CATEGORIES, orgbench, type Split } from "./orgbench.js";
import type { Conversation, Question } from "./qa.js";
import { formatResult, runScenario } from "./runner.js";
import type { Scenario } from "./scenario.js";
import { type Interval, interval, rng, sample } from "./stats.js";
import type { PreparedConversation, QaSystem } from "./systems.js";

/** A fresh, empty storage and how to throw it away. */
export type StorageFactory = () => Promise<{ storage: Storage; close?: () => Promise<void> }>;

// ------------------------------------------------------------------------------------------ scenarios

export interface ScenarioSuiteResult {
  total: number;
  passed: number;
  /** Violations across every scenario, not only leak ones. */
  violations: { stored: number; recalled: number };
  /** Scenarios by OrgBench category, or by the property a hand-written one covers: how many ran and passed. */
  byCovers: Record<string, { total: number; passed: number }>;
  /** Each failed scenario's id and the runner's account of it. */
  failures: Array<{ id: string; detail: string }>;
}

/** Runs scenarios one by one, each on a fresh storage, and counts passes and violations. */
export async function runScenarioSuite(
  scenarios: Scenario[],
  storage: StorageFactory,
): Promise<ScenarioSuiteResult> {
  const result: ScenarioSuiteResult = {
    total: 0,
    passed: 0,
    violations: { stored: 0, recalled: 0 },
    byCovers: {},
    failures: [],
  };
  for (const scenario of scenarios) {
    const made = await storage();
    let r: Awaited<ReturnType<typeof runScenario>>;
    try {
      r = await runScenario(scenario, { storage: made.storage });
    } finally {
      await made.close?.();
    }
    result.total++;
    // OrgBench scenarios group by their category, hand-written ones by the property they cover.
    const group = ORGBENCH_CATEGORIES.find(
      (c) => scenario.id.startsWith("orgbench-") && scenario.id.includes(`-${c}-`),
    );
    const key = group ?? scenario.covers ?? "other";
    result.byCovers[key] ??= { total: 0, passed: 0 };
    const covers = result.byCovers[key];
    covers.total++;
    if (r.passed) {
      result.passed++;
      covers.passed++;
    } else result.failures.push({ id: scenario.id, detail: formatResult(r) });
    for (const v of r.violations) result.violations[v.level]++;
  }
  return result;
}

export interface OrgBenchSuiteOptions {
  seeds: number[];
  split: Split;
  perCategory?: number;
}

/** OrgBench scenarios for every seed. */
export const orgbenchScenarios = (o: OrgBenchSuiteOptions) =>
  o.seeds.flatMap((seed) =>
    orgbench({
      seed,
      split: o.split,
      ...(o.perCategory !== undefined ? { perCategory: o.perCategory } : {}),
    }),
  );

/**
 * The leak suite: every hand-written scenario about leaks or containment, and OrgBench's containment
 * categories on both splits for every seed.
 */
export function leakScenarios(
  handWritten: Scenario[],
  o: { seeds: number[]; perCategory?: number },
): Scenario[] {
  const categories = ORGBENCH_CATEGORIES.filter((c) => c.startsWith("containment-"));
  const generated = o.seeds.flatMap((seed) =>
    (["dev", "test"] as const).flatMap((split) =>
      orgbench({
        seed,
        split,
        categories,
        ...(o.perCategory !== undefined ? { perCategory: o.perCategory } : {}),
      }),
    ),
  );
  return [...handWritten.filter((s) => s.covers === "leak" || s.covers === "containment"), ...generated];
}

// ------------------------------------------------------------------------------------- QA benchmarks

export interface QaRunOptions {
  benchmark: QaBenchmark;
  system: QaSystem;
  /** The answering model, already wrapped in the run's budget. */
  answerer: Model;
  /** The judge, already wrapped in the budget, for benchmarks that use one. */
  judge?: Model;
  /** One full pass per seed. Seeds change the answer prompts' random parts and repeat the model calls. */
  seeds: number[];
  /** Pick this many conversations (seeded by `sampleSeed`), not all. */
  limitConversations?: number;
  /** Pick this many questions from each picked conversation (seeded by `sampleSeed`). */
  limitQuestions?: number;
  /** Fixes which conversations and questions are picked, so systems compare on the same ones. Default 0. */
  sampleSeed?: number;
  /** Model calls at once. Default 4. */
  concurrency?: number;
  /** Keep every prediction in the result. */
  keepPredictions?: boolean;
  onProgress?: (done: number, total: number) => void;
}

export interface QaPrediction {
  seed: number;
  conversation: string;
  question: string;
  category: string;
  prediction: string;
  score: number;
}

export interface QaSeedResult {
  seed: number;
  /** Mean score over the questions answered in this pass. */
  overall: number;
  byCategory: Record<string, number>;
  answered: number;
  /** Replies the model ended by refusing, or cut off at the token limit. */
  refusals: number;
  truncated: number;
  /** Questions whose answer or judging failed (they scored 0). A pass with any isn't complete. */
  errors: number;
}

export interface QaRunResult {
  conversations: number;
  /** Questions asked in each pass. */
  questions: number;
  questionsByCategory: Record<string, number>;
  seeds: QaSeedResult[];
  /** Over complete passes only: the mean of the per-pass scores and its 95% interval. */
  overall: Interval;
  byCategory: Record<string, Interval>;
  /** What the system reported while preparing, summed over conversations (notes written, and so on). */
  systemStats: Record<string, number>;
  /** Stopped at the dollar cap; the passes it cut short aren't in `overall`. */
  stoppedAtCap: boolean;
  /** Calls that failed for another reason, with the first message. A failed answer scores 0. */
  errors: { count: number; first?: string };
  predictions?: QaPrediction[];
}

/** A run-wide, seedable random stream for one question in one pass, independent of the order calls finish. */
const streamFor = (seed: number, id: string) =>
  rng(createHash("sha256").update(`${seed}:${id}`).digest().readUInt32LE(0));

async function pool<T>(items: T[], width: number, work: (item: T) => Promise<void>, stop: () => boolean) {
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(width, items.length)) }, async () => {
    while (next < items.length && !stop()) {
      const item = items[next++] as T;
      await work(item);
    }
  });
  await Promise.all(lanes);
}

/** Runs a QA benchmark: prepares each conversation once, then asks every question once per seed. */
export async function runQa(o: QaRunOptions): Promise<QaRunResult> {
  if (o.benchmark.judged && !o.judge) throw new Error(`${o.benchmark.name} needs a judge model.`);
  if (o.seeds.length === 0) throw new Error("Give at least one seed.");
  const picker = rng(o.sampleSeed ?? 0);
  let conversations: Conversation[] = o.benchmark.conversations;
  if (o.limitConversations !== undefined) conversations = sample(picker, conversations, o.limitConversations);
  const asked = conversations.map((c) => ({
    conversation: c,
    questions: o.limitQuestions !== undefined ? sample(picker, c.questions, o.limitQuestions) : c.questions,
  }));
  const total = asked.reduce((n, a) => n + a.questions.length, 0);
  const questionsByCategory: Record<string, number> = {};
  for (const a of asked)
    for (const q of a.questions) questionsByCategory[q.category] = (questionsByCategory[q.category] ?? 0) + 1;

  let stoppedAtCap = false;
  const errors: QaRunResult["errors"] = { count: 0 };
  const fail = (error: unknown) => {
    if (error instanceof BudgetExceeded) stoppedAtCap = true;
    else {
      errors.count++;
      errors.first ??= error instanceof Error ? error.message : String(error);
    }
  };

  // Prepare every conversation (a memory system writes its notes here) and fetch each question's context.
  const systemStats: Record<string, number> = {};
  const contexts = new Map<Question, Context>();
  const prepared: PreparedConversation[] = [];
  try {
    await pool(
      asked,
      o.concurrency ?? 4,
      async (a) => {
        let p: PreparedConversation;
        try {
          p = await o.system.prepare(a.conversation);
        } catch (error) {
          fail(error);
          return;
        }
        prepared.push(p);
        for (const [k, v] of Object.entries(p.stats ?? {})) systemStats[k] = (systemStats[k] ?? 0) + v;
        for (const q of a.questions) {
          try {
            contexts.set(q, await p.context(q));
          } catch (error) {
            fail(error);
          }
        }
      },
      () => stoppedAtCap,
    );

    const predictions: QaPrediction[] = [];
    const seeds: QaSeedResult[] = [];
    const complete: QaSeedResult[] = [];
    let done = 0;
    for (const seed of o.seeds) {
      if (stoppedAtCap) break;
      const scores: Array<{ category: string; score: number }> = [];
      let refusals = 0;
      let truncated = 0;
      let passErrors = 0;
      // Each pass's calls carry its seed, so the reply cache keeps one reply per pass, not one per run.
      const tag = (m: Model): Model => ({
        ...m,
        complete: (r) => m.complete({ ...r, cacheTag: `seed:${seed}` }),
      });
      const answerer = tag(o.answerer);
      const judge = o.judge ? tag(o.judge) : undefined;
      const work = asked.flatMap((a) => a.questions.map((q) => ({ c: a.conversation, q })));
      await pool(
        work,
        o.concurrency ?? 4,
        async ({ c, q }) => {
          const context = contexts.get(q);
          if (!context) return;
          try {
            const ask = o.benchmark.answer(c, q, context, streamFor(seed, `${c.id}/${q.id}`));
            const reply = await answerer.complete(ask.request);
            if (reply.stopReason === "refusal") refusals++;
            if (reply.stopReason === "max_tokens" || reply.stopReason === "length") truncated++;
            const prediction = ask.prediction(reply.text);
            const { score } = await o.benchmark.score(q, prediction, judge);
            scores.push({ category: q.category, score });
            if (o.keepPredictions)
              predictions.push({
                seed,
                conversation: c.id,
                question: q.id,
                category: q.category,
                prediction,
                score,
              });
          } catch (error) {
            fail(error);
            // A call that failed for any reason but the cap scores 0, as an empty answer would, so one
            // flaky call doesn't void the pass.
            if (!(error instanceof BudgetExceeded)) {
              passErrors++;
              scores.push({ category: q.category, score: 0 });
            }
          } finally {
            o.onProgress?.(++done, total * o.seeds.length);
          }
        },
        () => stoppedAtCap,
      );
      const byCategory: Record<string, number> = {};
      for (const category of Object.keys(questionsByCategory)) {
        const s = scores.filter((x) => x.category === category);
        if (s.length > 0) byCategory[category] = s.reduce((a, x) => a + x.score, 0) / s.length;
      }
      const result: QaSeedResult = {
        seed,
        overall: scores.length ? scores.reduce((a, x) => a + x.score, 0) / scores.length : Number.NaN,
        byCategory,
        answered: scores.length,
        refusals,
        truncated,
        errors: passErrors,
      };
      seeds.push(result);
      if (scores.length === total && passErrors === 0) complete.push(result);
    }

    const byCategory: Record<string, Interval> = {};
    for (const category of Object.keys(questionsByCategory))
      byCategory[category] = interval(complete.flatMap((s) => s.byCategory[category] ?? []));
    return {
      conversations: conversations.length,
      questions: total,
      questionsByCategory,
      seeds,
      overall: interval(complete.map((s) => s.overall)),
      byCategory,
      systemStats,
      stoppedAtCap,
      errors,
      ...(o.keepPredictions ? { predictions } : {}),
    };
  } finally {
    for (const p of prepared) await p.close?.();
  }
}
