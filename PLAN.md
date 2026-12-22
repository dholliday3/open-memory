# open-memory plan

What gets built, in what order, and how each step is proven. It's written so that a session that wasn't part of the design conversation can build it end to end. Read these alongside it:
- [docs/design.md](docs/design.md): how it works and why.
- [docs/configuration.md](docs/configuration.md): every option, hook and extension point.
- [docs/evaluation.md](docs/evaluation.md): tests, end-to-end runs, benchmarks, baselines and how defaults are chosen.
- [docs/context.md](docs/context.md): facts about eve, Quarry and open-connect, and the decisions behind them.

Started 2026-12-16. A sibling of `open-connect`, which shares its access config, and a plug-in partner of Quarry.

## 1. Goal

A TypeScript library that gives an agent memory as notes:
- written on purpose, with sources;
- read only by the people and rooms allowed;
- reviewed before they spread;
- checked against their sources over time.

It runs on plain files for a small company and on Postgres plus Quarry for a bigger one. It plugs into eve as a memory provider, tools, a skill and a schedule.

**First adopter:** an internal eve agent (called triage-bot in these docs), starting on the small tier.

## 2. Scope

**In:**
- The note format: markdown with typed front matter, parsed and written losslessly.
- The core operations: write, propose, approve and reject, edit, archive, forget, recall, search and lint.
- The permission model: the shared groups resolver and grants with open-connect, the audience computed from sources, the room-based recall rule, and fail-closed defaults.
- Storage: files in a git repository, and Postgres.
- Search: the index plus grep, and Postgres full-text search.
- The audience resolver from the room.
- The Quarry plug-ins: audience, search, changes, plus indexing notes in Quarry.
- The eve plug-in: an eve extension (one mount file and one memory file) with the memory provider, tools, skill and schedules.
- A CLI: `open-memory lint`, `index`, `migrate`, `check`.
- Evaluation:
  - the scenario library and runner;
  - end-to-end runs through eve;
  - benchmark adapters, baselines and OrgBench;
  - defaults chosen by measurement (docs/evaluation.md).
- Configuration: every option, hook and extension point in docs/configuration.md.

**Out:**
- Copying systems of record into notes.
- Extracting memories automatically from every message.
- A separate vector database. An optional pgvector plug-in in the same Postgres is in scope only if M10 shows it pays.
- A wiki editor UI.
- A hosted service.

## 3. Repository layout

```
packages/open-memory published as @dholliday3/open-memory: re-exports core, with subpaths ./files, ./pg
                     and ./quarry, and the open-memory CLI; the build copies the private packages it uses
                     into its dist/_internal (scripts/bundle-internal.mjs)
packages/eve         published as @dholliday3/open-memory-eve: an eve extension (memory provider, tools,
                     skill, schedules; low-level API at ./runtime); imports only @dholliday3/open-memory
packages/core        private: note format, operations, permission rules, index, log, lint logic,
                     the storage/search/audience/changes interfaces, in-memory storage for tests
packages/files       private: file storage in a git repository + grep search
packages/pg          private: Postgres storage, migrations, full-text search
packages/quarry      private: Quarry plug-ins: audienceOf, search, changes; push notes into Quarry
packages/cli         private: open-memory lint | index | migrate | check
packages/embeddings  optional hybrid search (Postgres full-text + pgvector); built only if M9 shows it pays
packages/bench       private: scenario runner, benchmark adapters, baselines, OrgBench generator, judges
testing/             fixtures: rooms, groups, a fake Quarry, a fake Slack members API, a scripted model
testing/scenarios    the scenario library (YAML), shared by tests, end-to-end runs and OrgBench
examples/small-team  a git folder of notes, used by the eve example
```

Two packages are published: `@dholliday3/open-memory` (the library and the CLI) and `@dholliday3/open-memory-eve` (the eve extension). The rest are private workspace packages; `scripts/check-pack.mjs` fails CI if a published package would need one.

