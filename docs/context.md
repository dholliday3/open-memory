# Context for whoever builds this

Facts about the systems open-memory plugs into, and the decisions behind it, from the design conversation of 2026-12-16. Check each fact against the source before relying on it; these were true on that date.

## Decisions (Daniel, 2026-12-16)

1. **Memory is not truth.** Systems of record are read live through Quarry or a vendor's MCP server. Notes hold only what no system holds.
2. **Notes, Karpathy-style,** over an opaque memory store (Mem0, Zep, Letta were surveyed and not chosen). People must be able to read and fix what the agent believes.
3. **Standalone, with Quarry as a plug-in.** Daniel worried about coupling notes to Quarry. The core runs on plain files with no Quarry, and Quarry plugs in through `audienceOf`, `search` and `changes`.
4. **Quarry stays a service, not a drop-in library.** It holds the whole company's index, runs long syncs and needs Postgres extensions (pg_search, pgvector). `packages/quarry` here is a thin TypeScript client.
5. **One access config with open-connect.** Groups and grants are written once and read by both libraries.
6. **Two tiers:** a small company (about 5–25 people, permissions matter less) and a bigger one (about 50–200 people, departments and approvals). Both run on one library.
7. **The name is open-memory.** It sits beside open-connect.

## eve

- **Version:** Dwight pins eve `1.16.0` and `ai` `^7.1.4`. Pin eve exactly.
- **Docs:** `node_modules/eve/docs/memory/` (`index.mdx`, `custom-provider.md`, `file.md`). Design section 6 summarises them.
- **Two eve rules to keep:**
  - a provider partitions everything by `memory.scope.key`;
  - recalled content is user-controlled data.
- **Scope:** open-memory scopes the slot to the company and filters by audience inside it. Don't use `byPrincipal`: it splits company notes per person and turns memory off for schedules.
- **To verify at M6:** whether the recall context carries the channel. eve's docs list it for `tools()` only. Read the `SessionContext` and `MemoryOperationContext` types.

## Dwight, the first adopter

- **Where:** ServicePro's Dwight isn't on ServicePro `main` yet. It lives on branches `feat/dwight`, `feat/dwight-access-config`, `feat/dwight-connections` and others. The latest worktree is `~/workspace/projects/servicepro/.claude/worktrees/dwight-4`. Check `git branch -a | grep dwight` for the current branch.
- **Access config:** `apps/dwight/config/access.ts` holds:
  - `people`, keyed by Slack user id with `groups` and `name`;
  - `tools`, mapping each tool to its capability;
  - `grants`, mapping each capability to bare group names.

  open-memory's grants follow this shape (design section 4).
- **People:** two, Daniel (`U0BL3QV41C6`) and Tim (`U09NN3UBNDB`), both in `admins`. So Dwight starts on the small tier. The team tier's checks with departments (M8) need fake groups or more people; say so rather than skipping them.
- **Where to test in Slack:** #dwight-lab (`C0CSZTVV91V`, ServicePro workspace) or a DM with Dwight. Nowhere else.
- **Its rules** (`apps/dwight/AGENTS.md`):
  - official SDKs and MCP servers over glue code;
  - access lives in config, never in a handler;
  - access is open by default: credentials get full scope, and limits go in the grants;
  - a person says yes before Dwight changes production, spends money, or posts in public.

## Quarry

- **What it is:** Go, one binary plus Postgres (ParadeDB). It lives at `~/workspace/projects/quarry`; read its `README.md` and `docs/connectors.md`.
- **Who's asking:**
  - Every request carries `Authorization: Bearer <token>`.
  - A `service` token searches and fetches as the person named in `X-Quarry-Principal`, which is an **email**.
  - A `connector` token pushes to one push source, and manages members only of `group:<that source's name>:…`.
- **ACL tokens:** `public`, `user:<email>`, `domain:<domain>`, and `group:<namespace>:<id>` from sources. A search expands the person to their tokens and filters inside the index.
- **Pushing notes:** `POST /v1/sources/{id}/documents`, in the event format in `docs/connectors.md`: `group` events with members, and document events with an `acl` list.
- **`POST /oc/memory`** is OpenComputer's `httpMemory` v1 (recall and tools). It is **not** eve's provider interface, so don't build on it for eve. Memory partitions bound to people are `PUT /v1/partitions/{partition}`.
- **Quarry work M7 needs** (a pull request in the Quarry repo):
  - a lookup returning the ACL tokens for a list of source URIs, or "unknown";
  - a change feed of document versions since a cursor.

## open-connect, the sibling

- **Where:** `~/workspace/projects/open-connect`, `github.com/dholliday3/open-connect` (private). M0 and M1 had landed by 2026-12-16; M2 (grants) hadn't.
- **Tooling to mirror:**
  - pnpm `10.28.0`, Biome `2.6.11`, TypeScript `7.0.2`, Vitest `5.1.2`;
  - `pnpm check` (type-check, lint, test, build);
  - GitHub Actions CI under `.github/`.

  Copy its setup rather than choosing new tools.
- **Format conflict, left as is (Daniel, 2026-12-16):** open-connect's design writes grants as `["group:engineering"]`, while Dwight and open-memory use bare group names (`["engineering"]`). Don't change open-connect from here. The shared fixture with open-connect waits until someone reconciles the two.

## Connie, the reference

`~/workspace/projects/eve-internal-agent` is paused (2026-12-15) and kept as a reference. Don't copy its code wholesale; it grew too large. The parts worth reading are listed in design section 12: `packages/identity`, `packages/dream`, `packages/policy`, and SPEC R4.4, R12 and R16.

## Machine notes

- **Node:** shells on Daniel's laptop default to Node 26. open-connect sets `engines.node >=22.18`; match it.
- **Load:** check `uptime` before heavy work, and wait when it's above about 20.
- **Pull requests:** never merge one. Daniel merges.
