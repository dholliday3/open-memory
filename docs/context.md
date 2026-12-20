# Context for whoever builds this

Facts about the systems open-memory plugs into, and the decisions behind it, from the design conversation of 2026-12-16. Check each fact against the source before relying on it; these were true on that date.

## Decisions (2026-12-16)

1. **Memory is not truth.** Systems of record are read live through Quarry or a vendor's MCP server. Notes hold only what no system holds.
2. **Notes, Karpathy-style,** over an opaque memory store (Mem0, Zep, Letta were surveyed and not chosen). People must be able to read and fix what the agent believes.
3. **Standalone, with Quarry as a plug-in.** Coupling notes to Quarry was a worry. The core runs on plain files with no Quarry, and Quarry plugs in through `audienceOf`, `search` and `changes`.
4. **Quarry stays a service, not a drop-in library.** It holds the whole company's index, runs long syncs and needs Postgres extensions (pg_search, pgvector). `packages/quarry` here is a thin TypeScript client.
5. **One access config with open-connect.** Groups and grants are written once and read by both libraries.
6. **Two tiers:** a small company (about 5–25 people, permissions matter less) and a bigger one (about 50–200 people, departments and approvals). Both run on one library.
7. **The name is open-memory.** It sits beside open-connect.
8. **Drop into an agent (2026-12-19).** `@dholliday3/open-memory-eve` is an eve extension: one mount file and one memory file, on self-hosted eve and on Vercel. See [eve.md](eve.md).

## eve

- **Version:** pin eve exactly in development, at the oldest release we support (`1.0.0`): the published extension records the eve that built it, and an agent on an older eve refuses it. Published packages take eve as a peer `*`. CI also runs on 1.20.0 and the newest release.
- **Docs:** `node_modules/eve/docs/memory/` (`index.mdx`, `custom-provider.md`, `file.md`) and `docs/extensions/`. Design section 6 summarises the memory interface.
- **Two eve rules to keep:**
  - a provider partitions everything by `memory.scope.key`;
  - recalled content is user-controlled data.
- **Scope:** open-memory scopes the slot to the company and filters by audience inside it. Don't use `byPrincipal`: it splits company notes per person and turns memory off for schedules.
- **Extensions can't add memory slots.** So the agent keeps `agent/memory/notes.ts`, which calls `notesMemory()`. In a built server, that file and the mount share one module graph, so `notesMemory()` reads the config the mount bound; `examples/eve-minimal/check.mjs` proves it on every CI run.
- **Mount initialization is runtime-only;** memory, handler schedules and channels also load at build time. Nothing may build a client at module load.

## The access config

An eve agent's `config/access.ts` holds:

- `people`, keyed by Slack user id with `groups` and `name`;
- `tools`, mapping each tool to its capability;
- `grants`, mapping each capability to bare group names.

open-memory's grants follow this shape (design section 4), plus an email for each person.

## Quarry

- **What it is:** Go, one binary plus Postgres (ParadeDB). Read its `README.md` and `docs/connectors.md`.
- **Who's asking:**
  - Every request carries `Authorization: Bearer <token>`.
  - A `service` token searches and fetches as the person named in `X-Quarry-Principal`, which is an **email**.
  - A `connector` token pushes to one push source, and manages members only of `group:<that source's name>:…`.
- **ACL tokens:** `public`, `user:<email>`, `domain:<domain>`, and `group:<namespace>:<id>` from sources. A search expands the person to their tokens and filters inside the index.
- **Pushing notes:** `POST /v1/sources/{id}/documents`, in the event format in `docs/connectors.md`: `group` events with members, and document events with an `acl` list.
- **`POST /oc/memory`** is OpenComputer's `httpMemory` v1 (recall and tools). It is **not** eve's provider interface, so don't build on it for eve. Memory partitions bound to people are `PUT /v1/partitions/{partition}`.
- **Quarry routes open-memory needs:** `/v1/lookup` (ACL tokens for a list of source URIs, or "unknown"), `/v1/changes` (document versions since a cursor) and `/v1/me/acl`. See [quarry.md](quarry.md).

## open-connect, the sibling

- **Tooling to mirror:**
  - pnpm `10.28.0`, Biome `2.6.11`, TypeScript `7.0.2`, Vitest `5.1.2`;
  - `pnpm check` (type-check, lint, test, build);
  - GitHub Actions CI under `.github/`.

  Copy its setup rather than choosing new tools.
- **Format conflict, left as is (2026-12-16):** open-connect's design writes grants as `["group:engineering"]`, while the access config and open-memory use bare group names (`["engineering"]`). Don't change open-connect from here. The shared fixture with open-connect waits until someone reconciles the two.

## Where to test

- **Real surface:** a test Slack workspace with a dedicated channel and DMs with the agent, never a channel real people rely on. Before departments exist in the real team, give test users temporary groups, and say so in the pull request.
- **Node:** 24 (`engines.node >=24`); eve's CLI needs it.
- **Load:** check `uptime` before heavy work, and wait when it's above about 20.
- **Pull requests:** never merge one; see AGENTS.md.
