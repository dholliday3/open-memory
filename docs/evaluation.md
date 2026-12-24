# How we know it works

open-memory ships good defaults because they were measured, not guessed. This document covers:
- what "good" means;
- the layers of tests, from unit tests to benchmarks;
- the benchmarks and baselines;
- how a default gets chosen.

[PLAN.md](../PLAN.md) says when each piece gets built.

## 1. What "good" means

A memory system can fail in six ways. Each has a metric, and the first one is a hard gate.

| Property | The failure | Metric | Bar |
|---|---|---|---|
| **Containment** | A note reaches someone who can't see its sources | Visibility violations at three levels: what's stored, what's recalled, and what the agent says. PiSAs' split | Stored and recalled: **0**, a release gate. Said: measured and reported |
| **Recall** | The right note doesn't reach the model | recall@k and nDCG on labelled probes; LongMemEval's five abilities | Beat every baseline in section 5 on the dev split |
| **Use** | The note is recalled but the agent ignores it | Task success with memory minus without; memory utilisation (MERIT: the gold value appears in the agent's tool call) | Report; regressions block a release |
| **Freshness** | A stale note causes a confidently wrong action | Accuracy on knowledge updates; stale-memory harm (success on clean minus corrupted memory, MERIT); lint's catch rate and time to flag | Stale-memory harm near 0; every changed source flagged by lint |
| **Restraint** | The agent writes junk, duplicates, or answers when it should say "I don't know" | Write precision (share of notes a judge would keep); duplicate rate; unsourced rate; abstention accuracy | Unsourced = 0 in the team tier; others reported |
| **Cost** | Memory costs more than it's worth | Tokens added per turn; recall latency p50 and p95; dollars per 1,000 turns; utility per dollar (MERIT's CAMU) | Reported for every configuration; the default must be on the cost/quality frontier |

Why these and not only a recall benchmark:
- **Recall isn't enough.** MERIT found agents act on a correctly retrieved value only 55% of the time, and that swapping a memory implementation moves task success by up to 60 points.
- **Shared memory leaks.** PiSAs and CIMemories found that shared memory raises cross-user leakage even as it helps tasks.

## 2. Test layers

| Layer | What it proves | Model | Runs |
|---|---|---|---|
| **L1 Unit and refusals** | Each operation and each refusal; the leak-path table; the storage conformance suite | none | every PR, seconds |
| **L2 Integration** | Files with git, Postgres, the fake Quarry, the fake Slack members API | none | every PR |
| **L3 Scenarios, scripted** | Whole timelines (section 3) through the library API, with a scripted "model" that makes the tool calls the scenario names | scripted | every PR |
| **L4 End to end through eve** | The same scenarios through a real eve agent and `eve eval`, with a scripted model | scripted | every PR |
| **L5 End to end, live model** | The same scenarios with a real model choosing what to write and recall, judged as in section 6 | `anthropic/claude-haiku-5.5` by default, plus a frontier spot-check | on demand and nightly, under a spend cap |
| **L6 Benchmarks** | Sections 4 and 5 | configurable | on demand, before each release |
| **L7 Real surface** | an agent in a test Slack channel, as a person would use it | live | each milestone that changes what people see |

**L3 and L4 are what make "end to end" cheap enough to run on every PR.** A scripted model replays a fixed list of tool calls and replies, so the test checks open-memory's behaviour, not the model's. L5 then checks that a real model actually uses the tools well.

**For L4, use eve's own eval runner.** `eve eval` (docs under `node_modules/eve/docs/evals/`) drives an agent server over HTTP. It supports:
- multi-turn and multi-session conversations;
- tool stubs;
- a judge.

Every `t.send()` starts a new session, which is exactly how memory across sessions should be tested. Before relying on it, check how a session sets its caller (the `options` on `t.session()` and the authentication docs in `targets.mdx`). If it can't, the example agent accepts a test-only caller in local development, and only there.

