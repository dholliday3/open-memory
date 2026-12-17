# Quarry plug-ins (`@open-memory/quarry`)

With Quarry, the team tier gets three things it can't work out alone:

- **Who may read a cited document.** A note citing a Drive file, a Slack thread or a GitHub issue gets that document's audience from Quarry's ACL, as the writer sees it (`quarryAudience`). When the writer reads the document only through a token they hold today (a Slack channel, a Drive group), that token is checked again at every read, theirs too. Until Quarry has `GET /v1/me/acl` (or while it fails), Quarry can't say which token that is, so the writer keeps reading the note as of the day it was written, as with any source whose readers are unknown. Set `tokens: quarryTokens(client)` whenever you use `quarryAudience`: without it open-memory can't tell who holds those tokens, and writes citing group-shared documents are refused.
- **When a cited document changes.** Quarry's change feed marks the notes citing it stale (`quarryChanges`, `quarrySources`).
- **Search.** Notes are pushed into Quarry as documents of a push source, with their audience as the ACL, so Quarry's hybrid search finds them, filtered by the same rule (`pushNotes`, `quarrySearch`).

## What works with Quarry today, and what waits on Quarry

| Plug-in | Quarry routes | Status |
|---|---|---|
| `pushNotes`, `quarrySearch` | `POST /v1/sources/{id}/documents`, `POST /v1/search` | Work with Quarry as it is. Checked against a local Quarry on SQLite (`packages/quarry/test/live-quarry.test.ts`) |
| `quarryAudience`, `quarrySources` | `POST /v1/lookup` (proposed) | Wait on Quarry. Until the route exists every lookup fails, so every cited document is unknown and notes citing one stay personal |
| `quarryChanges` | `GET /v1/changes` (proposed) | Waits on Quarry. Until then `pollChanges` reports the error in `feed.error` and marks nothing |
| `quarryTokens` | `GET /v1/me/acl` (proposed) | Waits on Quarry. Until then people hold no Quarry tokens, which narrows notes based on group-shared documents to the writer |

Everything here fails closed: a Quarry outage, a missing route or a malformed answer makes notes narrower, never wider.

## Setup

```ts
import { openMemory } from "@open-memory/core";
import { postgres } from "@open-memory/pg";
import {
  pushNotes, quarryAudience, quarryChanges, quarryClient, quarrySearch, quarrySources, quarryTokens,
} from "@open-memory/quarry";

const client = quarryClient({
  url: process.env.QUARRY_URL!,
  token: process.env.QUARRY_SERVICE_TOKEN!,        // a service token
  connectorToken: process.env.QUARRY_MEMORY_TOKEN, // a connector token for the `memory` push source
});
const storage = postgres({ url: process.env.DATABASE_URL! });

const memory = openMemory({
  tier: "team",
  storage,
  people: access.people,                // Dwight's access config
  departments: ["sales", "support"],
  audience: quarryAudience(client, { companyDomains: ["servicepro.co"], people: access.people }),
  tokens: quarryTokens(client),
  search: quarrySearch(client, { fallback: storage }),
  changes: quarryChanges(client),
  sources: quarrySources(client),
});

const pusher = pushNotes(memory, client, { sourceId: process.env.QUARRY_MEMORY_SOURCE_ID!, people: access.people });
await pusher.sync();                    // on start, then on a schedule (hourly is plenty)
// and on a schedule, as an app principal:
await memory.pollChanges({ principal: { id: "schedule", email: "dwight@servicepro.co", kind: "app" } });
```

In Quarry, once:

```sh
curl -s $QUARRY_URL/v1/sources -H "Authorization: Bearer $QUARRY_ADMIN_TOKEN" \
  -d '{"kind": "push", "name": "memory", "config": {}}'          # note its id
curl -s $QUARRY_URL/v1/tokens -H "Authorization: Bearer $QUARRY_ADMIN_TOKEN" \
  -d '{"kind": "connector", "source_id": "<id>", "label": "open-memory"}'
curl -s $QUARRY_URL/v1/tokens -H "Authorization: Bearer $QUARRY_ADMIN_TOKEN" \
  -d '{"kind": "service", "label": "dwight"}'
```

The push source must be named `memory`: a connector token may only report members of `group:<its source's name>:…`, and notes use `group:memory:…`.

### Options