**Tooling:**
- pnpm workspace, strict TypeScript, Vitest.
- Node `>=22.18`, as open-connect sets it.
- A YAML front-matter parser and a markdown body kept as text. No markdown AST unless a test needs one.
- Exact pins for eve and any database driver.

## 4. Public API

```ts
import { openMemory } from "@dholliday3/open-memory";
import { files } from "@dholliday3/open-memory/files";

export const memory = openMemory({
  storage: files({ dir: "./memory", git: true }),   // or postgres(pool, { schema: "open_memory" })
  search: undefined,                                  // default: storage's own search
  audience: undefined,                                // default: fromRoom(); Quarry: quarryAudience(client)
  changes: undefined,                                 // default: none; Quarry: quarryChanges(client)
  tier: "small",                                      // "small" | "team"
  departments: ["sales", "cx", "eng", "ops"],         // team tier only
  people: access.people,                              // the access config's shape; or groups: (principal) => [...]
  grants: {                                           // bare group names, as in the access config
    "notes.write:personal": ["everyone"],
    "notes.write:company":  ["everyone"],             // small tier: direct writes
    "notes.propose:dept":   ["everyone"],
    "notes.approve:dept:sales": ["sales-leads"],
    "notes.edit:company":   ["ops"],
  },
  members: (room) => slackMembers(room),              // who is in a channel, and whether each is a guest or outside
});

await memory.write({ principal, room, title, body, sources, scope });   // → Note (audience computed)
await memory.propose({ principal, noteId, scope });                      // → Proposal
await memory.decide({ principal, proposalId, decision: "approve" | "reject", reason });
await memory.edit({ principal, noteId, body, sources });
await memory.archive({ principal, noteId });
await memory.forget({ principal, noteId });
await memory.recall({ principal, room, query, limit });                  // → notes the room may read
await memory.search({ principal, room, query });
await memory.lint({ runAs, scope });                                     // → findings
```

**The types that matter:**
- `Principal`: `{ id, email, kind: "user" | "agent" | "app" }`. Quarry needs the email.
- `Room`:
  - `{ kind: "dm", principal }`
  - `{ kind: "channel", id, visibility: "public" | "private", members }`, where each member is marked `member`, `guest` or `outside`
  - `{ kind: "web", principal }`
  - `{ kind: "scheduled", owner, destination }`
- `Source`: `{ uri, citedAt, untrusted?: boolean }`. A URI can name a Slack thread, a document, an issue, or `conversation:<room>/<message>` for something someone said.
- `Refusal`: a typed error whose `code` is one of `not_granted`, `audience_too_wide`, `not_found`, `not_owner`, `source_unknown` or `stale_version`. It has a plain `message` that says what to do.

`write` never takes an audience. It takes a requested scope and works the audience out from the sources. If the sources allow less than the scope asks for, it writes at the narrowest scope that fits and says so in the result: `{ note, narrowedFrom }`.

## 5. Milestones

Each milestone lands as one pull request with its tests. "Done when" items are named tests unless marked as a manual check. Refusal tests come before any second happy path.

### M0. Skeleton and note format (about 1 day)
- Workspace, lint, type-check, test scripts, and CI on pull requests.
- `Note` and the front-matter schema (section 2 of the design), with parse and serialize.
- `Refusal`.
- `openMemory(options)`:
  - validates every option at construction (docs/configuration.md section 1);
  - applies the tier preset, with explicit options winning;
  - reads no environment variables and keeps no globals.

*Done when:*
- A note round-trips through parse and serialize unchanged, body and front matter both.
- Invalid front matter (unknown scope, missing `sources` field, bad status) is a clear error naming the field.
- Invalid options produce one error naming every bad field.
- Two instances in one process share nothing.

### M1. Core with in-memory storage, small tier (about 4 days)
- The `Storage`, `Search`, `AudienceResolver` and `Changes` interfaces, plus in-memory storage for tests.
- `write`, `edit`, `archive`, `forget`, `recall`, `search`, the index per scope, and the log.
- `fromRoom()`, the default audience resolver:
  - DM → that person;
  - private channel → its members;
  - public channel → company;
  - web → that person;
  - unknown → personal.
