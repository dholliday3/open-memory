import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryStorage } from "@dholliday3/open-memory-core";
import { describe, expect, it } from "vitest";
import {
  anthropicModel,
  Budget,
  BudgetExceeded,
  cachedModel,
  costOf,
  DatasetError,
  dryRunModel,
  EXTRACT_SYSTEM,
  fullReplay,
  interval,
  lexicalRag,
  locomo,
  longMemEval,
  longMemEvalJudgePrompt,
  type Model,
  multiAnswerF1,
  noMemory,
  normalizeAnswer,
  openMemorySystem,
  parseNotes,
  parseSessionDate,
  pricesFor,
  runQa,
  scriptedModel,
  stem,
  tokenF1,
} from "../src/index.js";
import { LOCOMO_FIXTURE } from "./fixtures.js";

const LME_FIXTURE = JSON.stringify([
  {
    question_id: "q1",
    question_type: "single-session-user",
    question: "What is my dog's name?",
    answer: "Biscuit",
    question_date: "2023/06/01 (Thu) 10:00",
    haystack_session_ids: ["s1"],
    haystack_dates: ["2023/05/20 (Sat) 02:21"],
    haystack_sessions: [
      [
        { role: "user", content: "My dog Biscuit chewed my shoes." },
        { role: "assistant", content: "Oh no!" },
      ],
    ],
  },
  {
    question_id: "q2_abs",
    question_type: "single-session-user",
    question: "What is my cat's name?",
    answer: "You never mentioned a cat.",
    question_date: "2023/06/01 (Thu) 10:00",
    haystack_session_ids: ["s1"],
    haystack_dates: ["2023/05/20 (Sat) 02:21"],
    haystack_sessions: [[{ role: "user", content: "My dog Biscuit chewed my shoes." }]],
  },
]);

describe("scoring", () => {
  it("stems like the original Porter algorithm", () => {
    const cases: Record<string, string> = {
      caresses: "caress",
      ponies: "poni",
      agreed: "agre",
      motoring: "motor",
      hopping: "hop",
      filing: "file",
      happy: "happi",
      relational: "relat",
      generalizations: "gener",
      adjustment: "adjust",
      running: "run",
      sky: "sky",
    };
    for (const [word, want] of Object.entries(cases)) expect(stem(word), word).toBe(want);
  });

  it("normalizes and scores like LoCoMo's evaluation", () => {
    expect(normalizeAnswer("The Sunrise, and a Sunset!")).toBe("sunrise sunset");
    expect(tokenF1("a sunrise", "sunrise")).toBe(1);
    expect(tokenF1("painted sunrises", "a sunrise")).toBeCloseTo(2 / 3);
    expect(tokenF1("nothing", "sunrise")).toBe(0);
    // Each truth part takes its best predicted part.
    expect(multiAnswerF1("swimming, camping", "camping, pottery, swimming")).toBeCloseTo(2 / 3);
  });

  it("gives a mean and 95% interval over seeds", () => {
    expect(interval([0.5]).half).toBe(0);
    const i = interval([0.4, 0.5, 0.6]);
    expect(i.mean).toBeCloseTo(0.5);
    expect(i.half).toBeCloseTo((4.303 * 0.1) / Math.sqrt(3));
    expect(Number.isNaN(interval([]).mean)).toBe(true);
  });
});