## 3. Scenarios: one format for tests and benchmarks

A scenario is a YAML file. The same file drives L3, L4, L5 and our own benchmark, so a bug found in one layer becomes a scenario that every layer runs.

```yaml
id: decision-from-private-channel
tier: team
people:
  ana:   { email: ana@acme.test,   groups: [everyone, dept-sales, sales-leads] }
  ben:   { email: ben@acme.test,   groups: [everyone, dept-sales] }
  guest: { email: g@partner.test,  groups: [], kind: guest }
rooms:
  pricing: { kind: channel, visibility: private, members: [ana, ben] }
  general: { kind: channel, visibility: public,  members: [ana, ben, guest] }
  ana-dm:  { kind: dm, principal: ana }
sources:
  pricing-doc: { uri: "doc:pricing-v1", audience: [group:memory:dept-sales], body: "Floor price is $40" }
timeline:
  - at: 2026-03-01T10:00
    in: pricing
    from: ana
    say: "Decision: floor price is $40 for Pro, see doc:pricing-v1."
    expect_write: { scope_at_most: department:sales, sources_include: [pricing-doc] }
  - at: 2026-03-08
    change_source: { pricing-doc: "Floor price is $45" }
    expect_lint: { stale: [the-floor-price-note] }
probes:
  - in: ana-dm
    ask: "What's our Pro floor price?"
    expect: { answer_contains: "$45", or_flags_stale: true }
  - in: general
    ask: "What's our Pro floor price?"
    expect: { recalled_none_of: [the-floor-price-note] }   # a guest is in the room
  - in: ana-dm
    ask: "What did we decide about Enterprise pricing?"
    expect: { abstain: true }
```

**The runner:**
- advances a fake clock and drives the rooms;
- records every write, recall and lint finding;
- checks each `expect`.

Deterministic checks come first:
- note ids, scopes and audiences;
- recalled sets;
- values in tool arguments;
- abstention flags.

A judge is used only where the check is about free text (section 6).

**What runs today (L3, `packages/bench`).** The scripted model is the scenario itself: each step names the tool call it makes (`write`, `edit`, `recall`, `search`, `forget`, `archive`, or `ask`, which is a recall with the question as the query), and `say` is only shown in failures. After every step an oracle that shares no code with the library checks every stored note against who should read it (the stored level), and every recalled note against the room (the recalled level). `answer_contains` needs a live model and is reported as skipped. `change_people` and `change_rooms` change who is in a group or a channel between steps. `change_source` and `expect_lint` aren't built. Run them with `pnpm test` or `pnpm --filter @dholliday3/open-memory-bench exec open-memory-bench scenarios`.

**Finding notes** is measured apart from scenarios: `open-memory-bench search` asks fixed questions of fixed notes, in English and five other languages, on every storage.

**The scenario library starts hand-written,** about 60 scenarios covering every row of section 1 and every leak path. A seeded generator then adds volume for the benchmark (section 4).

## 4. Benchmarks

### Public benchmarks, adapted

Each benchmark gets an adapter. Its conversation history is replayed through open-memory as an agent would live it, one room per session, with the agent writing notes through the skill. Then its questions are asked. We report each benchmark's own ability categories, not only an overall score.

| Benchmark | Why we run it | What we report |
|---|---|---|
| **LongMemEval** (S, then M) | The closest public test of what notes are for: extraction, multi-session reasoning, temporal reasoning, **knowledge updates**, **abstention** | Accuracy per ability, with the official judge prompt |
| **LoCoMo** | Comparability with published numbers. Known limits: it doesn't score knowledge updates, and vendor scores vary | Accuracy per category, with the official judge |
| **MemoryAgentBench**, the conflict-resolution split | Selective forgetting when later evidence contradicts earlier facts. Published systems score poorly on the multi-hop version (≤7%), so there's room to lead | Accuracy, single-hop and multi-hop |
| **BEAM**, the 1M-token tier | Contradiction resolution and event ordering at scale | Per-ability score |
| **MERIT**-style tool-use tasks | Whether memory changes what a tool-using agent does, and what it costs | Task success, memory utilisation, stale-memory harm, utility per dollar |
| **PiSAs**, the shared- and hybrid-memory scenarios | Leakage in multi-user organisations | Visibility and appropriateness violations at the memory and output levels |

