# open-memory design

How open-memory works and why. [PLAN.md](../PLAN.md) says what gets built in what order.

## 1. The position

**Memory is not truth.** What is true lives in systems of record: Linear, the CRM, the database, the docs. An agent should read those live, through Quarry or a vendor's MCP server, because a copy goes stale the moment it's made.

**Memory is what the agent learns from working with people** that no system of record holds:
- decisions and the reason behind them ("we priced it this way because…");
- preferences and corrections ("Sam wants the summary first");
- procedures ("how we run the month-end close");
- who owns what, and who to ask.

open-memory keeps that as **notes**: markdown pages the agent writes and people can read and fix, each with its sources and an audience. It doesn't silently pull "memories" out of every conversation.

### Why notes, not a memory store

- **Files and search work.** In Letta's own test (August 2025), an agent with plain files and grep scored 74.0% on the LoCoMo benchmark, against 68.5% for Mem0's best graph setup. Models are trained heavily on file work. The benchmark has limits: Mem0 now claims 92.5%, nobody reran the comparison, and LoCoMo doesn't test facts that change. But the direction is clear, and Anthropic (Claude Code, Managed Agents) and eve both chose document-based memory.
- **Notes can be inspected.** Auto-extracted memory fails quietly: a wrong fact compounds, a prompt injection gets saved and replayed, private context leaks into shared memory, and nobody can see what the agent believes. A note has an owner, sources and a history, and anyone allowed can open it and fix it.
- **Governance is the unsolved problem, not storage.** Products that share memory across a team have been criticised for having no way to correct a wrong fact once it spreads (Tencent's Team Memory, for example). open-memory treats audience, review and correction as the core of the design.

The shape is Karpathy's LLM wiki: sources come in, the agent compiles notes, an index lists them, a log records changes, and a lint pass finds contradictions and stale pages. open-memory adds what a company needs on top: scopes, audiences, permissions and review.

## 2. Concepts

- **Note:** one markdown page with front matter:
  - `id` and `title`;
  - `scope`: `personal`, `channel:<room id>`, `department:<name>` or `company`;
  - `audience`: the tokens that may read it (section 4), for example `["user:alice@acme.com"]`, `["group:memory:dept-sales"]` or `["public"]`;
  - `owner`: the person or group who answers for it;
  - `sources`: what it came from, as URIs (a Slack thread, a document, a Linear issue). Each has when it was cited and an optional short `excerpt` of the evidence. That's "evidence before belief": the note keeps what it was based on;
  - `entity` and `tags`: what the note is about, such as a customer, a process or a person. One page per entity, so lint can merge and split by it;
  - `valid_from` and, once replaced, `invalid_at` plus `superseded_by`. A changed fact is invalidated, not overwritten, so "what did we believe on 1 March?" still has an answer;
  - `status`: `draft`, `proposed`, `approved`, `stale` or `archived`;
  - `pinned`: always loaded for its audience, within the always-loaded budget;
  - `in_channels`: on a personal note, its owner lets the agent use it in channels (section 4, "Personal notes in channels");
  - `checked_at`, `created_by`, `version`.
- **Principal:** who is asking, and in what room (a DM, a channel and its members, a web session, a scheduled run). It's a person, or a run with no person behind it that the app has named (section 4, "Runs with no person").
- **Groups:** the principal's groups, from the shared resolver (section 4).
- **Grant:** config that gives a capability (such as `notes.approve:dept:sales`) to groups.
- **Index:** a generated list of notes per scope, the way Karpathy's `index.md` works. It's what the agent reads first.
- **Log:** an append-only record of every write, proposal, approval, edit and lint finding.

## 3. Two tiers, one library

| | Small company (about 5–25 people) | Bigger company (about 50–200 people) |
|---|---|---|
| Scopes | personal, channel and company | personal, channel, department and company |
| Writes | the agent writes company notes directly, and people edit them | department and company notes are proposals that an owner approves |
| Storage | markdown files in a git repository | Postgres (with the same markdown body and front matter) |
| Search | the index plus grep or full-text search | Quarry, or Postgres full-text search |
| Audience of sources | from the room: a DM → personal, a private channel → its members, public → company | Quarry's ACLs for each cited document |
| Stale notes | a daily lint re-reads the sources | Quarry's change feed flags them when a source changes, plus a daily lint |
| Needs Quarry | no | recommended |

The tier is configuration (`tier: "small" | "team"`), not a different product. A small company can move to Postgres and Quarry later without rewriting its notes.

## 4. Permissions

open-memory and open-connect read **one access config**, in the shape an eve agent's `config/access.ts` already uses: people with their groups, and grants from a capability to group names. One file then says both what the agent may do and what it may read and write.

```ts
people: {
  U0ANA: { name: "Ana", email: "ana@example.com", groups: ["admins", "dept-eng"] },
},
grants: {
  "notes.write:personal":     ["everyone"],
  "notes.propose:dept":       ["everyone"],      // into your own departments only
  "notes.approve:dept:sales": ["sales-leads"],
  "notes.edit:company":       ["ops"],
  shell:                      ["admins"],        // the agent's own grants, same file
}
```

- **Grants name groups bare,** as the access config does. `everyone` is a reserved group that every signed-in member of the company holds. Guests and outside users don't hold it.
- **A department is a group named `dept-<name>`.** "Your own department" means a `dept-` group you hold.
- **`people` is the small tier's groups resolver.** A bigger company swaps in a resolver over Slack user groups or the identity provider, and the grants stay the same.
- **Every person needs a stable email,** because Quarry names people by email. An access config's `people` may have no email field yet, so add one.

### Two vocabularies

Grants and audiences use different words on purpose:
- **Grants** say who may *do* something, in group names (`sales-leads`).
- **Audiences** say who may *read* a note, in Quarry's ACL tokens. A note pushed into Quarry is then filtered by the same rule as every other document.

| Audience token | Held by |
|---|---|
| `user:<email>` | that person |
| `group:memory:<group>` | members of an access-config group, for example `group:memory:dept-sales` |
| `group:<source>:<id>` | members a Quarry source reports, for example a private Slack channel |
| `channel:<room id>` | whoever can read that channel now: the people in it, guests included, and for a public channel every company member. open-memory's own token; it's never sent to Quarry |
| `public` | every member of the company (`everyone`). Never guests or outside users |
| `all:[<token>, <token>, …]` | whoever holds every token listed, for example `all:["group:memory:sales","user:ben@acme.com"]`: Ben, while he is in Sales. open-memory writes these itself when it narrows a note (below); the list is two or more plain tokens, normalized and sorted |

A principal holds:
- `user:<their email>`;
- `group:memory:<g>` for each group they're in;
- `public` if they hold `everyone`;
- in the team tier, also the tokens Quarry expands them to;
- `channel:<id>` for the channel they're speaking in, and, alone with the agent, for each channel `channelsOf` says they're in now.

Quarry's push API lets a connector token manage only the members of `group:<its source's name>:…`. That's why access-config groups use the `memory` namespace: open-memory pushes notes as a Quarry source named `memory`.

### Reading

- You can read a note if you hold at least one of its audience tokens, and for an `all:` token every token it lists. Quarry's ACL rule works the same way for plain tokens; it has no `all:`, so those don't go to Quarry (see [quarry.md](quarry.md)).
- Groups are resolved when the note is read, never copied onto it. Someone who leaves Sales loses access on their next request, and no note is rewritten. When a note is narrowed to the people of a room who can also read a group's document, each of them, the writer included, gets an `all:` token naming them and the group, not their user token alone, so the group is still checked at read time. A note written in your own DM from a Sales document is yours only while you're in Sales. For the same reason an edit can't bring a group's document into a note whose readers don't need the group. The one group that is still copied is company membership (`public`): leaving the company ends access through offboarding.
- An `all:` token that doesn't parse is held by nobody.
- **A channel's membership is looked up, never copied.** Joining a private channel gives someone its notes, earlier ones included, as Slack gives them its history. Leaving takes them away on the next request, from the note's writer too. If nobody can say which channels a person is in, their DM shows no channel notes.

### Writing: never widen an audience

- A note can be readable by group G only if **every source it cites is readable by all of G**.
- If one source is narrower (a private channel, a DM), the note drops to the narrowest scope that fits, ending at personal. open-memory works this out itself through the audience resolver, never from what the model claims.
- A source whose audience can't be determined counts as personal. This fails closed.
- With no document behind it, a claim cites the conversation it came from ("said by Alice in #pricing on 2026-12-16"), and that conversation's audience applies. For a private channel that's the channel itself (`channel:<id>`), not a list of who was in it that day.
- **What was said in the room always counts as a source.** A note written in a DM is personal, even when it also cites a public document. A note can be a company note only when it's written where the whole company could read the conversation (a public channel) and every cited source is public.
- **Narrowing lands on the channel first, then the writer.** A company or department note written in a private channel becomes that channel's note, if everyone there could read what it's based on. If not, or outside a channel, it becomes personal, read by those who could read everything. The result says `narrowedFrom`.
- **A channel's note is written in that channel,** and anyone who may write there may correct it. When it also cites a document, its readers must be able to read that too: a guest in the channel doesn't get a note based on a company document.
- **An edit doesn't shed what the note rests on.** A changed fact that keeps the old title or text keeps the old sources too, next to its own.
- **What a personal note says in a channel counts as said there.** Editing your own note in a private channel ties it to that channel, so its words can't later be proposed to people who weren't there.
- **The writer must be able to read what they cite.** Otherwise the write is refused (`audience_too_wide`).
- **Edits never narrow a note silently.** A correction (`change: "fix"`) or a changed fact (`change: "fact"`) must come from somewhere every current reader could read, or it's refused with `audience_too_wide`. A changed fact is a new note with exactly the old note's audience, so the old fact never disappears for some readers while the new one stays hidden from them. Edits and archives are also refused (`not_found`) from a room that can't read the note, because the result goes back into that conversation.
- **A room's guests stay guests.** When a room marks someone as a guest or outside member, they hold only their `user:` token for that request, even if the groups resolver would call them a company member.
- **Repeated operations are scoped and re-checked.** An `operationId` is keyed by who acts, for whom and which operation. Reusing it for a different request is refused (`bad_request`). A replay returns the earlier note only if it still exists and the room may read it, otherwise `not_found`; a forgotten note never comes back.
- **Forget takes older versions too.** Forgetting a note deletes the notes it replaced that the caller may also change.
- **Only company members hold group tokens.** A principal who doesn't hold `everyone` holds only their own `user:` token, so every holder of a `group:memory:` token also holds `public`. An agent or app acting for someone carries that person's email and holds exactly what they hold. A `beforeWrite` hook can't move a note's scope or audience during an edit; the attempt is ignored and logged.

### Promoting

- Moving a note to a department or the company needs the right grant: `notes.approve:dept:<name>` or `notes.edit:company`.
- In the bigger tier the agent proposes and the owner approves, usually through a Slack card.
- An approval never overrides the audience rule. A note can't be promoted past what its sources allow.

### Recall follows the room

- **In a DM:** notes the person may read.
- **In a shared channel:** that channel's notes, and others that every member of the channel may read. This is Connie's R4.4 rule. A public channel also counts a company member with no groups as a reader, because anyone in the company can open its history, so personal and department notes are never recalled there. A channel whose members are unknown, or listed as none, recalls only its own notes that rest on nothing but what was said there, since whoever is in it can read those. Another channel's notes never show, even when the same people are in both. The one exception for personal notes is below.
- `recall.filter` applies to everything a room is shown: recalled notes, the index and search.
- **In a scheduled run:** notes the run's owner may read, limited to where its output goes.
- The agent never recalls with a "sees everything" identity of its own.
- **What code can't check.** In your DM the agent may be shown a private channel's note. If it repeats that in a new note without citing it, the new note looks like your own words. Whoever approves a proposal, and the button for channels, show the text for that reason.

### Personal notes in channels

Everyone in a channel can read the agent's reply, so a personal note stays out of channels by default. But "explain things simply to me" is no use if it only works in a DM. So its owner can allow one note at a time (`inChannels`). It's then used in a channel only when all of these hold:

1. the owner allowed that text. No one else, no hook and no source can. An existing note can be allowed only while the owner is alone with the agent; through eve, they press a button there that shows them the note. Changing the title or text takes the permission away until they give it again;
2. the owner is the one asking. It's never loaded for anyone else's question;
3. everyone in the channel is a company member. With a guest, someone from outside or an unknown member there, it's left out;
4. everyone in the channel could read what the note is based on, its owner's own words in their DM aside. A note resting on a private document or another private channel stays out, allowed or not.

A new note written with permission in a channel needs no button: it rests on what that channel heard.

The model is told whose note it is, to follow it for that person, and not to quote it. That last part is an instruction to a model, not a guarantee: the owner accepts that what the note says could show in a reply, and the button says so. That's why it's off by default, per note, and never inferred from what a note says.

### Runs with no person

A weekly tidy or another app's alert has nobody to take permissions from. Recalling as "the agent" would mean reading everything, so such a run gets nothing until the app names it in `apps`, with:

- `reads`: the company, or departments by name. Never people's own notes, and other channels' notes can't be listed;
- `can`: what it may change, as grants. Nothing by default. It can't keep personal notes or decide proposals;
- `owner`: the person who answers for what it writes.

It's a reader like any other. Where it posts still limits it: in a channel it recalls what everyone there may read, plus that channel's notes, and with someone from outside there, no company notes. What it writes can be read only by people who can read everything the run can, so a run that reads Sales can't write a company note, in a channel or out of one, and a digest written in a private channel isn't read by a guest who joins it. The same goes for a private channel it posts in: having read that channel's notes, it can't write or edit a company note from there, nor correct a channel note that people who read less than it does can see. A run the app didn't name, or named by a typo, recalls nothing.

## 5. Interfaces

The core owns notes, front matter, write, propose, approve, edit, lint, the index and the log. It asks four questions of whatever is plugged in:

| Interface | Default (small tier) | Quarry (bigger tier) |
|---|---|---|
| `storage`: keep notes, versions and the log | files in a git repository | Postgres |
| `audienceOf(sources)`: who may read these sources? | from the room type; unknown sources count as personal | Quarry's ACLs for each document, intersected |
| `search(query, principal)` | index plus grep, or Postgres full-text search | Quarry search over notes and sources together |
| `changes()`: which cited sources changed? | none; the lint routine re-reads sources on a schedule | Quarry's sync events |

In the other direction, Quarry indexes notes as an ordinary source through its push-source API, so a Quarry search can find notes next to documents.

**`audienceOf` is the security-critical call.** In the bigger tier it must always be Quarry's answer. If Quarry can't answer, the note stays personal. The default resolver is never silently used in its place.

## 6. Plugging into eve

Read eve's own docs first: `node_modules/eve/docs/memory/index.mdx` and `custom-provider.md`. The facts below are from eve 1.16.0, the version pinned here.

**What eve gives a memory provider:**
- `recall["turn.started"]`, which returns messages eve puts in as user messages labelled with the slot, never as system instructions. eve recalls again when the session's caller changes.
- `tools()`, which returns tools named `<slot>__<tool>`, bound to the scope eve resolved for that turn and caller.
- `capture["turn.completed"]` and `capture["compaction.requested"]`.
- A context with `memory.scope.key` (an opaque digest), `memory.scope.value`, `session` (including `session.auth.current`, the trusted caller), `operationId` (an idempotency key), and `abortSignal`. `tools()` also gets the channel.

**How open-memory uses it:**
- **Scope.** eve requires a provider to keep every read and write inside `memory.scope.key`. open-memory's scope is the company (one constant value per tenant), not `byPrincipal`, for two reasons:
  - a company note must be readable across people;
  - `byPrincipal` turns memory off for schedules. A schedule is one of `apps`, which the `provider.app` option names from the caller eve authenticated.

  Inside that partition, open-memory filters by audience, using the caller from `session.auth.current`. It never uses anything the model said.
- **Room.** The caller comes from `session.auth.current`. The conversation and its members come from the channel. The members come from a `members(room)` resolver, which for Slack calls `conversations.members` with the bot's token.
  - The people in it can come from the app's own directory (`slack.directory`), so a big channel doesn't need Slack's answer about each of them. Which channels a person is in (`channelsOf`) comes from Slack's `users.conversations`.
  - Guests and outside users (Slack Connect) in a room hold only their `user:` token and that channel's, so company notes are never recalled where they can see them.
  - If the recall context doesn't carry the channel, recall falls back to the caller's personal notes. Check eve's `SessionContext` type in `node_modules` before building.
- **Recall:**
  - Notes the room may read, most relevant first, within a budget taken from the model's context window.
  - Everything goes in as one message, always under the same `id`: the index, then each note with its id and version. eve keeps a message until a later one replaces its id, so with an id per note, one recalled in a DM would stay in the model's context after the conversation moved to a room that may not read it. eve's default `supersede: "hide"` does the replacing.
- **Tools:** `notes__search`, `notes__write`, `notes__edit`, `notes__propose`, `notes__proposals` and `notes__approve`. An edit names the version the model read and an approval the one the approver saw, so neither acts on text nobody looked at. Writes and edits use `operationId` as an idempotency key, because eve may retry a step.
- **Capture:** does nothing. open-memory never extracts memories from transcripts (section 11).
- **Skill:** a short instruction on what's worth a note (decisions and why, preferences, corrections, procedures, ownership), what isn't (anything a system of record holds), and to always cite the source.
- **Schedule:** the lint routine, run as the notes' owners, with findings sent to them in Slack.

The core has no eve dependency, so other runtimes can use it through the same calls.

## 7. Operations

- **Write:** create or update a note in a scope the writer may write to, with its sources. The audience is computed, never taken from input.
- **Secrets:** before anything is saved, its text is checked for keys, tokens and passwords, and refused if it holds one (`write.secrets`). It's code, not the model's judgement.
- **Dates:** the write and edit tools tell the model today's date and to write real ones, since eve doesn't give it the date and "next Friday" means nothing a month later.
- **Propose:** a draft aimed at a wider scope, waiting on an approver. It stays readable by its current audience while it waits.
- **Approve or reject:** by someone with the grant. Rejecting keeps the draft in the proposer's personal scope. The proposer may reject (withdraw) their own proposal. A note edited after it was proposed must be proposed again (`stale_version`).
- **How far a note can go:** each note records its `origin`, who could read the conversation it was written and edited in. Proposing and approving re-check every source now, together with the origin, and refuse a scope that someone in it couldn't read (`audience_too_wide`). The approver must be able to read them too. An edit made in the editor's own DM adds no limit. One exception, the owner's own words: a personal note written in its owner's DM, citing only that DM and documents, counts the DM as the owner's to share. Once approved, a note's origin becomes what its evidence allows, so a department note citing a public document can later go company-wide, while own words shared with a department stay there. A department note can only be proposed for the company, never moved to another department. What the agent said in that DM can include things the owner could read and others can't, so the approver is the check there. A note with no recorded origin can't be promoted.
- **Edit:** people edit notes directly, in files or through the API. Each edit is a version. When a fact changes, rather than a typo being fixed, the old note gets `invalid_at` and `superseded_by` and the new note links back. Nothing true at some point is lost. Search shows what the note said before and until when, to a room that could read the earlier note too: its own audience is checked again, since the new note may have been shared more widely since.
- **Lint:**
  - re-check each note against its sources;
  - mark it `stale` when a source changed or vanished;
  - flag contradictions between notes;
  - merge duplicates;
  - list notes with no sources.

  Every finding goes to the note's owner. Lint never deletes; it proposes.
- **Archive:** a note stops being recalled but stays in history.
- **Forget:** a person can delete their own personal notes. Removing department and company notes needs the edit grant, and is logged.

## 8. Security

| Threat | Answer |
|---|---|
| Private context leaking into shared notes | The audience is computed from sources and never widened; refusal tests cover DMs and private channels |
| The model claiming a wider audience | Audience is never an input; it's computed through `audienceOf` |
| A prompt injection saved as a note, then replayed | Recall arrives as user messages, never system instructions. Notes from untrusted sources (outside senders, other apps, web pages) are marked so, and recall labels them |
| A wrong fact spreading | Wider scopes need approval; lint flags notes whose sources changed; every note has an owner who gets the findings |
| Someone keeping access after changing teams | Groups are resolved at read time |
| Recall in a shared channel exposing one member's notes | Recall uses the whole room's audience. A personal note shows only when its owner allowed that note, is the one asking, and only company members are there |
| Someone keeping a private channel's notes after leaving it | `channel:` tokens are checked against who is in the channel now, for the writer too |
| A schedule or bot reading everything | It reads nothing until the app lists it in `apps` with what it reads, and never people's own notes |
| Guests or outside users (Slack Connect) in a channel | They hold only their `user:` token and that channel's, never `public`, so company and department notes aren't recalled there. Connie's `packages/identity/src/outsiders.ts` shows how to tell who is outside |
| A key or password pasted in a chat and saved for a whole room | A write that holds one is refused, whichever field it's in. The log names the kind, never the text |
| What a note said before it was changed and shared more widely | Shown only to a room that could read the earlier note itself |
| Untraceable changes | Every write, approval, edit and lint finding goes to the log, with who and why |

## 9. Data model (Postgres tier)

| Table | Columns |
|---|---|
| `notes` | id, scope, title, body (markdown), entity, tags, audience tokens, owner, status, pinned, valid from, invalid at, superseded by, checked at, version, created by, in channels |
| `note_versions` | note id, version, body, front matter, edited by, edited at |
| `note_sources` | note id, source URI, excerpt, audience at citation, cited at, last seen version |
| `proposals` | note id, target scope, proposed by, decided by, decision, decided at |
| `log` | time, principal, action, note id, detail |

In the file tier, the same data is a git repository: one markdown file per note with its front matter, the index generated per scope, the log as an append-only file, and versions kept beside the notes (and in git history when git is on).

## 10. Built on what works

Each choice below comes from a measured result elsewhere. [docs/evaluation.md](evaluation.md) says how we check that it holds for us.

| Learning | Source | What open-memory does |
|---|---|---|
| Keep the evidence; compressing history into extracted facts alone loses information | LongMemEval; Eywa ("evidence before belief") | Notes cite their sources and can keep a short excerpt. Lint re-reads the source rather than trusting the note |
| Fewer, well-organised pages beat many scattered ones. One page per entity raised one task from 72% to 100% | Anthropic, "The components of agent memory" | `entity` on each note; lint proposes merges and per-entity pages |
| The always-loaded layer must stay small, or adherence drops. Claude Code loads 200 lines or 25 KB of `MEMORY.md` | Anthropic | A small always-loaded index plus pinned notes, inside `recall.alwaysLoaded`; everything else is searched |
| A wiki plus search beats search alone (61% vs 53%) and saves tokens | Anthropic | Recall is the index plus search, not search alone |
| Offline reorganisation ("dreaming", sleep-time compute) fixes messy or wrong memory | Anthropic; Letta's sleep-time agents | The lint routine consolidates as well as checks, and proposes fixes to owners |
| Say what memory is for, not rigid rules; rigid rules can hurt strong models | Anthropic | The default skill is short and about purpose. Its wording is benchmarked like any default |
| Invalidate instead of overwriting, and keep validity windows | Zep / Graphiti's bitemporal edges | `valid_from`, `invalid_at` and `superseded_by` on notes |
| Check new memories against similar ones at write time (add, update, delete or nothing) | Mem0; MERIT's structured store with update-on-write did best | `write.dedupe: "update-on-write"` |
| Hybrid keyword and vector search, with context prefixes and reranking, cuts retrieval failures 49–67% | Anthropic, contextual retrieval | Quarry is already hybrid; `quarrySearch` joins it with the storage's own search. Embeddings and reranking without Quarry aren't built |
| Index extracted key facts with each item (+9.4% recall@k), and filter time-bound questions by a parsed time range (+11.3% recall) | LongMemEval | `index.keys`; real dates in notes and results; filtering by time isn't built |
| Keep model judgement out of the read path. Leaks in multi-user systems come from wrong judgement calls | Eywa; PiSAs | Retrieval and permission checks are deterministic code; models only assist writing and lint |
| Being recalled isn't being used: agents act on a correctly recalled value only 55% of the time, and stale memory causes confidently wrong actions | MERIT | Recall shows dates, sources and stale markers; the benchmarks measure use and stale-memory harm, not only recall |

## 11. Not doing

- **Copying systems of record into memory.** That's Quarry's job.
- **Auto-extracting memories from every message.** The agent writes notes on purpose, by the skill, with sources.
- **A vector database of our own.** Use Quarry's search, or Postgres full-text search.
- **A wiki editor.** People edit files (git, Obsidian) in the small tier, and use the API or a simple page in the bigger tier.

## 12. Prior art

- **An earlier internal eve agent** (paused 2026-12-15, not public):
  - **SPEC R1:** RBAC, with `checkAccess()` in `packages/policy` as the only place access is decided.
  - **SPEC R4.4:** Slack visibility. A read is allowed only when the asker could read that conversation in Slack, and each read gets an audience.
  - **SPEC R12:** memory as eve slots `user`, `team` and `org`, where writes need a role and each edit keeps the data class of what its session had read.
  - **SPEC R16:** something is written to the shared repo only when everyone in the company can see every source of its evidence. That's the never-widen rule.
  - **T33:** `packages/dream`, with observations, the memory tier with pruning, proposals and digests. It's the model for lint.
  - **`packages/identity`:** Slack user to email (`slack.ts`), audiences (`audience.ts`), and who is outside the workspace (`outsiders.ts`).
- **Karpathy's LLM wiki:** raw sources, the compiled wiki, the index, the log, and lint. <https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f>
- **eve's memory slots:** scope, recall, tools and capture (section 6).
- **Letta's filesystem benchmark:** files plus search are a strong baseline. <https://www.letta.com/blog/benchmarking-ai-agent-memory>
- **Mem0's later LoCoMo claim and the critique of the comparison:** <https://pub.towardsai.net/mem0-vs-zep-vs-letta-a-folder-of-text-files-shouldnt-beat-the-61k-star-memory-layer-9d7e65c5799c>
- **Governing shared memory:**
  - the Collaborative Memory paper <https://arxiv.org/html/2505.18279v1>;
  - Tencent Team Memory's correction gap <https://venturebeat.com/data/tencents-team-memory-shares-ai-agent-memory-across-a-team-with-no-governance-yet-for-when-its-wrong>.