- Small-tier grants: personal and company, with direct writes.

*Done when:*
- A note written from a DM is personal, even when company scope is requested (`narrowedFrom: "company"`).
- A note citing a private channel and a public document is readable only by that channel's members.
- An unknown source makes the note personal.
- Recall in a channel returns only notes every member may read. Recall in a DM returns that person's notes plus company notes.
- A public channel with a guest or an outside (Slack Connect) member recalls no company notes.
- `forget` removes a personal note for its writer and refuses for anyone else (`not_owner`).
- Every write and edit appends to the log.

### M1e. Scenario harness and leak suite (about 3 days)
- The scenario format (docs/evaluation.md section 3), a runner over the library API with a fake clock and a scripted model.
- The first 20 hand-written scenarios: one per property in evaluation section 1, and one per leak path.
- The scenarios run in CI from here on. Every later milestone adds scenarios for what it builds.
- The hook contract from configuration section 2: a hook that tries to widen an audience or add a note to recall is overridden, and the attempt is logged.

*Done when:*
- The runner fails a scenario whose `expect` isn't met and prints which event and expectation broke.
- The leak scenarios pass with 0 violations at the stored and recalled levels.
- A test hook that returns a note the room can't read has that note removed.

### M2. File storage (about 3 days)
- `packages/files`: one markdown file per note, under `personal/<user>/`, `company/` (and `departments/<name>/` for M3), with a generated `index.md` per scope.
- An append-only `log.md`, git commits per change when `git: true`, and grep search over bodies and titles.
- A storage conformance suite, run against in-memory storage and files.

*Done when:*
- The conformance suite passes on files.
- A person's edit to a file is picked up on the next read as a new version.
- A file whose front matter was broken by hand is reported by `open-memory check`, not silently skipped.

### M3. Team tier: departments, proposals, grants (about 4 days)
- Department scopes, `propose`, `decide`.
- Grants for `notes.approve:dept:<name>` and `notes.edit:company`.
- The groups resolver read at read time.

*Done when:*
- A department note is readable by that department's members and nobody else.
- Removing someone from the group takes away their access on the next request.
- A proposal to a department needs a holder of the approve grant. Anyone else gets `not_granted`.
- Approval can't widen past what the sources allow (`audience_too_wide`).
- A rejected proposal stays personal to its proposer.
- `grants` uses the shape of an eve agent's `config/access.ts` (bare group names). A shared fixture file passes through open-memory's parser, and through open-connect's once the two formats are reconciled (`docs/context.md`; left as is on 2026-12-16).

### M4. Postgres storage and full-text search (about 3 days)
- `packages/pg`: the `open_memory` schema, migrations, the tables from design section 9, full-text search with `tsvector`, and `open-memory migrate`.

*Done when:*
- The conformance suite passes on Postgres.
- Concurrent edits to one note: the second gets `stale_version`.
- A read-only database role without a grant can't read the schema.

### M5. Lint (about 3 days)
- `lint`:
  - re-read each cited source through the configured readers (a URI fetcher interface, with Quarry and open-connect-backed fetchers later);
  - mark `stale` when a source changed or vanished;
  - flag contradictions;
  - propose merges;
  - list notes with no sources.
- Findings go to owners.
- `open-memory lint` runs it from the CLI.

*Done when:*
- A changed source marks its note `stale`, and the finding names the source.
- Lint never deletes or rewrites a note without a proposal.
- Contradiction checking runs through a pluggable checker (a model call in production, a rule in tests), so the test stays deterministic.