describe("LoCoMo adapter", () => {
  const bench = locomo(LOCOMO_FIXTURE);
  const [a] = bench.conversations;

  it("reads sessions, captions and categories", () => {
    expect(bench.conversations).toHaveLength(2);
    expect(a?.sessions.map((s) => s.id)).toEqual(["session_1", "session_2"]);
    expect(a?.sessions[0]?.turns[1]?.caption).toBe("a painting of a sunrise");
    expect(a?.sessions[0]?.turns[1]?.text).not.toContain("[shared");
    expect(a?.questions.map((q) => q.category)).toEqual([
      "temporal",
      "multi-hop",
      "single-hop",
      "open-domain",
      "adversarial",
    ]);
    const adversarial = a?.questions[4];
    expect(adversarial).toMatchObject({
      answer: "Not mentioned in the conversation",
      abstain: true,
      distractor: "a sunrise",
    });
  });

  it("lays out the history like the official script: newest session first, captions after the turn", () => {
    const text = bench.formatHistory(a?.sessions ?? []);
    const [s1, s2] = a?.sessions ?? [];
    expect(text.startsWith(`DATE: ${s2?.date}\nCONVERSATION:\n`)).toBe(true);
    expect(text.indexOf(`DATE: ${s2?.date}`)).toBeLessThan(text.indexOf(`DATE: ${s1?.date}`));
    expect(text).toContain('"\n and shared a painting of a sunrise.\n');
    expect(text.endsWith("\n\n\n\n")).toBe(true);
  });

  it("asks with the official prompts and maps option letters back", async () => {
    const [temporal, , single, , adversarial] = a?.questions ?? [];
    const history = { kind: "history" as const, text: bench.formatHistory(a?.sessions ?? []) };
    const t = bench.answer(a!, temporal!, history, () => 0);
    expect(t.request.prompt).toContain("conversation between two people: Caroline and Melanie");
    expect(t.request.prompt).toContain("Use DATE of CONVERSATION to answer with an approximate date.");
    expect(bench.answer(a!, single!, history, () => 0).request.prompt).not.toContain("Use DATE");

    // random() < 0.5 puts "Not mentioned" first.
    const adv = bench.answer(a!, adversarial!, history, () => 0.1);
    expect(adv.request.prompt).toContain("(a) Not mentioned in the conversation (b) a sunrise");
    expect(adv.prediction("a")).toBe("Not mentioned in the conversation");
    expect(adv.prediction("(b)")).toBe("a sunrise");
    expect((await bench.score(adversarial!, adv.prediction("a"))).score).toBe(1);
    expect((await bench.score(adversarial!, adv.prediction("b"))).score).toBe(0);
    const flipped = bench.answer(a!, adversarial!, history, () => 0.9);
    expect(flipped.prediction("b")).toBe("Not mentioned in the conversation");

    const notes = bench.answer(a!, single!, { kind: "notes", text: "Melanie painted a sunrise." }, () => 0);
    expect(notes.request.prompt).toContain("Notes taken from the conversation:\nMelanie painted a sunrise.");
  });

  it("scores open-domain against the first part of the answer", async () => {
    const open = a?.questions[3];
    expect((await bench.score(open!, "Likely yes")).score).toBe(1);
  });
});

describe("LongMemEval adapter", () => {
  const bench = longMemEval(LME_FIXTURE);

  it("makes one conversation per question and marks abstention", () => {
    expect(bench.conversations.map((c) => c.questions[0]?.category)).toEqual([
      "single-session-user",
      "abstention",
    ]);
    expect(bench.formatHistory(bench.conversations[0]!.sessions)).toContain(
      "### Session 1:\nSession Date: 2023/05/20",
    );
  });

  it("sorts each haystack by session date, as run_generation.py does", () => {
    const [c] = longMemEval(
      JSON.stringify([
        {
          question_id: "q",
          question_type: "multi-session",
          question: "?",
          answer: "x",
          question_date: "2023/06/01 (Thu) 10:00",
          haystack_session_ids: ["late", "early"],
          haystack_dates: ["2023/05/21 (Sun) 09:00", "2023/05/20 (Sat) 02:21"],
          haystack_sessions: [[{ role: "user", content: "b" }], [{ role: "user", content: "a" }]],
        },
      ]),
    ).conversations;
    expect(c?.sessions.map((s) => s.id)).toEqual(["early", "late"]);
  });

  it("picks the official judge prompt for each question type", () => {
    expect(longMemEvalJudgePrompt("temporal-reasoning", "q", "a", "r", false)).toContain("off-by-one");
    expect(longMemEvalJudgePrompt("knowledge-update", "q", "a", "r", false)).toContain("updated answer");
    expect(longMemEvalJudgePrompt("single-session-preference", "q", "a", "r", false)).toContain("Rubric: a");
    expect(longMemEvalJudgePrompt("multi-session", "q", "a", "r", true)).toContain("unanswerable");
    expect(() => longMemEvalJudgePrompt("made-up", "q", "a", "r", false)).toThrow(/no judge prompt/);
  });

  it("scores by the judge's yes or no and needs a judge", async () => {
    const [q1, q2] = bench.conversations.map((c) => c.questions[0]!);
    const prompts: string[] = [];
    const judge = scriptedModel("judge", (r) => {
      prompts.push(r.prompt);
      return r.prompt.includes("Biscuit") ? "Yes." : "no";
    });
    expect((await bench.score(q1!, "Biscuit", judge)).score).toBe(1);
    expect((await bench.score(q2!, "A cat named Tom", judge)).score).toBe(0);
    expect(prompts[1]).toContain("unanswerable");
    await expect(bench.score(q1!, "Biscuit")).rejects.toThrow(/judge/);
  });
});

