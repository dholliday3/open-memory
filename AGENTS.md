# Operating rules

open-memory gives AI agents memory as notes: written on purpose, with sources, read only by the people and rooms allowed, reviewed before they spread, and checked against their sources over time. It's a TypeScript library that plugs into eve and works with Quarry.

## Goal: drop into an agent

open-memory installs into an eve agent the way Better Auth installs into an app: add one package, mount it with config, set env vars, deploy. Judge every change against that.

- **One install, one mount, one memory file.** `pnpm add @dholliday3/open-memory-eve`, then `agent/extensions/memory.ts` with config. The eve extension brings the skill and every schedule it needs (lint, source changes, card and Quarry catch-up), and creates its tables on first use. eve doesn't let an extension add a memory slot, so the agent keeps one short `agent/memory/notes.ts` that calls the extension's provider. Nothing else is hand-written.
- **Both eve hosts, both tested.** Self-hosted eve (one long-running Node process: Dokku, a VM, a container) and eve on Vercel (functions freeze after the response, many warm instances, transaction-mode poolers). So no work is left running after a tool returns, nothing needs a session-level Postgres lock or setting, and pools stay small. The files tier is for self-hosted only, on a persistent volume, and the docs say so.
- **Builds without secrets.** `eve build` and `next build` load the mount and the memory file with no env vars set. Clients for Quarry, Slack and Postgres are built when first used.
- **Published, with one copy of eve.** Packages install from npm by name, with eve and `pg` as peers.
- **Other agents through adapters.** `core` knows nothing of eve. eve is first; another framework gets its own small adapter package that maps its caller and room to a principal and a room, never a change to `core`.
- **Works with Quarry, doesn't need it.** The team tier plugs into Quarry over its HTTP API. Quarry is a separate service; open-memory never embeds it.
- **Glue lives here.** When an adopter needs code to wire it in, that code belongs in this repo as an option or an adapter, and the adopter's part stays a config object.

## Read first

1. `docs/design.md`: what it is, how it works, and why.
2. `PLAN.md`: what to build next, how each milestone is proven, and the public API.
3. `docs/configuration.md`: every option, hook and extension point, and what can't be turned off.
4. `docs/evaluation.md`: test layers, scenarios, end-to-end runs, benchmarks, baselines, gates and how defaults are chosen.
5. `docs/context.md`: facts about eve, Quarry and open-connect, the decisions behind this design, and where to test.

The design doc is the source of truth for behaviour, and the plan for order. If they disagree, follow the design doc and fix the plan in the same pull request.

## Guiding principles

1. **Memory is not truth.** Facts that live in a system of record are read live, through Quarry or the vendor's MCP server, never copied into notes. Notes hold what no system holds: decisions and why, preferences, corrections, procedures, ownership.
2. **Never widen an audience.** A note's audience is computed from its sources, never taken from input or from the model. A note readable by a group means every source it cites is readable by all of that group. An approval can't override this.
3. **Sources or it didn't happen.** Every claim cites a document or the conversation it came from. Lint re-checks sources, and a note whose source changed is marked stale.
4. **The room decides recall.** A DM gets that person's notes; a shared channel gets only notes every member may read. The agent never recalls with a "sees everything" identity.
5. **People can see and fix everything.** Notes are readable markdown with an owner, a history and a log. Lint proposes and never silently rewrites or deletes.
6. **Fail closed.** An unknown source, a missing group, or a down Quarry makes a note narrower (personal), never wider. A refusal names what to do.
7. **Small tier needs nothing but files.** A five-person team runs on a git folder. Postgres and Quarry are plug-ins for the team tier, not requirements.
8. **One access config.** Groups and grants use the same resolver and format as open-connect. Don't invent a second permission model.
9. **Plugs into eve, works with Quarry, depends on neither in `core`.** eve and Quarry code lives in their own packages.
10. **Simple first.** Build the smallest thing that meets the milestone's "Done when". No option nothing uses, no abstraction with one caller, no framework where a function will do.
11. **No made-up numbers.** A limit (recall size, lint interval, staleness window) comes from a benchmark sweep recorded in `docs/defaults.md`, or from a platform's own number marked "unmeasured" there with its citation.
12. **Measured, not guessed.** A change to recall, writing, ranking, the skill text or a default runs the dev-split benchmark slice. The pull request states how each metric moved. A change that helps one metric and hurts containment is rejected.
13. **Build on what has been measured to work.** Design section 10 lists the learnings behind each choice. Don't drop one without a benchmark result showing it doesn't help here.
14. **A library, not a framework.**
    - Everything is passed in, and nothing reads the environment or keeps global state.
    - Options are validated at construction.
    - Every choice that's a matter of taste is an option or a hook, documented in `docs/configuration.md` with its default.
    - The safety rules in its section 2 aren't options: hooks may narrow them and never widen them.