| Option | Default | What it does |
|---|---|---|
| `quarryClient({ url, token, connectorToken?, timeoutMs?, fetch? })` | 5 s timeout | Every call has the timeout and throws `QuarryError` on anything but a well-formed answer |
| `quarryAudience(client, { companyDomains, people })` | none | What was said in the current room gets the room's audience. Every other source is looked up in Quarry as the writer. `domain:<d>` for a listed domain means every company member (`public`), so `companyDomains` needs `people` too, and it throws on start if any person there has an email outside the listed domains (a member outside them couldn't read the document, but would read the note). Leave a domain out if guests or contractors get company emails. Quarry not answering, a document Quarry doesn't index, or one the writer can't read: unknown, so the note stays personal. It never guesses from the room |
| `quarryTokens(client, { ttlMs })` | a minute | For the core `tokens` option: the ACL tokens each person holds in Quarry (`group:slack:C0123`, `domain:acme.com`), so a person can be counted as a reader of a group-shared document. `public` and `group:memory:` are never taken from Quarry |
| `quarrySearch(client, { source, fallback })` | source `memory` | Searches as the person asking. With `fallback` (for example the Postgres storage), recall keeps working while Quarry is down; without it, a Quarry failure fails the search. Every hit is checked against the room again |
| `quarryChanges(client, { pageSize })` | 500 | The change feed behind `memory.pollChanges()` and lint's stale check |
| `quarrySources(client)` | none | Lint re-reads a cited document as the note's owner: its Quarry version, or missing when it's gone or they lost access |
| `pushNotes(memory, client, { sourceId, people, batch })` | batch 100 | Pushes every change as it happens; `sync()` sends the full state (groups, notes, then `retain`) |

### How notes look in Quarry

- Each live approved, proposed or stale note is one document: `external_id` is the note id, `url` is `open-memory://notes/<id>`, `acl` is the note's audience.
- Quarry's ACL is any-of, so an `all:` token (someone who reads the note only while they're in a group) is left out of the pushed ACL. That person still finds the note through open-memory's own recall, not through Quarry search. A note whose ACL would be empty is deleted from Quarry rather than pushed.
- A company note's `public` goes to Quarry as `group:memory:everyone`, whose members `sync()` pushes from `people`. So only people in the access config find company notes in Quarry; a service token with no person behind it never does.
- A forgotten, archived or superseded note is deleted from Quarry. A push that fails is tried again with the next change, and the next `sync()` catches up whatever is left.
- `sync()` sends every group it has ever pushed, and every `group:memory:` group a note is shared with, so a group whose last member left is sent empty rather than keeping its old members in Quarry. It always ends with `retain`, even when a batch of notes failed (it then throws, naming how many).
- A note that expires (`invalidAt`) sends no event, so it leaves Quarry at the next `sync()`.
- Notes citing untrusted sources lose that label in Quarry's own search results. Through open-memory's recall the label stays.

## The Quarry routes open-memory needs (proposed)

Three routes Quarry doesn't have yet. They belong in a Quarry pull request, in the Quarry repo. The fake Quarry in `packages/quarry/test/fake-quarry.ts` implements them as described here.

### `POST /v1/lookup`

Each URI's ACL and version, as one person sees them. Service token with `X-Quarry-Principal: <email>`.

```json
{ "uris": ["https://docs.google.com/document/d/abc", "slack://C0123/p1765000000"] }
```

```json
{ "documents": [
  { "uri": "https://docs.google.com/document/d/abc", "found": true,
    "acl": ["user:ana@acme.com", "group:drive:eng"], "version": "5f3c…", "updated_at": 1765000000 },
  { "uri": "slack://C0123/p1765000000", "found": false }
] }
```

- `documents` answers every URI, in the order asked. Up to 100 URIs.
- A URI matches a document's `url` (and, if that's simpler in Quarry, its id).
- `found: false` when the document isn't indexed **or the person may not read it**. The two must look the same, so the route reveals nothing.
- `acl` is the stored, normalized ACL. `version` is anything that changes when the content or ACL changes (the content hash is fine).

### `GET /v1/changes?cursor=&limit=`

Document changes since a cursor, oldest first. Admin or service token; no principal (it only names URIs and versions, but it names all of them, so it may deserve its own scope).

```json
{ "changes": [
    { "uri": "https://docs.google.com/document/d/abc", "version": "6a1d…", "updated_at": 1765003600 },
    { "uri": "https://wiki.example/17", "removed": true, "updated_at": 1765003700 }
  ],
  "cursor": "c_000123", "more": false }
```

- No cursor: from the beginning (or from whatever Quarry still keeps; open-memory only needs changes after a note cited the document).
- `limit` up to 500. `more: true` when another page is waiting.
- An ACL change counts as a change. A deletion or prune is `removed: true`.

### `GET /v1/me/acl`

The tokens a person holds. Service token with `X-Quarry-Principal: <email>`.

```json
{ "tokens": ["public", "user:ana@acme.com", "domain:acme.com", "group:drive:eng", "group:slack:C0123"] }
```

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

It makes the `memory` push source and tokens, writes a personal note and a company note, and checks that Quarry finds the personal note only for its writer, the company note for every person in `people` and neither for anyone else, that recall through `quarrySearch` agrees, and that a forgotten note leaves Quarry.