describe("cost control", () => {
  it("prices models and the Haiku long-prompt tier", () => {
    expect(pricesFor("anthropic/claude-haiku-5.5")).toEqual(pricesFor("claude-haiku-5-5"));
    expect(pricesFor("claude-opus-5-5")?.inputPerMTok).toBe(4);
    expect(pricesFor("gpt-x")).toBeUndefined();
    const haiku = pricesFor("claude-haiku-5-5")!;
    expect(costOf(haiku, 100_000, 1000)).toBeCloseTo(0.01 + 0.0005);
    expect(costOf(haiku, 100_001, 1000)).toBeCloseTo((100_001 * 0.5 + 1000 * 2.5) / 1e6);
  });

  it("refuses a call whose worst case would pass the cap, counting calls still running", async () => {
    const budget = new Budget(0.001);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slow: Model = {
      id: "slow",
      prices: { inputPerMTok: 1, outputPerMTok: 1 },
      complete: async (r) => {
        await gate;
        return { text: "", inputTokens: 1, outputTokens: r.maxTokens };
      },
    };
    const m = budget.wrap(slow);
    // Each call's worst case is 200 input tokens (2 characters a token) + 500 output = $0.0007, so the
    // second can't fit beside the first.
    const first = m.complete({ prompt: "x".repeat(400), maxTokens: 500 });
    await expect(m.complete({ prompt: "x".repeat(400), maxTokens: 500 })).rejects.toBeInstanceOf(
      BudgetExceeded,
    );
    expect(budget.stopped).toBe(true);
    release();
    await first;
    expect(budget.calls).toBe(1);
    expect(budget.spentUsd).toBeCloseTo(501 / 1e6);
  });

  it("prices the worst case at the dearer tier when a dense prompt could pass its threshold", async () => {
    const tiered = {
      inputPerMTok: 1,
      outputPerMTok: 1,
      above: { inputTokens: 100, inputPerMTok: 100, outputPerMTok: 100 },
    };
    // 300 characters: 75 tokens at 4 a token, but up to 150 at 2, which is over the threshold.
    const model = dryRunModel("m", tiered);
    await expect(
      new Budget(0.0005).wrap(model).complete({ prompt: "x".repeat(300), maxTokens: 1 }),
    ).rejects.toBeInstanceOf(BudgetExceeded);
    // The call itself is charged for what it used: 75 tokens at the lower rate.
    const budget = new Budget(1);
    await budget.wrap(model).complete({ prompt: "x".repeat(300), maxTokens: 1 });
    expect(budget.spentUsd).toBeCloseTo(76 / 1e6);
  });

  it("counts thinking allowance in the worst case", async () => {
    const budget = new Budget(0.0006);
    const model = dryRunModel("m", { inputPerMTok: 1, outputPerMTok: 1 }, { extraOutputTokens: 500 });
    await expect(budget.wrap(model).complete({ prompt: "", maxTokens: 200 })).rejects.toBeInstanceOf(
      BudgetExceeded,
    );
    const ok = await new Budget(1).wrap(model).complete({ prompt: "", maxTokens: 200 });
    expect(ok.outputTokens).toBe(700);
  });

  it("needs prices to cap a model", () => {
    expect(() =>
      new Budget(1).wrap({ id: "x", complete: async () => ({ text: "", inputTokens: 0, outputTokens: 0 }) }),
    ).toThrow(/No prices/);
    expect(() => new Budget(-1)).toThrow();
  });

  it("caches replies on disk so a rerun pays nothing for them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "om-cache-"));
    try {
      let calls = 0;
      const inner = scriptedModel("m", (r) => {
        calls++;
        return `echo ${r.prompt}`;
      });
      const file = join(dir, "replies.jsonl");
      const a = await cachedModel(inner, file);
      expect((await a.complete({ prompt: "hi", maxTokens: 5 })).text).toBe("echo hi");
      await a.complete({ prompt: "hi", maxTokens: 5 });
      expect(calls).toBe(1);
      expect(a.hits()).toBe(1);
      // A half-written last line from a stopped run is skipped.
      await writeFile(file, `${await readFile(file, "utf8")}{"key":"broken`);
      const b = await cachedModel(inner, file);
      expect((await b.complete({ prompt: "hi", maxTokens: 5 })).text).toBe("echo hi");
      expect(calls).toBe(1);
      await b.complete({ prompt: "hi", maxTokens: 6 });
      expect(calls).toBe(2);
      // A different cache tag (one per seed in a run) is a different call.
      await b.complete({ prompt: "hi", maxTokens: 6, cacheTag: "seed:2" });
      expect(calls).toBe(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Anthropic models", () => {
  const fakeClient = (sent: unknown[], reply: Record<string, unknown> = {}) =>
    ({
      messages: {
        create: async (body: unknown) => {
          sent.push(body);
          return {
            content: [
              { type: "thinking", thinking: "" },
              { type: "text", text: "Biscuit" },
              { type: "text", text: "!" },
            ],
            usage: {
              input_tokens: 10,
              output_tokens: 3,
              cache_creation_input_tokens: 2,
              cache_read_input_tokens: 1,
            },
            stop_reason: "end_turn",
            ...reply,
          };
        },
      },
    }) as unknown as NonNullable<Parameters<typeof anthropicModel>[0]["client"]>;

  it("turns thinking off on Haiku 5.5 and sends no sampling parameters", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const m = anthropicModel({ id: "claude-haiku-5-5", client: fakeClient(sent) });
    const out = await m.complete({ system: "s", prompt: "p", maxTokens: 32, cacheTag: "seed:1" });
    expect(out).toEqual({ text: "Biscuit!", inputTokens: 13, outputTokens: 3, stopReason: "end_turn" });
    expect(sent[0]).toEqual({
      model: "claude-haiku-5-5",
      max_tokens: 32,
      system: "s",
      messages: [{ role: "user", content: "p" }],
      thinking: { type: "disabled" },
    });
    expect(m.extraOutputTokens).toBeUndefined();
    expect(m.prices).toEqual(pricesFor("claude-haiku-5-5"));
  });

  it("uses between_tools on Sonnet 5.5 and low effort with thinking room elsewhere", async () => {
    const sent: Array<Record<string, unknown>> = [];
    await anthropicModel({ id: "claude-sonnet-5-5", client: fakeClient(sent) }).complete({
      prompt: "p",
      maxTokens: 32,
    });
    expect(sent[0]).toMatchObject({ thinking: { type: "between_tools" }, max_tokens: 32 });
    const opus = anthropicModel({ id: "claude-opus-5-5", client: fakeClient(sent), thinkingTokens: 1000 });
    await opus.complete({ prompt: "p", maxTokens: 32 });
    expect(sent[1]).toMatchObject({ output_config: { effort: "low" }, max_tokens: 1032 });
    expect(sent[1]).not.toHaveProperty("thinking");
    expect(opus.extraOutputTokens).toBe(1000);
  });

  it("passes a refusal through as the stop reason", async () => {
    const m = anthropicModel({
      id: "claude-haiku-5-5",
      client: fakeClient([], { stop_reason: "refusal", content: [] }),
    });
    expect(await m.complete({ prompt: "p", maxTokens: 5 })).toMatchObject({
      text: "",
      stopReason: "refusal",
    });
  });
});

describe("datasets", async () => {
  const { loadDataset } = await import("../src/datasets.js");
  const bytes = new TextEncoder().encode("[]");
  const good = createHash("sha256").update(bytes).digest("hex");
  const spec = { name: "t", file: "t.json", url: "https://example.test/t.json", version: "v", license: "l" };
  const fetchOk = (async () => new Response(bytes)) as typeof fetch;

  it("downloads once, checks the pin, and caches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "om-data-"));
    try {
      let fetched = 0;
      const counting = (async (...args: Parameters<typeof fetch>) => {
        fetched++;
        return fetchOk(...args);
      }) as typeof fetch;
      const d = await loadDataset({ ...spec, sha256: good }, { cacheDir: dir, fetch: counting });
      expect(d).toMatchObject({ pinned: true, sha256: good, text: "[]" });
      await loadDataset({ ...spec, sha256: good }, { cacheDir: dir, fetch: counting });
      expect(fetched).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a checksum mismatch and an unpinned dataset unless allowed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "om-data-"));
    try {
      await expect(
        loadDataset({ ...spec, sha256: "0".repeat(64) }, { cacheDir: dir, fetch: fetchOk }),
      ).rejects.toThrow(/not the pinned/);
      await expect(loadDataset(spec, { cacheDir: dir, fetch: fetchOk })).rejects.toBeInstanceOf(DatasetError);
      const d = await loadDataset(spec, { cacheDir: dir, fetch: fetchOk, allowUnpinned: true });
      expect(d).toMatchObject({ pinned: false, sha256: good });
      const failing = (async () => new Response("no", { status: 403 })) as typeof fetch;
      await expect(
        loadDataset({ ...spec, file: "u.json" }, { cacheDir: dir, fetch: failing }),
      ).rejects.toThrow(/--data/);
      await expect(loadDataset(spec, { cacheDir: dir, file: join(dir, "missing.json") })).rejects.toThrow(
        /No file/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("systems", () => {
  const bench = locomo(LOCOMO_FIXTURE);
  const conv = bench.conversations[0]!;

  it("reads both benchmarks' session dates", () => {
    expect(parseSessionDate("1:56 pm on 8 May, 2023")?.toISOString()).toBe("2023-05-08T13:56:00.000Z");
    expect(parseSessionDate("12:05 am on 1 Jan, 2024")?.toISOString()).toBe("2024-01-01T00:05:00.000Z");
    expect(parseSessionDate("2023/05/20 (Sat) 02:21")?.toISOString()).toBe("2023-05-20T02:21:00.000Z");
    expect(parseSessionDate("not a date")).toBeUndefined();
  });

  it("reads notes as JSON Lines or an array, skipping junk", () => {
    expect(
      parseNotes('{"title":"A","body":"x"}\nnot json\n{"title":"","body":"y"}\n{"title":"B","body":"z"},'),
    ).toEqual([
      { title: "A", body: "x" },
      { title: "B", body: "z" },
    ]);
    expect(parseNotes('```json\n[{"title":"A","body":"x"}]\n```')).toEqual([{ title: "A", body: "x" }]);
  });

  it("gives nothing, the whole history, or the best turns", async () => {
    const q = conv.questions[2]!; // What did Melanie paint?
    expect((await (await noMemory.prepare(conv)).context(q)).text).toBe("");
    const full = await (await fullReplay(bench).prepare(conv)).context(q);
    expect(full.text).toContain("adoption agencies");
    const lexical = await (await lexicalRag(bench, 1).prepare(conv)).context(q);
    expect(lexical.text).toContain("painted a sunrise");
    expect(lexical.text).not.toContain("adoption");
  });

  it("open-memory writes notes per session and recalls them for the question", async () => {
    const writerPrompts: string[] = [];
    const writer = scriptedModel("w", (r) => {
      expect(r.system).toBe(EXTRACT_SYSTEM);
      writerPrompts.push(r.prompt);
      return r.prompt.includes("sunrise")
        ? '{"title":"Melanie painting","body":"Melanie painted a sunrise in early May 2023."}\n{"title":"Caroline support group","body":"Caroline went to an LGBTQ support group on 7 May 2023."}'
        : '{"title":"Melanie kids","body":"Melanie\'s kids like camping, pottery and swimming (May 2023)."}';
    });
    let closed = 0;
    const system = openMemorySystem(bench, {
      storage: async () => ({ storage: memoryStorage(), close: async () => void closed++ }),
      writer,
    });
    const prepared = await system.prepare(conv);
    expect(writerPrompts).toHaveLength(2);
    expect(writerPrompts[0]).toContain("Session date: 1:56 pm on 8 May, 2023");
    expect(prepared.stats).toMatchObject({ notesWritten: 3, writesRefused: 0 });
    const ctx = await prepared.context(conv.questions[2]!);
    expect(ctx.kind).toBe("notes");
    expect(ctx.text).toContain("Melanie painted a sunrise");
    await prepared.close?.();
    expect(closed).toBe(1);
  });

  it("open-memory closes its storage when the writer fails", async () => {
    let closed = 0;
    const system = openMemorySystem(bench, {
      storage: async () => ({ storage: memoryStorage(), close: async () => void closed++ }),
      writer: scriptedModel("w", () => {
        throw new Error("overloaded");
      }),
    });
    await expect(system.prepare(conv)).rejects.toThrow(/overloaded/);
    expect(closed).toBe(1);
  });

  it("open-memory reports a setup where every write is refused", async () => {
    const writer = scriptedModel("w", () => '{"title":"T","body":"a fact"}');
    const broken = openMemorySystem(bench, {
      storage: async () => {
        const storage = memoryStorage();
        // A storage that refuses every write.
        const failing = Object.assign(Object.create(storage) as typeof storage, {
          create: async () => {
            throw new Error("disk full");
          },
        });
        return { storage: failing };
      },
      writer,
    });
    await expect(broken.prepare(conv)).rejects.toThrow(/refused every note write/);
  });
});

describe("runQa", () => {
  const bench = locomo(LOCOMO_FIXTURE);
  /** Answers from the prompt: the right answer when the context holds it. */
  const answerer = scriptedModel("a", (r) => {
    if (r.prompt.includes("Select the correct answer")) return "(a)";
    if (r.prompt.includes("What did Melanie paint"))
      return r.prompt.includes("sunrise") ? "a sunrise" : "no idea";
    if (r.prompt.includes("What did Gina open")) return "an online clothing store";
    return "no idea";
  });

  it("asks every question once per seed and reports per category with intervals", async () => {
    const r = await runQa({
      benchmark: bench,
      system: fullReplay(bench),
      answerer,
      seeds: [1, 2, 3],
      keepPredictions: true,
    });
    expect(r.questions).toBe(6);
    expect(r.questionsByCategory).toEqual({
      temporal: 1,
      "multi-hop": 1,
      "single-hop": 2,
      "open-domain": 1,
      adversarial: 1,
    });
    expect(r.seeds).toHaveLength(3);
    expect(r.predictions).toHaveLength(18);
    expect(r.byCategory["single-hop"]?.mean).toBe(1);
    expect(r.byCategory.temporal?.mean).toBe(0);
    // Adversarial: "(a)" is right only when "Not mentioned" came first, which each seed decides.
    expect(r.overall.n).toBe(3);
    expect(r.stoppedAtCap).toBe(false);
    expect(r.errors.count).toBe(0);

    const none = await runQa({ benchmark: bench, system: noMemory, answerer, seeds: [1] });
    expect(none.byCategory["single-hop"]?.mean).toBe(0.5); // Gina's answer is hard-coded, Melanie's needs context.
  });

  it("samples the same questions for every system", async () => {
    const pick = (system = noMemory) =>
      runQa({
        benchmark: bench,
        system,
        answerer,
        seeds: [1],
        limitConversations: 2,
        limitQuestions: 2,
        sampleSeed: 7,
        keepPredictions: true,
      });
    const a = await pick();
    const b = await pick(fullReplay(bench));
    expect(a.questions).toBe(3);
    expect(a.predictions?.map((p) => p.question).sort()).toEqual(
      b.predictions?.map((p) => p.question).sort(),
    );
  });

  it("scores a failed call 0 and counts it", async () => {
    let n = 0;
    const flaky = scriptedModel("f", () => {
      if (++n === 2) throw new Error("overloaded");
      return "a sunrise";
    });
    const r = await runQa({
      benchmark: bench,
      system: fullReplay(bench),
      answerer: flaky,
      seeds: [1],
      concurrency: 1,
    });
    expect(r.errors).toEqual({ count: 1, first: "overloaded" });
    expect(r.seeds[0]).toMatchObject({ answered: 6, errors: 1 });
    // A pass with a failed call isn't complete, so it isn't in the overall score.
    expect(r.overall.n).toBe(0);

    n = 0;
    const two = await runQa({
      benchmark: bench,
      system: fullReplay(bench),
      answerer: flaky,
      seeds: [1, 2],
      concurrency: 1,
    });
    expect(two.seeds.map((s) => s.errors)).toEqual([1, 0]);
    expect(two.overall.n).toBe(1);
  });

  it("gives each seed its own replies through the reply cache", async () => {
    const dir = await mkdtemp(join(tmpdir(), "om-seed-cache-"));
    try {
      let calls = 0;
      const counted = scriptedModel("c", () => {
        calls++;
        return "a sunrise";
      });
      const cached = await cachedModel(counted, join(dir, "replies.jsonl"));
      const run = () => runQa({ benchmark: bench, system: noMemory, answerer: cached, seeds: [1, 2] });
      await run();
      // Six questions, two passes: every call is made, even where the prompts match.
      expect(calls).toBe(12);
      await run();
      expect(calls).toBe(12);
      expect(cached.hits()).toBe(12);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("stops at the cap and leaves cut-short passes out of the overall score", async () => {
    const budget = new Budget(0.0006);
    const priced = budget.wrap(scriptedModel("p", () => "a sunrise", { inputPerMTok: 1, outputPerMTok: 1 }));
    const r = await runQa({
      benchmark: bench,
      system: fullReplay(bench),
      answerer: priced,
      seeds: [1, 2],
      concurrency: 1,
    });
    expect(r.stoppedAtCap).toBe(true);
    expect(r.errors.count).toBe(0);
    expect(Number.isNaN(r.overall.mean)).toBe(true);
    expect(budget.spentUsd).toBeLessThanOrEqual(0.0006);
  });

  it("counts refusals and truncated replies", async () => {
    const odd: Model = {
      id: "o",
      prices: { inputPerMTok: 0, outputPerMTok: 0 },
      complete: async (r) => ({
        text: "",
        inputTokens: 1,
        outputTokens: 1,
        stopReason: r.prompt.includes("Gina") ? "refusal" : "max_tokens",
      }),
    };
    const r = await runQa({ benchmark: bench, system: noMemory, answerer: odd, seeds: [1] });
    expect(r.seeds[0]).toMatchObject({ refusals: 1, truncated: 5 });
  });

  it("needs a judge for a judged benchmark", async () => {
    await expect(
      runQa({ benchmark: longMemEval(LME_FIXTURE), system: noMemory, answerer, seeds: [1] }),
    ).rejects.toThrow(/judge/);
  });
});
