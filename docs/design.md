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
  - `scope`: `personal`, `department:<name>` or `company`;
  - `audience`: the tokens that may read it, for example `["user:alice"]`, `["group:dept:sales"]` or `["company"]`;
  - `owner`: the person or group who answers for it;
  - `sources`: what it came from, as URIs (a Slack thread, a document, a Linear issue), each with when it was cited;
  - `status`: `draft`, `proposed`, `approved`, `stale` or `archived`;
  - `checked_at`, `created_by`, `version`.
- **Principal:** who is asking (a person) and in what room (a DM, a channel and its members, a web session).
- **Groups:** the principal's groups, from the shared resolver (section 4).
- **Grant:** config that gives a capability (such as `notes.approve:dept:sales`) to groups.
- **Index:** a generated list of notes per scope, the way Karpathy's `index.md` works. It's what the agent reads first.
- **Log:** an append-only record of every write, proposal, approval, edit and lint finding.

## 3. Two tiers, one library

| | Small company (about 5–25 people) | Bigger company (about 50–200 people) |
|---|---|---|
| Scopes | personal and company | personal, department and company |
| Writes | the agent writes company notes directly, and people edit them | department and company notes are proposals that an owner approves |
| Storage | markdown files in a git repository | Postgres (with the same markdown body and front matter) |
| Search | the index plus grep or full-text search | Quarry, or Postgres full-text search |
| Audience of sources | from the room: a DM → personal, a private channel → its members, public → company | Quarry's ACLs for each cited document |
| Stale notes | a weekly lint re-reads the sources | Quarry's sync events flag them when a source changes, plus a nightly lint |
| Needs Quarry | no | recommended |

The tier is configuration (`tier: "small" | "team"`), not a different product. A small company can move to Postgres and Quarry later without rewriting its notes.

## 4. Permissions

open-memory and open-connect read **one access config**: the same `groups(principal)` resolver and the same grants format. One file then says both what the agent may do and what it may read and write.

```ts
groups: (p) => lookUpGroups(p),                 // e.g. ["dept:sales", "team:cx", "role:lead"]
grants: {
  "notes.write:personal":     ["everyone"],
  "notes.propose:dept":       ["everyone"],          // into your own department only
  "notes.approve:dept:sales": ["group:sales-leads"],
  "notes.edit:company":       ["group:ops"],
  "linear.write":             ["group:engineering"], // open-connect, same file
}
```

Groups come from config in a small company (like Dwight's `config/access.ts`), and from Slack user groups or the identity provider in a bigger one.

### Reading

- You can read a note if you hold at least one of its audience tokens. Quarry's ACL rule works the same way, so the two agree.
- Groups are resolved when the note is read, never copied onto it. Someone who leaves Sales loses access on their next request, and no note is rewritten.

### Writing: never widen an audience

- A note can be readable by group G only if **every source it cites is readable by all of G**.
- If one source is narrower (a private channel, a DM), the note drops to the narrowest scope that fits, ending at personal. open-memory works this out itself through the audience resolver, never from what the model claims.
- A source whose audience can't be determined counts as personal. This fails closed.
- With no document behind it, a claim cites the conversation it came from ("said by Alice in #pricing on 2026-12-16"), and that conversation's audience applies.

### Promoting

- Moving a note to a department or the company needs the right grant: `notes.approve:dept:<name>` or `notes.edit:company`.
- In the bigger tier the agent proposes and the owner approves, usually through a Slack card.
- An approval never overrides the audience rule. A note can't be promoted past what its sources allow.

### Recall follows the room

- **In a DM:** notes the person may read.
- **In a shared channel:** only notes that every member of the channel may read. This is Connie's R4.4 rule.
- **In a scheduled run:** notes the run's owner may read, limited to where its output goes.
- The agent never recalls with a "sees everything" identity of its own.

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

- **Memory provider:** a slot recalls, at the start of each turn, the notes the room may read, most relevant first, within a size limit taken from the model's context. eve puts recalled content in as user messages labelled with the slot, never as system instructions, so a note can't take over the agent.
- **Tools:** `notes__search`, `notes__write`, `notes__propose`, and `notes__approve` for people who hold the grant.
- **Skill:** a short instruction on what's worth a note (decisions and why, preferences, corrections, procedures, ownership), what isn't (anything a system of record holds), and to cite the source.
- **Schedule:** the lint routine, run as the notes' owners, with findings sent to them in Slack.

The core has no eve dependency, so other runtimes can use it through the same calls.

## 7. Operations

- **Write:** create or update a note in a scope the writer may write to, with its sources. The audience is computed, never taken from input.
- **Propose:** a draft aimed at a wider scope, waiting on an approver.
- **Approve or reject:** by someone with the grant. Rejecting keeps the draft in the proposer's personal scope.
- **Edit:** people edit notes directly, in files or through the API. Each edit is a version.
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
| Recall in a shared channel exposing one member's notes | Recall uses the whole room's audience |
| Untraceable changes | Every write, approval, edit and lint finding goes to the log, with who and why |

## 9. Data model (Postgres tier)

| Table | Columns |
|---|---|
| `notes` | id, scope, title, body (markdown), audience tokens, owner, status, checked at, version, created by |
| `note_versions` | note id, version, body, front matter, edited by, edited at |
| `note_sources` | note id, source URI, audience at citation, cited at, last seen version |
| `proposals` | note id, target scope, proposed by, decided by, decision, decided at |
| `log` | time, principal, action, note id, detail |

In the file tier, the same data is a git repository: one markdown file per note with its front matter, the index generated per scope, the log as an append-only file, and versions as git history.

## 10. Not doing

- **Copying systems of record into memory.** That's Quarry's job.
- **Auto-extracting memories from every message.** The agent writes notes on purpose, by the skill, with sources.
- **A vector database of our own.** Use Quarry's search, or Postgres full-text search.
- **A wiki editor.** People edit files (git, Obsidian) in the small tier, and use the API or a simple page in the bigger tier.

## 11. Prior art

- **Connie (`eve-internal-agent`):**
  - R1, the audience recorded per read;
  - R4.4, the room's audience in shared channels;
  - R12, memory tiers;
  - T33, the dream routine that prunes and merges memory.
- **Karpathy's LLM wiki:** raw sources, the compiled wiki, the index, the log, lint.
- **eve's memory slots:** scope, recall, tools, capture.
- **Letta's filesystem benchmark:** files plus search are a strong baseline.
