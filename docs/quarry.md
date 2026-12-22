# Quarry plug-ins (`@dholliday3/open-memory/quarry`)

With Quarry, the team tier gets three things it can't work out alone:

- **Who may read a cited document.** A note citing a Drive file, a Slack thread or a GitHub issue gets that document's audience from Quarry's ACL, as the writer sees it (`quarryAudience`). When the writer reads the document only through a token they hold today (a Slack channel, a Drive group), that token is checked again at every read, theirs too. Until Quarry has `GET /v1/me/acl` (or while it fails), Quarry can't say which token that is, so the writer keeps reading the note as of the day it was written, as with any source whose readers are unknown. Set `tokens: quarryTokens(client)` whenever you use `quarryAudience`: without it open-memory can't tell who holds those tokens, and writes citing group-shared documents are refused.
- **When a cited document changes.** Quarry's change feed marks the notes citing it stale (`quarryChanges`, `quarrySources`).
- **Search.** Notes are pushed into Quarry as documents of a push source, with their audience as the ACL, so Quarry's hybrid search finds them, filtered by the same rule (`pushNotes`, `quarrySearch`). `quarrySearch` asks the storage's own search too and joins the two by rank, so a note Quarry doesn't hold is still found.

## What works with Quarry today, and what waits on Quarry

| Plug-in | Quarry routes | Status |
|---|---|---|
| `pushNotes`, `quarrySearch` | `POST /v1/sources/{id}/documents`, `POST /v1/search` | Work with Quarry as it is |
| `quarryAudience`, `quarrySources` | `POST /v1/lookup` | Work with Quarry from the release after v0.1.0 (Quarry PR #32). Against an older Quarry every lookup fails, so every cited document is unknown and notes citing one stay personal |
| `quarryChanges` | `GET /v1/changes` | Works with Quarry from the release after v0.1.0. Against an older Quarry `pollChanges` reports the error in `feed.error` and marks nothing |
| `quarryTokens` | `GET /v1/me/acl` | Works with Quarry from the release after v0.1.0. Against an older Quarry people hold no Quarry tokens, which narrows notes based on group-shared documents to the writer |

All of them are checked against a local Quarry on SQLite (`packages/quarry/test/live-quarry.test.ts`).

Everything here fails closed: a Quarry outage, a missing route or a malformed answer makes notes narrower, never wider.

## Setup

```ts
import { openMemory } from "@dholliday3/open-memory";
import { postgres } from "@dholliday3/open-memory/pg";
import pg from "pg";
import {
  pushNotes, quarryAudience, quarryChanges, quarryClient, quarrySearch, quarrySources, quarryTokens,
} from "@dholliday3/open-memory/quarry";

const client = quarryClient({
  url: process.env.QUARRY_URL!,
  token: process.env.QUARRY_SERVICE_TOKEN!,        // a service token
  connectorToken: process.env.QUARRY_MEMORY_TOKEN, // a connector token for the `memory` push source
});
const storage = postgres(new pg.Pool({ connectionString: process.env.DATABASE_URL }));

const memory = openMemory({
  tier: "team",
  storage,
  people: access.people,                // the agent's access config
  departments: ["sales", "support"],
  audience: quarryAudience(client, { companyDomains: ["example.com"], people: access.people }),
  tokens: quarryTokens(client),
  // Only with pushNotes below. Searches Quarry and the storage, and joins the results.
  search: quarrySearch(client, { storage }),
  changes: quarryChanges(client),
  sources: quarrySources(client),
});

const pusher = pushNotes(memory, client, { sourceId: process.env.QUARRY_MEMORY_SOURCE_ID!, people: access.people });
await pusher.sync();                    // on start, then on a schedule (hourly is plenty)
// and on a schedule, as an app principal:
await memory.pollChanges({ principal: { id: "schedule", email: "triage-bot@example.com", kind: "app" } });
```

In Quarry, once:

```sh
curl -s $QUARRY_URL/v1/sources -H "Authorization: Bearer $QUARRY_ADMIN_TOKEN" \
  -d '{"kind": "push", "name": "memory", "config": {}}'          # note its id
curl -s $QUARRY_URL/v1/tokens -H "Authorization: Bearer $QUARRY_ADMIN_TOKEN" \
  -d '{"kind": "connector", "source_id": "<id>", "label": "open-memory"}'
curl -s $QUARRY_URL/v1/tokens -H "Authorization: Bearer $QUARRY_ADMIN_TOKEN" \
  -d '{"kind": "service", "label": "triage-bot"}'
```

The push source must be named `memory`: a connector token may only report members of `group:<its source's name>:…`, and notes use `group:memory:…`.

### Options

| Option | Default | What it does |
|---|---|---|
| `quarryClient({ url, token, connectorToken?, timeoutMs?, fetch? })` | 5 s timeout | Every call has the timeout and throws `QuarryError` on anything but a well-formed answer |
| `quarryAudience(client, { companyDomains, people })` | none | What was said in the current room gets the room's audience. Every other source is looked up in Quarry as the writer. `domain:<d>` for a listed domain means every company member (`public`), so `companyDomains` needs `people` too, and it throws on start if any person there has an email outside the listed domains (a member outside them couldn't read the document, but would read the note). Leave a domain out if guests or contractors get company emails. Quarry not answering, a document Quarry doesn't index, or one the writer can't read: unknown, so the note stays personal. It never guesses from the room |
| `quarryTokens(client, { ttlMs })` | a minute | For the core `tokens` option: the ACL tokens each person holds in Quarry (`group:slack:C0123`, `domain:acme.com`), so a person can be counted as a reader of a group-shared document. `public` and `group:memory:` are never taken from Quarry |
| `quarrySearch(client, { storage, source })` | source `memory` | Searches Quarry as the person asking, and `storage` (the one given to `openMemory()`; it needs a `search` of its own) on every query, and joins the two by reciprocal rank. Quarry alone would miss a note whose push hasn't landed, one only an `all:` token reads, and one past its 50 results. While either fails, the other answers. Every hit is checked against the room again |
| `quarryChanges(client, { pageSize })` | 500 | The change feed behind `memory.pollChanges()` and lint's stale check |
| `quarrySources(client)` | none | Lint re-reads a cited document as the note's owner: its Quarry version, or missing when it's gone, they lost access or Quarry never indexed it. Lint counts missing only for a document that was found before, so citing a page outside Quarry is fine |
| `pushNotes(memory, client, { sourceId, people, batch })` | batch 100 | Pushes every change as it happens; `sync()` sends the full state (groups, notes, then `retain`) |

