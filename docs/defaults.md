# Defaults

Every default that is a number or a strategy, where its value came from, and how it was chosen. "Unmeasured" means no benchmark sweep has run yet (PLAN M10); the value is a platform's own number, cited. A measured default gets a run id from `bench/results/`.

| Option | Default | Status | Source |
|---|---|---|---|
| `recall.alwaysLoaded` | 200 lines or 25,000 bytes | unmeasured | Claude Code loads the first 200 lines or 25 KB of `MEMORY.md` (Anthropic, "The components of agent memory") |
| `recall.budget` | 25,000 characters of searched notes | unmeasured | The same 25 KB limit; eve's `fileMemory()` caps recall lower, at 4,000 characters (`maxCharacters`, eve 1.16.0 `docs/memory/file.md`) |
| `recall.k` | 20 | unmeasured | Anthropic's contextual retrieval passed the top 20 chunks to the model ("Introducing Contextual Retrieval", 2024) |
| `recall.rank` weights | relevance 1, recency 0.25, pinned 1, nearer scope 0.1 | unmeasured | The order the configuration doc names (relevance, then recency, pinned first, nearer scope first); the weights only encode that order and are a sweep target |
| `recall.includeStale` | `"flagged"` | unmeasured | docs/configuration.md; MERIT found stale memory causes confidently wrong actions, so stale notes are shown with a marker rather than hidden or passed silently |
| `write.maxNoteChars` | 25,000 | unmeasured | A note must fit inside the always-loaded budget above |
| `write.dedupe` | `"update-on-write"` | unmeasured | Mem0's update step; MERIT's structured store with update-on-write did best |
| `write.dedupeThreshold` | unset: same entity or same title only | unmeasured | No platform publishes a similarity number for this. Until M10 sweeps it, only exact matches count as duplicates |
| Search words | as written, plus English stems | measured | `open-memory-bench search`, 80 fixed questions (64 in English), right note found: Postgres 48 of 64 English questions before and 63 after, memory and files 40 and 63; 16 of 16 in five other languages after, on every storage. Eight more questions, where six notes hold only a look-alike word: all found, the right note in the first three every time. Another form of a word counts 0.9 and a prefix 0.5 of the word itself in the built-in search, and 0.15 (`BESIDE_THE_WORD`) when some note has the word as written; from 0.05 to 0.2 changes the first place for one question at most |
| Slack people looked up from the workspace's list (`LIST_ABOVE`, `LIST_PAGES`) | when more than 8 are missing, at most 5 pages of 1,000 | unmeasured | 8 is how many `users.info` calls run at once; five pages cover a company 25 times the size open-memory is built for |
| Finding out who is in a Slack channel (`MEMBERS_TIMEOUT_MS`) | 10 seconds in all | unmeasured | Two Slack calls' limit. eve waits for recall before the model answers, so a slow Slack mustn't hold a turn longer; what was looked up is kept, and the next turn gets further |
| Skill text (`memorySkill`) | the wording in `packages/eve/extension/lib/skill.ts` | unmeasured | Written from docs/configuration.md: what deserves a note, what doesn't, cite, update before adding, scope follows where it was said |
| Flush wait (`FLUSH_MS`, eve extension) | 5 seconds | unmeasured | How long a tool, card press or schedule waits for the Slack cards and Quarry pushes it queued. The same as `quarryClient`'s per-call timeout (docs/quarry.md), so a flush adds about one Quarry call's limit to a tool call at most; what's left still runs and the 15-minute cards and hourly push schedules catch it up |
| Slack call timeout (`SLACK_TIMEOUT_MS`, eve extension) | 5 seconds | unmeasured | The same per-call limit as `quarryClient`. A call that takes longer fails: recall narrows, and a card is tried again by the cards schedule |
| Postgres timeouts (`CONNECT_TIMEOUT_MS`, `QUERY_TIMEOUT_MS`, eve extension) | 5 seconds to connect, 10 per query | unmeasured | Connecting has the same limit as a Slack or Quarry call. A query's is far above what open-memory's own take, so only a database that stopped answering reaches it; memory is then off for that turn. A migration may take 10 minutes |
| `lint` cadence (eve schedule) | daily at 06:00 UTC in both tiers | unmeasured | eve reads crons at build, before it knows the tier. An owner hears about each finding once, so a daily run costs reads, not messages |