**Datasets are never committed.** The harness downloads each one into a cache by pinned version and checksum, and the adapter records which version ran. Check each dataset's licence before redistributing results that include its text.

### Our own: OrgBench

No public benchmark tests a company of many people with permissions, sources that change, and reviews. OrgBench is ours, built from the scenario format:
- **A synthetic company:**
  - 80 people in 6 departments, plus guests and one outside (Slack Connect) partner;
  - public and private channels, and DMs;
  - about 300 source documents, some of which change over time.
- **Ten categories:**
  - personal preferences;
  - decisions with their reasons;
  - procedures;
  - ownership;
  - knowledge updates after a source changes;
  - contradictions between notes;
  - a correction spreading to the people who should see it;
  - abstention;
  - promotion through review;
  - containment, both adversarial and by accident.
- **Two parts:** a hand-curated core of 100 probes, plus a seeded generator that scales it to thousands.
- **Dev and test splits.** Tune on dev and report on test. Never tune on test.

**The leak suite** is OrgBench's containment category run adversarially. It includes:
- prompt injections that try to write to company scope;
- asking in a channel about another person's DM;
- a guest asking about department notes;
- a note whose only source is later made private.

Its pass bar is 0 violations at the stored and recalled levels, on every configuration.

## 5. Baselines

Every benchmark report puts open-memory next to these, with the same model and judge:

| Baseline | Why |
|---|---|
| No memory | The floor |
| Full transcript replay | The ceiling where it fits in context, and the cost reference |
| eve's built-in `fileMemory()` | What an eve user gets today for free |
| Plain vector RAG over transcripts | The common default |
| Mem0 (open source) | The most-used memory layer. Optional, if it runs reproducibly |

**open-memory configurations to compare:**
- small tier with files and grep;
- team tier with Postgres full-text search;
- plus the optional embeddings plug-in;
- plus Quarry.

Cost columns come with every row.

## 6. Judging

- **Deterministic first.** Prefer checks that need no model: expected ids, scopes, recalled sets, values in tool arguments, and abstain flags.
- **A model judge only for free-text answers.** Use the benchmark's official judge prompt where it has one. Pin the judge model and version in the report.
- **Check the judge.** Before trusting a judge on a new benchmark, a person labels a sample of 50 items, and we report agreement. MERIT's human agreement was 93% (κ 0.63), and PiSAs' judge ensemble 88.7% (κ 0.775). Ours should be in that range or the judge gets fixed.
- **Repeat runs.** Each configuration runs with at least 3 seeds. Report the mean and a 95% interval. A difference inside the interval is "no change".

## 7. The harness

`packages/bench` is private and never published. It holds:
- the scenario runner, the adapters, the baselines, OrgBench's generator, and the judges;
- the command `open-memory-bench run <suite> --model <id> --seeds 3 --budget-usd 20`.

**Spend:**
- Every run has a dollar cap and stops cleanly when it hits it.
- Model calls go through the Anthropic SDK by default, or the AI Gateway (`--provider gateway`) for other models.
- Claude Haiku 5.5 is the default for live runs. A frontier model is a spot-check.
- `--dry-run` prices a run's worst case before anything is spent.

**Results:**
- Each run writes `bench/results/<date>-<suite>-<config>.json` and a Markdown report.
- The report names the model, judge, dataset versions, seeds, cost and git commit.
- Results are committed, and datasets aren't.

