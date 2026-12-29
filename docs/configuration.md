# Configuring and extending

open-memory is a library. The app that imports it owns:
- its storage and models;
- its access config;
- every policy that's a matter of taste.

open-memory owns only the rules that keep memory safe.

## 1. Library rules

- **Everything is passed in.**
  - No environment variables are read, no global state is kept, and nothing is a singleton.
  - Two `openMemory()` instances in one process never share anything.
  - Storage, search, the clock, ids, the logger and every model come in as options.
- **No network in `core`.** Only a plug-in the app passes in talks to the outside world.
- **Works with no model at all.** Storage, permissions, recall, search and the log are deterministic. A model is optional and used only by lint, to look for contradictions between notes. Core takes a model as an `Assistant` (`complete({ system, prompt })`), so it has no AI SDK dependency and any provider works. There is no ready-made adapter package yet: write the few lines that call your model and return its text.
- **Options are checked at construction.** `openMemory()` validates its options and throws one clear error naming every bad field, instead of failing on the first request.
- **Presets are bundles of defaults.** `tier: "small" | "team"` fills in defaults, and any option set explicitly wins.
- **Every option is documented** in this file, with its default and where the default came from (`docs/defaults.md` for measured ones).
- **Semver.** An option's meaning or default changes only in a major version, or behind a new option.
- **ESM, typed, tree-shakable.** Subpath exports keep unused plug-ins out of a bundle.

## 2. What you can't turn off

These hold whatever the config says. A hook can make them stricter, never looser.

1. **A note's audience is computed from its sources and is never widened.** No option, hook or tool argument sets an audience directly.
2. **Recall respects the room.** A hook may drop notes from recall but can't add a note the room may not read. The library re-checks every note a hook returns.
3. **Recalled notes go in as user messages,** labelled as memory, never as system instructions.
4. **Every write, proposal, decision, edit, archive, forget and lint finding is logged.**
5. **Unknown means narrower.** An unknown source, an unresolved member or a down plug-in makes a note or a recall narrower, never wider.

## 3. Options

All are optional unless marked required. "Preset" means the tier fills it in.

### Core