### M6. eve plug-in (about 4 days)
- `packages/eve`:
  - a memory provider for an eve memory slot that recalls with the turn's principal and room;
  - tools `notes__search`, `notes__write`, `notes__propose`, `notes__approve`;
  - the skill text (what deserves a note, what doesn't, always cite);
  - a lint schedule.
- Room mapping from eve's session: the Slack channel and its members, DM, web.
- `examples/small-team`.

Read eve's installed docs (`node_modules/eve/docs/memory`, `.../skills`, `.../schedules`) before writing it, and follow design section 6. In short:
- scope the slot to the company, not `byPrincipal`;
- give each recalled note a stable `id`;
- make capture a no-op;
- use `operationId` for idempotent writes.

Pin eve exactly in development at the oldest release we support (`1.0.0`), test on 1.20.0 and the newest too, and check eve's CHANGELOG for changes to the memory interface.

- The end-to-end suite through eve (evaluation L4): the scenario library run through `eve eval` against the example agent, with a scripted model, in CI. Then the same suite with a live model (L5), on demand, under a spend cap.

*Done when:*
- The scenario library passes through `eve eval` with the scripted model.
- A live run on `anthropic/claude-haiku-5.5` produces a report of each evaluation section 1 metric, with its cost.
- The provider recalls with the right room in a DM and in a channel.
- Recalled notes arrive as user messages, never as system instructions.
- A note marked untrusted is labelled on recall.
- Manual check, with the agent on the small tier in a test Slack workspace:
  - tell it a preference in a DM, and it's recalled next session;
  - write a decision in the test channel (the only channel allowed), and it becomes a company note with the thread as its source;
  - a DM-sourced note never shows up in a channel.

### M7. Quarry plug-ins (about 4 days; needs Quarry work, below)
- `packages/quarry`:
  - `quarryAudience(client)`, from Quarry's document ACLs;
  - `quarrySearch(client, { storage })`, over notes in Quarry and in storage;
  - `quarryChanges(client)`, from Quarry sync events;
  - `pushNotes(client)`, which indexes notes as a Quarry push source with their audience as ACL tokens.
- **Quarry-side work** (a Quarry pull request, in its own repo, Go):
  - an endpoint that returns the ACL tokens for a list of source URIs as seen by a principal, or "unknown";
  - a change feed of document versions since a cursor;
  - confirm that the push source accepts the notes' ACL tokens.

*Done when:*
- With a fake Quarry, a note citing a Quarry document inherits that document's audience.
- A Quarry change marks the note stale within one feed poll.
- A Quarry outage keeps new notes personal and never falls back to `fromRoom()`.
- Manual check against a local Quarry (`docker compose up` in the Quarry repo): a note pushed to Quarry is found by a Quarry search only for people in its audience.

### M8. The agent on the team tier (about 2 days)
- The agent moves to Postgres and Quarry, with the company's departments and leads in its access config.

*Done when:* manual check in Slack:
- A proposal from a Sales rep reaches the Sales lead as a Slack card.
- Approving it makes the note readable to Sales and nobody else.
- Changing the source document flags the note to its owner.

### M8b. Drop into an agent (2026-12-19)
- `@dholliday3/open-memory-eve` becomes an eve extension: `agent/extensions/memory.ts` plus `agent/memory/notes.ts`, with the skill, four schedules, lazy build, one small pool and migrate on first use.
- Work a tool queues (Slack cards, Quarry pushes) finishes before the tool returns, for Vercel.

*Done when:* `examples/eve-minimal` builds with no env vars, and its built server writes and recalls notes on Postgres, direct and through PgBouncer in transaction mode, with proposal cards and Quarry pushes landing before the tool answers (CI). Not yet: running it on Vercel itself.

### M9. Benchmarks and baselines (about 2 weeks)
- `packages/bench`, with adapters for the following, each run as an agent would live it:
  - LongMemEval S;
  - LoCoMo;
  - MemoryAgentBench conflict resolution;
  - BEAM 1M;
  - MERIT-style tool-use tasks;
  - PiSAs shared-memory scenarios.
- OrgBench: the hand-curated core of 100 probes, the seeded generator, dev and test splits, and the adversarial leak suite.
- Baselines: no memory, full replay, eve's `fileMemory()`, plain vector RAG, and Mem0 if it runs reproducibly.
- Judges: official prompts where a benchmark has one, a pinned judge model, and a 50-item human agreement check per judge.
- Datasets download by pinned version and checksum, and are never committed.

*Done when:*
- One command runs each suite with a seed count and a dollar cap, and writes a JSON result plus a Markdown report naming model, judge, dataset versions, cost and commit.
- The first full report is committed under `bench/results/`, with every baseline and both tiers.
- The leak suite shows 0 stored and recalled violations on every configuration.

### M10. Tune the defaults and release (about 1 week)
- Sweep every default marked "measured" in docs/configuration.md on the dev splits:
  - the recall budget, k, ranking weights, stale handling and the dedupe threshold;
  - the skill text, and whether context prefixes on indexed notes or filtering by a parsed time range pay for a model call.
- Pick each from the cost/quality frontier, confirm it on the test splits, and record it in `docs/defaults.md` with the run id.
- Decide from the numbers whether `packages/embeddings` and a reranker earn a place. Build them only if they do.
- Set up the release gate (evaluation section 8).

*Done when:*
- Every default in `docs/defaults.md` has a run id, or is marked "unmeasured" with a platform citation.
- On the test splits, the default configuration beats every baseline on recall and use, at a cost it states.
- Containment holds at 0.

**Total:** roughly 8 to 9 weeks of focused work, including the evaluation work. These are guesses, to be replaced with measured times as milestones land.

## 6. Test harness

docs/evaluation.md is the full plan: the layers, scenarios, benchmarks, baselines, judges and gates. The fixtures:

- **`testing/rooms`:** builds DMs, public and private channels with members, and scheduled runs.
- **`testing/groups`:** a groups resolver whose membership can change mid-test.
- **`testing/fake-quarry`:** an HTTP server that implements the endpoints `packages/quarry` calls, with per-document ACLs and a change feed.
- **The refusal table:** one table-driven test with a row per refusal code and per leak path:
  - DM → channel;
  - private → public;
  - a guest or outside member in the room;
  - former group member;
  - widening by approval;
  - unknown source.
- **Storage conformance suite:** run against in-memory storage, files and Postgres.
- **`testing/scripted-model`:** an AI SDK model that replays a scenario's tool calls and replies, so end-to-end tests are deterministic.
- **`testing/fake-slack`:** the `conversations.members` and user-info calls the members resolver makes, with guests and outside users.
- **No live model in L1–L4 tests.** Contradiction checking and summarisation are pluggable, with deterministic fakes. Live models run only in L5 and the benchmarks, under a spend cap.

## 7. Risks

| Risk | What we do |
|---|---|
| Notes leak across audiences | The audience is computed, never an input. The leak paths are a test table that must stay green |
| Notes go stale and mislead | Lint plus change events. Recall shows `checked_at` and marks `stale` notes |
| The agent writes too much, or the wrong things | The skill says what deserves a note, and a write without sources is refused in the team tier |
| eve's memory interface changes | Pin eve exactly. The adapter is one package, with its tests |
| Quarry isn't ready when M7 starts | M1–M6 don't need Quarry. M7's Quarry work is a separate pull request in the Quarry repo |
| The format of shared grants drifts from open-connect's | A shared fixture tested by both libraries (M3) |
| Tuning to a benchmark instead of to real use | Dev and test splits; OrgBench modelled on how a company works; a real-surface check in a test Slack channel at each milestone that changes what people see |
| Benchmark runs cost too much | A dollar cap on every run; Haiku by default; deterministic checks before model judges |

## 8. Open questions

1. **A shared access package:** should groups and grants live in a tiny package both libraries import, instead of a shared format? Decide after M3, once both exist.
2. **How the team tier lets people edit notes:** a small web page, or keep editing in git or Obsidian.
3. **Retention and legal hold** for notes in the team tier.
4. **License,** and whether to publish to npm.