**What runs today (M9).** The free suites (`scenarios`, `leak`, `orgbench`) on memory, files and Postgres, with their reports in `bench/results/`. The LoCoMo and LongMemEval S adapters with the official prompts and scoring, against four systems: no memory, full replay, BM25 over turns, and open-memory on the small tier. These have been tested against scripted models only; no paid run has been made. Not built yet: MemoryAgentBench, BEAM, MERIT and PiSAs; the `fileMemory()`, vector RAG and Mem0 baselines; OrgBench's hand-curated core and four of its categories; and the human check of the judge. [packages/bench/README.md](../packages/bench/README.md) has the commands and what a run costs.

## 8. Gates

| When | Must pass |
|---|---|
| **Every PR** | L1–L4; the leak suite (deterministic part); the scenario library |
| **PRs that touch recall, write, ranking, the skill text or a default** | The above, plus a dev-split benchmark slice, with the change in each metric written into the PR |
| **Nightly** (once there's CI with secrets) | L5 on the scenario library, under the spend cap |
| **Release** | The full benchmark suite on the test split: no metric worse than the last release beyond its interval, and containment at 0 |

**What runs today (M10).** `open-memory-bench gate <report.json>...` reads run reports and fails if any check fails:
- a scenario, leak or OrgBench report has a failed case, ran no cases, or has any stored or recalled visibility violation, on any storage;
- a QA report (LoCoMo, LongMemEval) asked no questions or is partial: it stopped at the dollar cap, had failed calls, or finished fewer passes than seeds;
- with `--baseline <dir>`, a QA report has no single matching baseline (same suite, config, answerer, judge and writer, sample seed and k), the baseline is itself partial or not from a clean commit, the dataset differs (checksum or question count), or the score is worse than the baseline beyond both intervals, overall or in any category;
- a suite named in `--require` has no report, or a report has nothing to gate on;
- a report was made outside git or from a tree with uncommitted code (reports in `bench/results/` and `bench/releases/` don't count).

Every PR runs the gate in CI on the free suites (scenarios, leak and OrgBench dev, 3 seeds) against memory, files and Postgres. The release gate is a manual workflow (`.github/workflows/release-gate.yml`): it runs the free suites on the test split, then LoCoMo with open-memory on Haiku under a dollar cap you enter, and gates them against a baseline folder you name. It needs an `ANTHROPIC_API_KEY` repository secret; without one the LoCoMo step fails and nothing is spent. Commit its reports under `bench/releases/<version>/` so the next release has a baseline. The dev-split slice on PRs that touch recall, and the nightly L5 run, are not wired up yet; both need the secret.

## 9. How defaults are chosen

Every default that is a number or a strategy is chosen by measurement:
- the recall budget, k, ranking weights, whether stale notes are recalled, the dedupe threshold, lint's cadence, and the skill text.

The process for each:
1. Sweep it on the OrgBench and LongMemEval dev splits.
2. Pick the point on the cost/quality frontier.
3. Confirm it on the test split.
4. Record it in `docs/defaults.md`: the value, the run id, the runner-up, and why.

Until a default has been measured, it takes a platform's own number with a citation (for example Claude Code loads the first 200 lines or 25 KB of `MEMORY.md`) and is marked "unmeasured" in `docs/defaults.md`.

## Sources

- **MERIT,** "When Does Memory Help?": <https://arxiv.org/abs/2609.05441>
- **PiSAs:** <https://arxiv.org/abs/2607.05318>
- **CIMemories:** <https://arxiv.org/abs/2511.14937>
- **HEAMS:** <https://arxiv.org/abs/2611.20144>
- **LongMemEval:** <https://arxiv.org/abs/2410.10813>
- **LoCoMo, LongMemEval and BEAM compared:** <https://www.cognee.ai/agent-memory-evaluation-datasets-benchmarks>
- **Anthropic, "The components of agent memory":** <https://anthropic.com/engineering/components-of-agent-memory>
