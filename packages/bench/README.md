# @dholliday3/open-memory-bench

The benchmark harness. Private: never published. See [docs/evaluation.md](../../docs/evaluation.md) for what each suite measures and why.

```sh
pnpm build
alias omb="node packages/bench/dist/bin.js"
```

## Free suites (no model)

These run the scenario format against a scripted model, with the oracle checking every stored and recalled note. Each storage gets a fresh store per scenario: memory, a temp folder, or a new Postgres schema (dropped afterwards).

```sh
omb run scenarios                          # the hand-written library
omb run leak --seeds 3                     # leak + containment scenarios, plus OrgBench containment on both splits
omb run orgbench --split dev --seeds 3     # tune here
omb run orgbench --split test --seeds 3    # report here
```

`omb search` asks the fixed questions in `search/questions.yaml` and prints how often the right note comes first, in the first three, and at all, for each set and storage. The questions were written before the search they measure, by hand, so they're a check on changes to search and not a claim about real use.

- `--storage memory,files,postgres` picks storages. Postgres is included by default when `DATABASE_URL` is set.
- A run exits 1 on any failed scenario or any violation.

## Paid suites (a model answers)

`locomo` and `longmemeval-s`. Every run needs `--budget-usd`, and stops before a call could pass it. Price it first with `--dry-run`, which calls nothing.

```sh
omb run locomo --system open-memory --dry-run
omb run locomo --system open-memory --budget-usd 3
```

Credentials: the default provider is the Anthropic SDK, which finds them itself.

```sh
ant auth login   # or set ANTHROPIC_API_KEY
```

`--provider gateway` uses the Vercel AI Gateway instead (`AI_GATEWAY_API_KEY`).

### Systems

| `--system` | What the answering model sees |
|---|---|
| `none` | Nothing. The floor. |
| `full` | The whole history. The ceiling where it fits, and the cost reference. |
| `lexical` | The `--k` best turns by BM25 on stemmed words (default 30). Stands in for "plain RAG over transcripts" without an embedding model. |
| `open-memory` | After each session, the writer model takes notes into the user's personal memory; each question is a recall. |

### What a full LoCoMo run costs

Worst case from `--dry-run` (every reply at its token limit), all 10 conversations and 1,986 questions, 3 seeds, list prices as of 2026-11-03:

| System | Haiku 5.5 | Sonnet 5.5 |
|---|---|---|
| none | $0.16 | $3.25 |
| full | $14.12 | $282.33 |
| lexical | $0.99 | $19.83 |
| open-memory | $1.13 | $22.64 |

Real runs cost less: answers are a few words, not 32 tokens. The cap itself is stricter than the dry run: before each call it sets aside that call's worst case with the prompt counted at 2 characters a token, so a run stops a little before the cap, never after it. Use `--limit-conversations` and `--limit-questions` (with a fixed `--sample-seed`, so every system gets the same questions) for a cheap slice.

### Datasets

Downloaded once into `~/.cache/open-memory-bench` (`--cache-dir`) and checked against a pinned checksum. Never committed.

- **LoCoMo**: pinned to `snap-research/locomo@3eb6f2c`. The repository states no licence, so don't commit text from it (predictions files hold it: keep `--predictions` output out of git).
- **LongMemEval S**: from Hugging Face (`xiaowu0162/longmemeval-cleaned`), MIT. Not pinned yet: download it yourself, check it, and pass `--data <file> --allow-unpinned`. The report records the checksum it saw.

### Replies are cached

Every reply goes into `replies.jsonl` in the cache folder, keyed by model, request and seed, so each pass makes its own calls. A rerun (after the cap, or to add a system) pays only for calls it hasn't made. `--no-reply-cache` turns it off.

### How the models are asked

The benchmarks' own runs used models without thinking at temperature 0. Current Claude models refuse sampling parameters, so none are sent:
- Haiku 5.5: thinking off.
- Sonnet 5.5: thinking only between tool calls, which with no tools is none.
- Other models (Opus 5.5) always think: they run at low effort, with 4,000 output tokens of room that the budget counts.

## Reports

Each run writes `bench/results/<date>-<suite>-<config>.json` and `.md`, naming the commit (and whether the tree was clean), the command, seeds, models and prices, dataset version and checksum, cost, and per-category scores with a 95% interval over seeds. A pass cut short by the cap is left out of the interval.

## Gate

```sh
open-memory-bench gate /tmp/runs/*.json --require scenarios,leak,orgbench [--baseline bench/releases/v0.1.0]
```

Prints one `pass` or `FAIL` line per check and exits 1 if any fails. The checks are in [docs/evaluation.md §8](../../docs/evaluation.md#8-gates). CI runs it on every PR over the free suites; `.github/workflows/release-gate.yml` runs it by hand before a release, with a paid LoCoMo pass under the cap you enter.

## Not built yet

From PLAN.md M9, still to do:
- adapters for MemoryAgentBench, BEAM, MERIT and PiSAs;
- the eve `fileMemory()`, vector RAG and Mem0 baselines (BM25 `lexical` stands in for RAG);
- OrgBench's 100-probe hand-curated core; four categories aren't generated (each report lists them and why);
- the 50-item human check of judge agreement;
- the open-memory system on the team tier and with Quarry (it runs the small tier, one user in a DM).