| Option | Default | What it does |
|---|---|---|
| `storage` | **required** | `files(...)`, `postgres(...)`, `memoryStorage()` or your own `Storage` |
| `people` or `groups` | **required** | the access config's `people` shape (people are matched by email), or a function `principal → group names`. Every person in `people` holds `everyone`; a function must return `everyone` for company members and leave it out for guests. A principal without `everyone` holds only their own `user:` token |
| `grants` | preset | Capability → bare group names (design section 4). Merged over the preset key by key; set a key to `[]` to take a preset grant away. Non-`notes.` keys (the agent's own grants) are kept and ignored |
| `tier` | `"small"` | Preset for scopes, write rules and lint |
| `departments` | `[]` | Department names in the team tier (groups `dept-<name>`) |
| `members` | none | `room → members`, each marked `member`, `guest` or `outside`. Without it (and without `members` on the room), a channel recalls only its own notes, because the room's readers are unknown |
| `channelsOf` | none | `(principal) → room ids` of the channels a person is in now, so their DM also finds those channels' notes. Without it, or when it fails, a channel's notes are read only in that channel. For Slack, `slackChannels({ token, people })` |
| `apps` | none | Runs with no person behind them, by id: `{ tidy: { reads: ["company"], can: ["notes.edit:company"], owner: "ana@acme.com" } }` (below) |
| `tokens` | none | `(principal) → tokens` a person holds in the system notes' sources come from, such as `quarryTokens(client)`. They let a person count as a reader of a document shared with a group (`group:slack:C0123`). `public` and `group:memory:…` are dropped, since only the access config grants those, and so are other people's `user:` tokens. A failing lookup gives none |
| `audience` | `fromRoom()` | `AudienceResolver`; `quarryAudience(client)` in the team tier. `fromRoom({ known })` gives the current room's audience to `conversation:<room>/…` sources, and asks `known(uri)` about others (for example a public handbook → `["public"]`); anything else is unknown |
| `search` | the storage's own | `Search`; `quarrySearch(client, { storage })`, which searches both |
| `changes` | none | `ChangeFeed`; `quarryChanges(client)`. `memory.pollChanges({ principal })` (an app principal) reads it from where it last stopped and marks every note citing a changed or removed source stale. A note records each source's version as it cites it (from the `audience` resolver, or `SourceInput.version`), and a change counts when its version differs from that one, whatever its date (an edit that cites the source again records the version it was based on); with no version recorded, a change dated before the note cited the source doesn't count. A feed whose cursor expired (it throws an error with `code: "cursor_expired"`) is read again from the start, and with `sources` set every cited source is re-read; `feed.restarted` says so. A page it can't read (a change with no `uri`, a bad date, an empty cursor) fails the poll and keeps the cursor where it was. Lint reads it too. Run it on a schedule, every few minutes |
| `sources` | none | `SourceReader` that lint uses to re-read a cited source; `quarrySources(client)` |
| `models` | none | `{ assist?: Assistant }` for the model-assisted steps |
| `timezone` | `"UTC"` | The time zone dates are shown to the model in, and the one "today" is in when it writes: `"America/New_York"`. Notes are still stored with full UTC times |
| `clock`, `ids`, `logger`, `tracer` | system clock, slug plus 6 random hex characters, silent, none | For tests and for your own logging and tracing |

**Runs with no person (`apps`).** A schedule or another app's alert has nobody to take permissions from, so it recalls nothing until you list it:

| Field | What it does |
|---|---|
| `reads` | **Required.** `"company"` and `"department:<name>"`. Personal notes and channels can't be listed. In a channel, the run also reads that channel's notes. `[]` for a run that reads only the channel it posts in |
| `can` | What it may change, as capabilities (the grants table below), such as `notes.edit:company`. Default nothing. It never keeps personal notes or decides proposals |
| `owner` | **Required.** The email of the person who answers for what it writes |

Call the library for one with `principal: appPrincipal("tidy")`. With nobody there to read its answer, the room is `{ kind: "scheduled", owner: appPrincipal("tidy") }`; when it posts in a channel, the room is that channel, and the channel's people limit what it recalls as for anyone. What it writes can be read only by people who can read everything in `reads`, so give a run that writes company notes `reads: ["company"]` alone, and run it in a public channel or none: posting in a private channel, it has read that channel's notes too, and can't write or change a company note. An `audience` resolver is asked about its sources as its `owner`, since a source system knows people and not runs; the run must be able to read them too. An email ending in `@app.invalid` that isn't in `apps` holds nothing.

**Notes for a channel.** Write with `scope: "channel:<room id>"`, in that channel. Whoever is in the channel reads the note there, and in their DM with `channelsOf`; membership is checked on every request, so a person who joins gets it and one who leaves loses it, its writer included. A company or department note that can't go that wide because it was said in a private channel becomes the channel's note, not a personal one. A note saved before 0.2.0 keeps the list of people it was saved with, until someone writes it again.

**Personal notes in channels.** `inChannels: true` on `write` or `edit` lets the agent use one personal note in channels when its owner is the one asking and only company members are there ([design.md](design.md#personal-notes-in-channels) has the exact rule). Ask the owner first: others in the channel can read the reply. An existing note can be allowed only outside channels, and changing its title, text, entity or tags takes the permission away unless the edit passes `inChannels: true` again. Recall marks such a note `own: true`; tell the model not to quote it.

### File storage (`@dholliday3/open-memory/files`)

`files({ dir, git?, logger?, lockWaitMs? })` keeps notes in a folder that people can read and edit. It needs one writable folder that outlives deploys and is shared by every process: a self-hosted agent on a persistent volume. It doesn't work on Vercel, where each instance has its own short-lived disk; use Postgres there.

```
memory/
  company/<id>.md               one note per file, front matter on top
  departments/<name>/<id>.md
  channels/<room id>/<id>.md
  personal/<email>/<id>.md
  <each folder>/index.md        generated list of live notes; don't edit it
  log.md                        append-only log, one JSON entry per line
  .open-memory/                 state, earlier versions, proposals; ignored by people. Its cache/ is never committed
```

| Option | Default | What it does |
|---|---|---|
| `dir` | **required** | The memory folder. It's created if missing |
| `git` | `false` | `true` (or `{ author: { name, email }, sharedRepo }`) commits each logged change. If the folder isn't in a repository, one is started there. If it's inside another repository (your app's, say), nothing is committed and you get a warning, because every note, personal ones included, would land in that repository's history and wherever it's pushed. Set `sharedRepo: true` to commit there anyway; only paths inside the memory folder are committed, never your own staged work |
| `logger` | silent | Gets a warning for each file it can't read, once per problem |
| `lockWaitMs` | 10000 | How long a write waits for another process holding the folder's lock |

**People editing files.** A change to a note's file is picked up on the next read: it becomes a new version (the old one is kept), the file is left as the person saved it, and the log records the edit as `by: hand`. A new file in the right folder is adopted; a deleted file is forgotten.

A file the library can't read is left out of every read, kept untouched, and reported by `open-memory check <dir>` and `storage.problems()`: broken front matter, an id that doesn't match its file name, a note in the wrong folder, the same id twice, a symbolic link (never followed), or a markdown file outside the note folders. If a note's file is renamed, or its folder can't be read, the note is left out but not forgotten; putting the file back brings it back with its history.

**Ids** are file names: letters, digits, `-` and `_`, up to 128 characters. `index` is reserved, and two ids that differ only in case count as the same id, since macOS and Windows would give them one file. The default ids always qualify.

**Two things to know.** Anyone who can write to the memory folder can change who may read a note, because the audience is in the file; treat write access to the folder as admin access. And with `git: true`, forgetting a note removes its file and versions from the folder, but git history still has them; rewrite history if a note must be gone for good.

### Postgres storage (`@dholliday3/open-memory/pg`)

`postgres(pool, { schema? })` keeps notes in Postgres. `pool` is a `pg` `Pool`. Create or upgrade the tables first, once per deploy:

```sh
DATABASE_URL=postgres://... npx @dholliday3/open-memory migrate            # schema open_memory
DATABASE_URL=postgres://... npx @dholliday3/open-memory migrate --schema team_memory
```

or from code, `await migrate(pool, { schema })`. The eve extension does this on first use, so it needs no deploy step. A role without `CREATE` on the database can migrate a schema made for it (`create schema open_memory authorization <role>`). Migrating is safe to run from several processes at once, and refuses a schema newer than the library knows unless `allowNewer: true` (the extension sets it, so a rolled-back deploy keeps working; migrations only add). Run it again after every upgrade: version 2 adds what search needs for `all:` audience tokens, and search fails on a schema without it; version 3 rebuilds the search index so words joined by punctuation are found, version 5 so a word's other English forms are, and each rewrites the notes table once; version 6 adds the column for personal notes allowed in channels, which every read needs.

| Option | Default | What it does |
|---|---|---|
| `schema` | `open_memory` | The schema holding `notes`, `note_sources`, `note_versions`, `proposals`, `log` and `operations`. Lowercase letters, digits and underscores. It must be a schema of its own: `public`, `information_schema` and `pg_*` are refused, and so is an existing schema holding tables open-memory didn't make |

- **Search** is Postgres full-text search (each word as written, `simple`, and its English stem beside it, `english`, so "billed" finds "billing" while names, codes and other languages match as written. A note with the word itself comes before one with only another form of it, so "billing" isn't lost among notes about Bill (with several words, the scores add up); title, entity and tags weighted above the body; words split at punctuation, so "acme" finds `status.acme.com`; common words like "the" and "what" dropped; words of three or more letters also matched by prefix), filtered in the query to live notes every reader may read, comparing audiences exactly as the library does. The library checks every hit again either way. It doesn't use `index.keys`; those only feed the built-in keyword search.
- **Concurrent edits:** an update locks the note's row and checks its version, so of two edits from the same version one wins and the other gets `stale_version`.
- **A dropped connection** (a restart, a failover) fails the call it was serving and nothing else; the next call gets a new connection. Give a pool you pass in its own `pool.on("error", …)` listener, as `pg` asks, for connections dropped while idle.
- **Who can read it:** migrating revokes the schema from `PUBLIC`, so a role that can connect to the database still can't read memory. Give your app's role what it needs: `grant usage on schema open_memory to app; grant select, insert, update, delete on all tables in schema open_memory to app; grant usage on all sequences in schema open_memory to app;`. Anyone with direct access to these tables can read every note, whatever its audience; the audience is enforced by the library, not by the database.

### Writing

| Option | Default | What it does |
|---|---|---|
| `write.requireSources` | preset: `true` in team, `"shared"` (company and department notes) in small | Refuse a write with no source (`source_unknown`) |
| `write.dedupe` | `"update-on-write"` | Before adding a note, look for similar notes the writer can see and return them, so the agent updates one instead of adding a duplicate. Mem0's update step, and the best performer in MERIT. `"off"` to disable |
| `write.dedupeThreshold` | unset until measured: only the same `entity` or the same title counts | Title-word overlap (0–1) that also counts as similar. A write that finds similar notes returns them instead of writing (`{ written: false, duplicates }`); write again with `duplicateOk: true` to add it anyway |
| `write.maxNoteChars` | 25,000 until measured | Long notes are refused with a hint to split them by topic |
| `write.directScopes` | every scope the tier has | The shared scopes (`company`, `department`) a person with the grant may write into without a proposal. It's checked before the grants: `["personal"]` sends every shared note through a proposal, whoever writes it, and someone with the write grant may still propose. Personal notes need only `notes.write:personal`, listed or not. Correcting a note that's already shared needs its edit grant, not this |
| `write.secrets` | `"refuse"` | What happens when a title, body, entity, tag, source or decision reason holds what looks like a key, token or password. `"refuse"`: nothing is saved (`holds_secret`), and the message names the kind and says to save where it's kept. `"redact"`: it's saved with `[secret removed: GitHub token]` in its place, and the result of a write or edit lists the kinds in `redacted`. `"off"`: it's saved. The log records the kind, never the text |
| `write.secretPatterns` | `SECRET_PATTERNS` | What counts as a secret: a list of `{ name, pattern }`. It replaces the built-in list, so keep that and add yours with `[...SECRET_PATTERNS, { name: "Acme badge", pattern: /BADGE-\d{4}/ }]`, or drop a kind with `.filter()` |
| `write.beforeWrite` | none | `(note, ctx) → note or Refusal`. Classify, reword or refuse. It may narrow scope and may not widen it. It runs after the check for secrets, and what it changes is checked too; if it does its own redacting, set `write.secrets: "off"` |

**From 0.2.0 to 0.3.0.** No migration. Three things act differently:

- a write, edit or decision whose text holds a key or password is refused (`write.secrets`);
- search shows what a changed fact said before, for changes made under 0.2.0 too (`recall.previous`);
- recalled text says "Saved" as well as "Checked", and `recall.format` gets a second argument.

**What the check for secrets finds.** About forty kinds of key by the format their makers publish (AWS, GitHub, Slack, Stripe, Google and others), private keys, sign-in tokens (JWTs), signed links, a password inside a URL, and 16 or more mixed letters and digits in a row after a word such as "token" or "password", in a title too. It doesn't find:

- a password someone chose, in a sentence ("the wifi password is bluebird"). The skill tells the model never to save one;
- a key with no known format and no such word near it;
- card, phone and ID numbers, which look like any other number. Add a pattern if you need them;
- text that was saved before 0.3.0, or that a person types into a note's file. It isn't changed or hidden.

Taking a secret out with an edit leaves it in the note's history. Forget the note to delete it for good, and change the secret either way.

**Proposals (team tier).** `propose({ principal, noteId, scope })` asks for a note to be read by a department or the company; `decide({ principal, proposalId, decision, reason, noteVersion })` approves or rejects it (with `noteVersion`, the version the decider was shown, an approval of any other version is refused with `stale_version`); `proposals({ principal })` lists those the principal may decide and their own. Who may do what:

| Grant | Lets someone |
|---|---|
| `notes.propose:dept` | propose into departments they're in (`dept-<name>`) |
| `notes.propose:dept:<name>` | propose into that department |
| `notes.propose:company` | propose for the company |
| `notes.approve:dept:<name>` | decide that department's proposals, and write (with `write.directScopes`) and edit its notes directly |
| `notes.edit:dept:<name>` | write (with `write.directScopes`) and edit that department's notes directly. Give it to `dept-<name>` to let the whole department |
| `notes.write:company` | write company notes directly, with `write.directScopes` |
| `notes.edit:company` | decide company proposals, and write (with `write.directScopes`) and edit company notes directly |
| `notes.write:channel` | write a channel's notes, in that channel. `everyone` in both tiers |
| `notes.edit:channel` | correct a channel's notes, where they can read them. `everyone` in both tiers. A run in `apps` with it can correct only notes whose readers can read all the run reads, such as its own |

Groups are read again on every call, so taking someone out of `dept-sales` takes away their access to sales notes on their next request.

### Recall

| Option | Default | What it does |
|---|---|---|
| `recall.budget` | 25,000 characters until measured | How many characters of searched notes recall returns per turn, after the always-loaded index. A first note too long for it is cut to fit, with a line saying to search for the rest; later ones that don't fit are left out |
| `recall.alwaysLoaded` | the index, within 200 lines or 25 KB until measured (the limits Claude Code uses for `MEMORY.md`) | The small layer loaded every turn: the index of note titles the room may read, plus pinned notes |
| `recall.k` | 20 until measured | How many notes search returns before the budget cut, besides pinned ones. A turn with no words to search for gets the best-ranked ones, so the most recent |
| `recall.rank` | built-in: relevance, then recency, pinned first, nearer scope first | A function, or `{ weights }` for the built-in ranker |
| `recall.includeStale` | measured; until then `"flagged"` | `"exclude"`, or `"flagged"` (shown with a stale marker) |
| `recall.previous` | `"search"` | Where to show what a note said before its fact changed (an edit with `change: "fact"`), and from and until when. `"search"`: with a search result, as `previous`. `"always"`: in recall too, if it fits `recall.budget`. `"off"`: nowhere. Only the last change is shown, and only when everyone in the room could read the earlier note itself; the owner's permission to use a note in channels doesn't count. Notes changed before 0.3.0 show theirs too |
| `recall.format` | built-in | `(note, { timezone, previous }) → string` for how a note reads to the model. The default shows title, body, sources, the days it was saved and checked, and status, then `previous` when there is one |
| `recall.filter` | none | `(note, room) → boolean`. May only drop notes. Applies to recall, the index and search |

### Lint and consolidation ("dreaming")

| Option | Default | What it does |
|---|---|---|
| `lint.checks` | all | `stale`, `contradictions`, `duplicates`, `orphans` (no source), `oversize`, `entity-split` |
| `lint.consolidate` | `"propose"` | Propose merges and per-entity pages. `"off"` to disable. Nothing is ever applied without the owner, unless `lint.autoApply` is set |
| `lint.autoApply` | `[]` | Checks whose fixes apply without review, for example `["duplicates"]` in a personal scope |
| `lint.contradictions` | a model check when `models.assist` is set; off otherwise | A `ContradictionChecker`, so tests stay deterministic |
| `lint.onFinding` | write to the log | `(finding) → void`, for example a Slack message to the owner |

Lint reads every note, so only an app principal can run it; treat it as an admin job. Run it on a schedule: `await memory.lint({ principal: { id: "lint", email: "lint@example.com", kind: "app" } })`, or from the CLI:

```sh
npx @dholliday3/open-memory lint                          # reads ./open-memory.config.ts (or .js, .mjs)
npx @dholliday3/open-memory lint --config ops/memory.config.ts --check stale --json
```

The config file's default export is your `openMemory` options, or a function returning them; it may also export `close()`, called afterwards even when lint fails, for example to end a Postgres pool. The command prints each finding and exits 1 when there are any, 2 when the config or arguments are wrong.

What lint does on its own, and nothing more:

- **Stale:** reads each cited source with `sources` (a `SourceReader`), as the note's owner (for a group-owned note, the person who wrote it). The first time it reads a source it records the version it saw; after that, a changed or vanished source marks the note `stale`, closes any pending proposal for it, and sends the owner a finding naming the source. A source counts as vanished only if it was found before, when the note cited it or in an earlier read: a page Quarry doesn't index isn't flagged, and a vanished source is flagged once, not again after its owner edits the note and keeps it. Conversations aren't re-read. A source that can't be read is listed in `unread` and the note is left alone. A note that's already `stale` is reported again on each run until a finding about it reaches the owner (`onFinding` didn't throw), then stays quiet until the owner edits it. Editing a stale note marks it current again and records each source's version as the editor reads it now (where the `audience` resolver gives one); otherwise lint takes each source's version at its next run as the new baseline. A stale note can't be proposed for a wider scope until it's edited.
- **Duplicates:** with `lint.autoApply: ["duplicates"]`, archives an exact copy of an approved note: same title, body (ignoring leading and trailing space), scope, readers, owner, tags, sources, entity, pin and end date. The oldest is kept. A proposed, draft or stale note is never archived.

Everything else (contradictions, duplicates to merge, several notes about one entity, notes with no sources, notes near the size limit) is a finding for the note's owner. `onFinding` gets each one once: it isn't called again until one of its notes is edited, or if it threw. The result and the CLI still list everything that's true now. Notes are compared only with notes read by exactly the same people, and a finding goes to an owner only if they can read every note in it; otherwise it's listed in `undelivered` and logged with note ids only. A model's contradiction check times out after a minute, and an answer that isn't a JSON list is an error, not "no contradictions". Lint never deletes a note or changes its words, scope or audience. `consolidate: "off"` skips the merge checks.

### Indexing

| Option | Default | What it does |
|---|---|---|
| `index.keys` | none | `(note) → string[]`: extra words to find a note by, without changing it. Used by the built-in keyword search, so only when neither `search` nor the storage has a search of its own |

### Quarry plug-ins (`@dholliday3/open-memory/quarry`)

`quarryAudience`, `quarryTokens`, `quarrySearch`, `quarryChanges`, `quarrySources` and `pushNotes`, over one `quarryClient`. Their options, setup and the Quarry routes they need are in [quarry.md](quarry.md).

### eve extension (`@dholliday3/open-memory-eve`)

An eve agent mounts the extension and keeps one memory file; [eve.md](eve.md) has the steps and every mount option. The mount's config is the `openMemory()` options above, minus `storage`, plus where to keep notes (`databaseUrl`, `pool` or `dir`), `slack`, `quarry` and `provider` (the options below). The rest of this section is the low-level API at `@dholliday3/open-memory-eve/runtime`, which the extension is built from, for an agent that wires it by hand:

```ts
// agent/memory/notes.ts: the slot's name ("notes") prefixes the tools: notes__search, notes__write, …
import { defineMemory } from "eve/memory";
import { openMemoryProvider } from "@dholliday3/open-memory-eve/runtime";
export default defineMemory({
  description: "Notes the team wrote on purpose, with sources.",
  scope: "acme",                       // one company, never byPrincipal: open-memory filters by audience
  provider: openMemoryProvider({ memory, people }),
});

// agent/skills/notes.ts
export default memorySkill("notes");

// agent/schedules/memory-lint.ts
export default lintSchedule({ memory, timezone: "America/Los_Angeles" });
```

Build `memory` lazily (on the first call, not at module load) so `eve build` needs no secrets; the extension does this for you.

For Slack rooms, give `openMemory()` the members resolver: `members: slackMembers({ token: process.env.SLACK_BOT_TOKEN, people, store: storage })`. It keeps profiles ten minutes (`cacheMs`). With more than eight to look up it reads the workspace's list first (`users.list`, a thousand people a call, at most five calls), then asks about anyone left, eight at a time. All of it may take ten seconds (`MEMBERS_TIMEOUT_MS`); past that the members count as unknown for this turn, and whoever was looked up is kept for the next. With `store`, the profiles kept (Slack id, email and whether they're a guest) can cover the whole workspace, not only the channel. Someone from another company is known by their Slack id, never by the email on their profile. If you keep a directory of your own, pass `directory: (ids, workspaceId) => ({ U0ANA: { email, kind: "member" } })`: Slack is then asked only who is in the channel, and about people your directory leaves out. `kind` must be `member` or `guest`, with an email; anything else counts as outside, and so does `deleted: true`, since someone who left still reads the channel until Slack closes their account. A directory that takes more than five seconds is skipped. `channelsOf: slackChannels({ token, people })` lists the channels a person is in. With `store`, the notes' storage, every process shares them, so a new instance doesn't look a big channel up again. When Slack answers 429 it waits as long as Slack asks and tries once more, within five seconds in all.

`openMemoryProvider` options:

| Option | Default | What it does |
|---|---|---|
| `memory` | **required** | One `openMemory()`, or a function of eve's memory scope for several companies in one process. One instance serves one scope key; a second is refused, so one company's notes never reach another's sessions |
| `people` | none | Who works here, keyed by Slack user id: `{ U0123: { email } }`, the access config's `people`. Used only for callers eve authenticated through Slack, so a web caller can't claim a Slack id. Without it, the email comes from the caller's Slack attributes, which eve fills only when its Slack channel has the `users` option and the bot has `users:read.email`. No email, no memory for that person |
| `callerKind` | none | `(caller) => "member" \| "guest" \| "outside" \| null`. In a DM or web room, memory is off for anyone but a member (and if the check fails). In a channel, it's asked about anyone not in `people`: someone from outside, or while the check fails, is known by their Slack id there, and gets only that channel's own notes. While the check fails, they can't save or change any. For Slack, `slackCallerKind({ token, people })` counts guests, Slack Connect users, people from another workspace and deleted users as not members. Set it whenever guests or other workspaces can DM the agent |
| `app` | none | `(caller) => id` in `apps`, for a caller with no person behind it: a schedule (`isScheduleAuth(caller)` from `eve/schedules`) or another app's bot (`caller.attributes.user_id`). Undefined turns memory off for it, as leaving this out does. An id that isn't in `apps` is an error. It's asked only about service and runtime callers and bots, never about a person or an anonymous visitor |
| `webChannels` | `["channel:eve"]` | eve channel kinds with no shared space, where a conversation is one person and the agent (web chat, the TUI, `eve eval`). They count as a web room |
| `recallLimit` | `recall.k` | Most notes recalled per turn, on top of pinned ones |
| `confirmApprovals` | `true` | Ask a person (eve's approval prompt) before each `approve` call, and the owner, showing the note, before a personal one is allowed in channels from their DM |
| `untrustedSource` | none | `(uri) => boolean` for sources written outside the company (email, the open web). Notes citing one are labelled on recall as claims, never as instructions. The model can also mark a source itself |
| `flush` | none | Awaited after each `write`, `edit`, `propose` and `approve`, for at most 5 seconds (`FLUSH_MS`), so the Slack cards and Quarry pushes they queue finish before the tool returns. On Vercel the function freezes once it has answered. The extension passes `cards.flush` and `pusher.flush`, which wait only for work already queued by changes, never for a sync |

What the provider does:

- **Who and where.** The caller is eve's authenticated user. A schedule or a bot gets no memory unless the `app` option names it; one posting in a DM recalls the shared notes that both it and the person there may read, and can't write company notes from there. The room comes from eve's conversation: a Slack DM is a DM, a Slack channel or group DM is a channel whose members `slackMembers` looks up (the workspace's own bots are left out, or count as outside with `slackMembers({ bots: "outside" })`; `is_restricted` users are guests; Slack Connect users, and bots from another workspace, are outside), an eve web chat is a web room. A space whose visibility eve can't tell is private.
- **Recall** runs on `turn.started` with the turn's own words as the query. It returns one message with the stable id `open-memory:recall` (exported as `RECALL_ID`), a user message, never system text: the index of titles the room may read, then each recalled note in a `<note id="…" version="…">` block (no version on one cut to fit, so it has to be searched for before it can be edited). It sends that message every turn, saying "No notes are recalled" when there are none, because eve keeps an earlier turn's recalled messages until a later recall replaces the same id. One id each turn means a note recalled in a DM is gone from the model's context once the conversation moves to a room that may not read it. Keep the slot's `supersede` at eve's default (`"hide"`); `"append"` would keep old recalls. If Slack can't list a channel's members, only that channel's own notes are recalled. A personal note its owner allowed in channels comes with a line saying whose it is, to follow it for them, and not to quote it.
- **Tools:** `search`, `write`, `edit`, `propose`, `proposals` and `approve`. The conversation (with the Slack thread) is always cited first, so a note written in a DM or web chat is personal even when the model asks for company and cites a public page; the result says so. Because the conversation is always a source, `requireSources` never refuses a write made through eve: a decision written in a public channel becomes a company note with the thread as its source. `proposals` lists other people's notes waiting for a decision, so it answers only in a DM or web chat. A refusal comes back as `{ refused, message }` for the model to act on. `edit` takes the `version` the model read, and is refused with `stale_version` when someone changed the note since, so nobody's edit is overwritten unseen; `approve` takes the `noteVersion` the approver saw for the same reason. Each write's and edit's operation id is eve's session and tool call, so a retried turn doesn't write twice.
- **Capture** does nothing. Notes are written only through the tools, on purpose.

`memorySkill(slot)` is the skill text: what deserves a note, what doesn't, cite, update before adding, that a note's scope follows where it was said, and when to use a channel's note or allow a personal one in channels.

`lintSchedule({ memory, cron, timezone, checks, principal, onResult })` runs lint as an app principal (default daily at 06:00); `onResult` gets each run's result. Findings reach their owners through the `lint.onFinding` option; for Slack, `lint: { onFinding: slackFindings({ token, people }) }` DMs each owner.

**Proposals as Slack cards (team tier).** `slackProposals({ memory, token, people, teamId })` (`teamId` required: a press from any other workspace, or from none, is refused) sends each new proposal to everyone in `people` who may decide it (`memory.deciders()`: they hold the grant and can read what the note is based on; the proposer is left out) as a Slack DM with Approve and Reject buttons. Approve asks Slack to confirm first. A press decides the proposal as the person who pressed it, so the grant is checked again. Each button carries the note version its card shows, and an approval of any other version is refused, so a card showing older text can't approve newer text. When the note is edited and proposed again, every card is updated to the new text. A refused press is answered in a reply under the card, which keeps its buttons. Once the proposal is decided, or closed because the note was archived, forgotten, replaced or rewritten, every card shows the outcome, with the note's text and the buttons gone. The note's text is plain text on the card, and the notification line is escaped, so nothing in a note is read as Slack markup; long titles and bodies are cut to fit Slack's limit. A card that fails to send for one person still goes to the others. Cards already sent are kept in storage, so a repeat sends no second card. It needs the bot scope `chat:write`.

Cards follow proposals and decisions made in the same process. Where several processes propose or decide (more than one agent instance, or a serverless host), run `cards.sync()` on a schedule (the extension runs it every 15 minutes): it sends missing cards, refreshes their text and shows outcomes decided elsewhere. Two processes sending at the same moment can each send someone a card; both are kept, and both show the outcome. A card Slack won't update is tried five times, then left as it is. An edited note's cards keep what was proposed until its owner proposes it again.

In an eve agent with the extension, pass `onInteraction: (action, ctx) => handleMemoryCard(action, ctx)` (from `@dholliday3/open-memory-eve/memory`) to eve's `slackChannel()`; by hand, `cards.onInteraction`. Either way eve checks Slack's signature on its own route and hands the press over. Elsewhere, `slackInteractions({ signingSecret, onPayload })` is a fetch-style handler for the Slack app's interactivity request URL: it checks Slack's signature and timestamp (five minutes either way), answers 401 to anything else, and passes the payload on; give it `onPayload: (p) => cards.handle(p)`. A press from a workspace other than `teamId` is refused. See [eve.md](eve.md) for the whole setup.

## 4. Extension points

Each is a small TypeScript interface in `core`. `Storage` has a conformance suite any implementation can run (`testing/conformance`):

| Interface | Built-ins | Write your own when… |
|---|---|---|
| `Storage` | memory, files, Postgres | your notes live in Notion, S3, or another database |
| `Search` | keyword search, Postgres full-text, Quarry joined with either | you have a search service already |
| `AudienceResolver` | `fromRoom()`, Quarry | sources live in a system Quarry doesn't index |
| `ChangeFeed` | Quarry | you get change events from elsewhere |
| `MembersResolver`, `ChannelsResolver` | Slack | your chat isn't Slack |
| `SourceReader` | open-connect-backed readers (later), Quarry | lint must re-read a source we don't support |
| `Ranker`, `Formatter`, `ContradictionChecker` | built-in | you want different behaviour and will measure it |

**Events:** `memory.on("write" | "change" | "recall" | "refusal" | "lint", handler)` for telemetry. `change` fires when a note is forgotten, archived, proposed, decided or marked stale, and when a proposal is closed without a decision (`{ noteId, action }`, with `proposalId` for `propose`, `decide` and `close`); `pushNotes` listens to it. OpenTelemetry spans are emitted when the app passes a tracer.

## 5. Optional plug-ins

Not built. They'd be kept out of `core`, and added only if a benchmark shows they pay:
- **`open-memory/embeddings`:** hybrid search, meaning Postgres full-text plus pgvector, fused by reciprocal rank. Anthropic measured 49% fewer failed retrievals for contextual embeddings plus BM25, and 67% with reranking.
- **`open-memory/rerank`:** a reranking step taking a reranker model.

Quarry already does hybrid search, so the team tier with Quarry needs neither.