### How notes look in Quarry

- Each live approved, proposed or stale note is one document: `external_id` is the note id, `url` is `open-memory://notes/<id>`, `acl` is the note's audience.
- Quarry's ACL is any-of, so an `all:` token (someone who reads the note only while they're in a group) is left out of the pushed ACL. That person still finds the note through open-memory, because `quarrySearch` searches the storage too, but not through Quarry's own search. A note whose ACL would be empty is deleted from Quarry rather than pushed.
- A company note's `public` goes to Quarry as `group:memory:everyone`, whose members `sync()` pushes from `people`. So only people in the access config find company notes in Quarry; a service token with no person behind it never does.
- A forgotten, archived or superseded note is deleted from Quarry. A push that fails is tried again with the next change, and the next `sync()` catches up whatever is left.
- `sync()` sends every group it has ever pushed, and every `group:memory:` group a note is shared with, so a group whose last member left is sent empty rather than keeping its old members in Quarry. It always ends with `retain`, even when a batch of notes failed (it then throws, naming how many). A note that changed while the sync ran (forgotten, replaced or archived by another instance) is sent again as it is now, and `retain` keeps only what is a note at the end, so a sync never puts back a removed note or an older, wider audience. `flush()` waits only for pushes of changes, never for a sync.
- A note that expires (`invalidAt`) sends no event, so it leaves Quarry at the next `sync()`.
- Notes citing untrusted sources lose that label in Quarry's own search results. Through open-memory's recall the label stays.

## The Quarry routes open-memory uses

Quarry's [API reference](https://github.com/dholliday3/quarry/blob/main/docs/api.md) is the contract. What open-memory relies on:

- **`POST /v1/lookup`** (service token, `X-Quarry-Principal`): each URI's ACL and version as one person sees it, `found: false` alike for a missing document and one they may not read. `quarryAudience` calls it as a note cites a document and records the version as the note's `seen`; `quarrySources` calls it in lint.
- **`GET /v1/changes?cursor=&limit=`** (service token): URIs that changed since a cursor, oldest first, each answered with its state **now** (current version, or `removed`), however old the entry. open-memory compares that version with the `seen` a note recorded, and uses `updated_at` only when no version was recorded: Quarry dates an entry when it wrote it, rounded up to a second, so a time can't say reliably whether a change came before or after a note.
- **An expired cursor** (`410`, code `cursor_expired`): the log no longer holds everything after it, because entries past `changes.keep_days` were deleted or the database was restored. open-memory drops the cursor, reads again from the start of what Quarry keeps, and, with `sources` set, re-reads every cited source through `/v1/lookup`, since changes in the gap are gone. `feed.restarted` in the poll's result says it happened. Poll more often than `changes.keep_days` (30 days by default) and this only follows a restore.
- **`GET /v1/me/acl`** (service token, `X-Quarry-Principal`): the tokens a person holds.

### Already in Quarry

- The push source accepts `group:memory:…` members and ACLs, and `retain` with every note id. Confirmed against a local Quarry.
- `POST /v1/search` with `"sources": ["memory"]` answers 400 ("no source with the id, name or kind") when the person can read nothing in that source. The client reads that as no results.

## Checking against a real Quarry

```sh
# in the Quarry repo
go build -o /tmp/quarry ./cmd/quarry
QUARRY_DATABASE_URL=sqlite:///tmp/quarry.db QUARRY_ADMIN_TOKEN=local_admin_token_for_open_memory_check /tmp/quarry serve

# in this repo
OPEN_MEMORY_QUARRY_URL=http://127.0.0.1:7700 \
OPEN_MEMORY_QUARRY_ADMIN_TOKEN=local_admin_token_for_open_memory_check \
pnpm vitest run packages/quarry/test/live-quarry.test.ts
```

It makes the `memory` push source and tokens, writes a personal note and a company note, and checks that Quarry finds the personal note only for its writer, the company note for every person in `people` and neither for anyone else, that recall through `quarrySearch` agrees, and that a forgotten note leaves Quarry. A second test pushes a document to a `wiki` push source, checks `/v1/lookup` and `/v1/me/acl` answer as the client expects, cites the document in a note (which records its version), changes it and sees the note marked stale, then hands the feed a cursor Quarry answers `410 cursor_expired` and checks that the poll starts again rather than failing.