## The loop

1. Take the next milestone in `PLAN.md`, or the task you were given.
2. Branch from `main`.
3. Build it. Every "Done when" item gets a named test. While you iterate, run only the checks for the packages you touch.
4. Tidy the files you touched, their callers and their tests.
5. Run the full checks: type-check, lint, tests and the build.
6. Do the manual checks the milestone names (the agent in a test Slack workspace, a local Quarry), and record what you saw in the pull request.
7. Open a pull request with what changed, what was proven, and what remains. Never merge it yourself; Daniel merges.

## Security rules

These apply everywhere, at the strictest level.

- **Every leak path has a test, and the table stays green:**
  - DM → channel;
  - private channel → public;
  - a private channel's former member, and one who joins later;
  - an owner's personal note in a channel;
  - a schedule or bot with no person behind it;
  - a former group member;
  - widening by approval;
  - a guest or outside (Slack Connect) member in the room;
  - an unknown source;
  - Quarry down;
  - what a note said before its fact changed.
- **Recall arrives as user messages, never system instructions.** Notes from untrusted sources (outside senders, other apps, web pages) are marked and labelled on recall.
- **Every write, proposal, decision, edit, archive, forget and lint finding is logged,** with who and why.
- **In the Postgres tier,** the schema is closed to every database role but open-memory's own.
- **No secret is saved.** Every text a caller gives that ends up stored goes through `screened()`. Tests build their sample keys from parts, so a scanner never takes one for a leak.
- **Never log note bodies** from scopes the log's reader can't see. Logs record ids and actions.

## Code rules

- **TypeScript, strict.** No `any` in public types.
- **`core` depends on nothing heavy:** Node built-ins and a YAML parser. Storage, search, Quarry and eve live in their own packages.
- **Errors:** a refusal is a typed `Refusal` with a `code` and a plain `message` that says what to do.
- **Comments:** code explains itself. Add a comment only when it's truly needed, and keep it to one line.
- **Pins:** exact versions for eve and the database driver in development. eve's dev pin is the oldest release we support (1.0.0), since the published extension needs an agent on that eve or newer; raise it only when a feature needs it, and say so in the pull request. Published packages take eve and `pg` as peers, so the agent has one copy of each. CI runs on the oldest, a recent and the newest eve. Commit the lockfile.

## Tests: high signal only

A test earns its place only if it:
- can fail because of a real defect someone would care about;
- catches something nothing else catches;
- checks behaviour, not implementation.

**Write:**
- One scenario per bug found anywhere (a unit test, an end-to-end run, a benchmark, a real-surface check), so every layer runs it from then on.
- One test per "Done when" item.
- One per refusal and per leak path.
- One regression test per bug fixed.
- One storage conformance suite, run against every storage.

**Don't write:**
- Tests that restate the implementation or assert a constant.
- Snapshots of large outputs.
- Live-model tests where a deterministic fake proves the same thing.

## Writing

Docs, notes the agent writes, errors, commit messages and pull requests: lead with the result, use plain words and short sentences, and prefer a name or a number to an adjective. An error says what failed and what to do next.

## Don't

- Copy facts from systems of record into notes.
- Extract memories automatically from every message.
- Add a separate vector database. Use Quarry's search or Postgres full-text search, plus the optional pgvector plug-in if the benchmarks show it pays.
- Commit benchmark datasets, tune on a test split, or run a live model without a spend cap.
- Let anything set a note's audience directly.
- Push to `main`, merge a pull request, or publish to npm without Daniel's word.
