# open-memory in an eve agent

An eve agent gets team notes from two files: a mount file for the extension and a memory file for the slot. The extension brings the notes tools, the skill, the schedules, Slack proposal cards and Quarry, and creates its tables on first use. It runs on self-hosted eve (Dokku, a VM, a container) and on eve on Vercel.

The examples call the agent triage-bot and the company Acme. `examples/eve-minimal` is the smallest working agent; its `check.mjs` runs the built server against Postgres with a fake Slack and a fake Quarry, in CI.

## 1. Install

```sh
pnpm add @dholliday3/open-memory-eve pg
```

eve and `pg` are peers, so the agent has one copy of each.

It works with eve 1.0.0 and later 1.x releases. The package is built with eve 1.0.0, because eve refuses an extension built with a newer eve than the agent's, and CI runs everything on eve 1.0.0, 1.20.0 and the newest release.

## 2. The mount file

```ts
// agent/extensions/memory.ts
import memory from "@dholliday3/open-memory-eve";
import { access } from "../config/access";

export default memory({
  tier: "team",
  databaseUrl: process.env.DATABASE_URL,
  people: access.people, // keyed by Slack user id, each with an email
  departments: ["sales", "support"],
  grants: {
    "notes.approve:dept:sales": ["sales-leads"],
    "notes.approve:dept:support": ["support-leads"],
    "notes.edit:company": ["admins"],
  },
  slack: { token: process.env.SLACK_BOT_TOKEN, teamId: process.env.SLACK_TEAM_ID },
  quarry: {
    url: process.env.QUARRY_URL,
    token: process.env.QUARRY_SERVICE_TOKEN,
    memoryToken: process.env.QUARRY_MEMORY_TOKEN,
    memorySourceId: process.env.QUARRY_MEMORY_SOURCE_ID,
    companyDomains: ["acme.example"],
  },
});
```

The file name is the mount name: `memory.ts` gives `memory__notes` (the skill) and `memory__lint` (a schedule). eve evaluates this file only at runtime, and the extension builds nothing until first use, so `eve build` runs with none of these env vars set.

Every `openMemory()` option (configuration.md section 3) goes in this object too, except `storage`. Set `timezone` to your team's (`"America/New_York"`): the tools tell the model what day it is, and the default is UTC. Wiring you set yourself, such as `audience` or `lint.onFinding`, wins over what the extension wires. The extension's own options:

| Option | Default | What it does |
|---|---|---|
| `databaseUrl` | none | Postgres. A transaction-mode pooler URL (Neon's `-pooler`, Supabase on 6543, PgBouncer) works: open-memory holds no session-level lock or setting |
| `pool` | none | A `pg` `Pool` you already have, instead of `databaseUrl` |
| `poolMax` | 3 | Connections in the pool made from `databaseUrl`, per process |
| `schema` | `open_memory` | The Postgres schema |
| `migrate` | `true` | Create or upgrade the tables on first use. A role that can't create schemas needs its schema made once (`create schema open_memory authorization <role>`). Set `false` to run `npx @dholliday3/open-memory migrate` as a deploy step instead |
| `dir` | none | The small tier's folder of Markdown notes, instead of Postgres. Self-hosted only, on a persistent volume (see below) |
| `storage` | none | Any other `Storage`, for tests |
| `slack` | none | `{ token, teamId, botUserId, directory, cards }`. With a token: channel members for recall, the channels a person is in (so their DM finds those channels' notes), guests in DMs turned away (`slackCallerKind`), lint findings as DMs, and proposals as cards on the team tier (`cards: false` turns cards off). With cards on, `teamId` is required: without it open-memory refuses to build (`config_error`), since a press from another workspace couldn't be told apart. `directory` is your own list of who people are, so Slack isn't asked about each one (section 4). Left out while the token is unset |
| `quarry` | none | `{ url, token, memoryToken, memorySourceId, companyDomains, timeoutMs }`. With url and token: audiences from document ACLs, the change feed and lint's source checks. With `memoryToken` and `memorySourceId` too: notes pushed into Quarry and searched there as well as in Postgres. Setting only one of url and token is a mistake and is refused |
| `provider` | none | The memory slot's options: `recallLimit`, `confirmApprovals`, `untrustedSource`, `webChannels`, `app`, `principal`, `callerKind` (configuration.md, eve extension) |
| `logger` | the console, for warnings and errors | `{ debug, info, warn, error }`, each `(message, fields)`. A missing Slack scope, a wrong token or a failed push shows up here |
| `onReady` | none | `(built) => void`, called once open-memory is built, with `{ memory, cards, pusher, flush }` |

A config mistake, such as no `databaseUrl`, `dir` or `pool`, is found on first use and logged. Memory is then off for the turn (recall says notes are unavailable, and there are no notes tools), never a failed turn, and the schedules skip with a warning. The same goes for a turn the database fails: it's logged, and the next turn tries again. The pool made from `databaseUrl` gives up on a connection after 5 seconds and on a query after 10, so a database that stops answering can't hang a turn. A `pool` you pass keeps its own limits: set `connectionTimeoutMillis` and `query_timeout` on it.

## 3. The memory file

eve doesn't let an extension add a memory slot, because the agent decides who shares memory. So the agent keeps this file:

```ts
// agent/memory/notes.ts
import { notesMemory } from "@dholliday3/open-memory-eve/memory";

export default notesMemory();
```

It reads the config the mount bound, on the first turn. The slot's name (`notes`, from the file name) prefixes the tools: `notes__search`, `notes__write`, `notes__edit`, `notes__propose`, `notes__proposals` and `notes__approve`. The skill names those tools, so keep the slot called `notes`, or override the skill (section 6). `notesMemory({ scope, description })` takes eve's scope (default `"company"`; one company per slot, never `byPrincipal`) and the slot's description. `notesProvider()` is the provider alone, for your own `defineMemory`.

## 4. Slack

**Proposal cards.** On the team tier, a proposal goes to the people who may decide it as a Slack DM with Approve and Reject. The buttons come back through eve's own Slack route, which checks Slack's signature, so pass them on from the agent's Slack channel:

```ts
// agent/channels/slack.ts
import { handleMemoryCard } from "@dholliday3/open-memory-eve/memory";
import { slackChannel } from "eve/channels/slack";

export default slackChannel({
  // ...your options
  onInteraction: (action, ctx) => handleMemoryCard(action, ctx),
});
```

`handleMemoryCard` returns `false` for any other button, so it can sit beside your own: `if (await handleMemoryCard(action, ctx)) return;`.

**A big channel, and your own directory.** To recall in a channel, open-memory asks Slack who is in it, then who each of them is: a colleague, a guest or someone from another company. The second part comes from the workspace's list, a thousand people a call, and is kept for ten minutes. If you already keep who works here, answer it yourself:

```ts
slack: {
  token: process.env.SLACK_BOT_TOKEN,
  // Slack user ids in, people out. Anyone left out is looked up in Slack.
  directory: async (ids) =>
    Object.fromEntries((await findPeople(ids)).map((p) => [p.slackId, { email: p.email, kind: "member" }])),
},
```

Mark guests `kind: "guest"`, or leave them out so Slack is asked: whoever you call a member counts as one who may read company notes. Who is in the channel always comes from Slack. When Slack doesn't answer, or takes more than ten seconds in all, the channel gets only its own notes for that turn.

**The Slack app.**

- Bot scopes: `chat:write`, `users:read`, `users:read.email`, `channels:read`, `groups:read` (and `mpim:read` if the agent is in group DMs, `im:read` if a schedule or a bot's alert runs in a DM).
- **Interactivity & Shortcuts** on, with the request URL set to eve's route, `https://<agent>/eve/v1/slack`. eve's generated manifest already does this.

## 5. Quarry

Make the `memory` push source and two tokens once, as in [quarry.md](quarry.md#setup):

| Env var | What it is |
|---|---|
| `QUARRY_URL` | Quarry's base URL |
| `QUARRY_SERVICE_TOKEN` | a service token, for search and access checks |
| `QUARRY_MEMORY_TOKEN` | a connector token for the `memory` source, for pushing notes |
| `QUARRY_MEMORY_SOURCE_ID` | the `memory` source's id |

It needs a Quarry newer than v0.1.0. Against v0.1.0, a note can cite only the conversation it came from, and changed documents aren't flagged. See [quarry.md](quarry.md#which-quarry-you-need).

## 6. Schedules and the skill

| Name | Cron (UTC) | What it does |
|---|---|---|
| `memory__lint` | `0 6 * * *` | Re-checks notes against their sources; findings go to owners (by Slack DM with Slack set up) |
| `memory__changes` | `*/15 * * * *` | Reads Quarry's change feed and marks notes stale. The run fails when Quarry can't be read (down, a wrong token, too old), and the next one goes on from the same place. Nothing without Quarry |
| `memory__cards` | `*/15 * * * *` | Sends cards another instance missed and shows outcomes decided elsewhere. Nothing without Slack cards |
| `memory__push` | `0 * * * *` | Sends Quarry the full state of the notes. Nothing without Quarry's memory source |

Cards and Quarry pushes normally happen before the tool, card press or schedule that caused them returns. Each waits at most 5 seconds (`FLUSH_MS`) and only for its own work, never for a sync; a Slack call gives up after 5 seconds. Whatever is left still runs, and `memory__cards` and `memory__push` are the backstop. On Vercel each schedule is its own Vercel Schedule. Vercel Hobby runs a schedule at most every 15 minutes, which all four meet.

eve reads crons at build, so they're constants. To change one, switch to a directory mount (`agent/extensions/memory/extension.ts` holding the same `export default memory({...})`) and add the schedule beside it:

```ts
// agent/extensions/memory/schedules/lint.ts
import { memorySchedules } from "@dholliday3/open-memory-eve/memory";
import { defineSchedule } from "eve/schedules";

export default defineSchedule({ ...memorySchedules.lint, cron: "0 14 * * *" });
```

The skill works the same way: `agent/extensions/memory/skills/notes.ts` with `export default memorySkill("<slot>")` from `@dholliday3/open-memory-eve/runtime`.

**Your own schedules and alerts.** A weekly tidy, or an alert another app posts, has no person behind it, so it gets no notes until you say which run it is and what it may read:

```ts
// agent/extensions/memory.ts
import { isScheduleAuth } from "eve/schedules";

export default memory({
  // ...
  apps: {
    tidy: { reads: ["company"], can: ["notes.edit:company"], owner: "ana@acme.example" },
    alerts: { reads: ["company"], owner: "ana@acme.example" },
  },
  provider: {
    app: (caller) => {
      if (isScheduleAuth(caller)) return "tidy";
      if (caller.attributes.user_id === "U0LINEAR") return "alerts"; // that app's bot user
    },
  },
});
```

Give a tidy that edits company notes no channel, or a public one: from a private channel it can't change them, because it has read that channel's notes. The run gets recall and the `search`, `write`, `edit` and `propose` tools, for the company's and its channel's notes only, never anyone's personal ones. In a channel, the people there still limit what it recalls.

## 7. Self-hosted or Vercel

| | Self-hosted eve | eve on Vercel |
|---|---|---|
| Postgres URL | direct or pooled | pooled is fine (Neon `-pooler`, Supabase 6543): no session locks or settings |
| Connections | `poolMax` (3) per process | `poolMax` (3) per warm instance; lower it to 1–2 if many instances run at once |
| Tables | created on first use | created on first use |
| Folder of notes (`dir`) | works, on a persistent volume (a Dokku storage mount, a VM disk); without one, notes are lost on each deploy | doesn't work: each instance has its own short-lived disk. Use Postgres |
| Schedules | run while `eve start` runs (a host that only serves HTTP never fires them) | Vercel Schedules |
| Cards and pushes | sent before the tool returns | sent before the tool returns, so a frozen function loses nothing |

## 8. Manual check in Slack

In a test workspace, with temporary groups if the team has no departments yet: Ana is a sales rep (`dept-sales`), Ben is the sales lead (`dept-sales`, `sales-leads`). Keep the check to a DM with the agent or a test channel.

1. **A proposal reaches the lead.** Ana, in a DM with the agent: "Note that annual plans get 15% off when a customer asks about price, and share it with Sales." The agent writes a personal note and proposes it to `department:sales`. Ben gets a DM card: "Ana asks to share a note with sales", the note, its source, and Approve / Reject. Ana gets no card.
2. **Approving shares it with Sales and nobody else.** Ben presses Approve and confirms. The card changes to "Shared with sales, decided by Ben." Ask the agent about annual discounts in a DM from each of them: both see it. Then take `dept-sales` off Ana, redeploy, and ask again: Ana no longer sees it. Put the group back afterwards.
3. **A changed source flags the note.** Needs Quarry. Write a note citing a Google Doc Quarry indexes, edit the doc, wait for `memory__changes`. The note's owner gets a DM saying the note may be out of date, and recall shows it as stale.
4. **An edit reaches the card.** Ana proposes another note, then asks the agent to correct it and propose it again. Ben's card changes to the corrected text, with no second card.
5. **A press that isn't allowed.** Take `sales-leads` off Ben, redeploy, and have him press Approve on a waiting card. A reply under the card says he needs the grant, and the note stays Ana's. Put the group back afterwards.

6. **A channel's note follows the channel.** In a private test channel, Ana: "Note for this channel: Acme's floor is $40." Ben, in the channel, asks and gets it; in a public channel nobody does. Add someone to the channel, and they get it there and in their DM. Remove them, and it's gone from their DM on the next message.
7. **A preference that follows someone.** Ana, in her DM: "Explain things simply to me, in channels too." A button shows her the note; she presses it to confirm. In a public channel, the agent then explains simply to Ana, and not to Ben. Add a guest to the channel, and it stops using the note there.

## Using it with Prisma or Drizzle

open-memory keeps its tables, and its migration history (`schema_migrations`), in the Postgres schema `open_memory`. Set another name with the mount's `schema` option, and `--schema` for the CLI. Keep it out of `public`, and don't share it with another library: open-inbox, open-memory and open-connect each keep a `schema_migrations` table in their own schema.

Your ORM only has to stay out of that schema:

- **Prisma:** leave `open_memory` out of the datasource. With no `schemas` list, Prisma manages only the URL's schema (`public`), so the default works:

  ```prisma
  datasource db {
    provider = "postgresql"
    // schemas = ["public"]  // if you list schemas, list only your own
  }
  ```

  With `open_memory` in `schemas`, `prisma migrate diff` plans a `DROP TABLE` for each of its tables, and `prisma migrate dev` says it must reset that schema and yours. Behind a pooler, give the Prisma CLI a direct URL (`datasource.url` in `prisma.config.ts`), as Prisma Migrate requires; the app's queries and open-memory can use the pooled URL.
- **Drizzle:** keep drizzle-kit's `schemaFilter` to your own schemas. `["public"]` is the default; writing it out stops anyone widening it:

  ```ts
  // drizzle.config.ts
  export default defineConfig({ dialect: "postgresql", schema: "./db/schema.ts", schemaFilter: ["public"] });
  ```

  With `open_memory` in the filter, `drizzle-kit push` asks to delete the schema and its tables. `tablesFilter` isn't needed: open-memory puts nothing in your schemas.

Either migration can run first: the ORM's, or open-memory's (on first use, or `npx @dholliday3/open-memory migrate` as a deploy step). The [harness](https://github.com/dholliday3/open-inbox/tree/main/harness) checks all of this with a Prisma app and a Drizzle app on eve 1.0.0, 1.20.0 and the newest release, directly and through PgBouncer in transaction mode: both orders, then `prisma migrate status` and `migrate diff`, and `drizzle-kit generate`, `check`, `push` and `pull`, find nothing to change in open-memory's tables.

## What isn't covered

- A note citing a document shared only with a Drive group (not the company domain or named people) can't be shared with a department: open-memory can't tell whether the department can read that group, so `propose` refuses it as too wide. It stays personal.
- When a source's sharing shrinks, notes that cite it are marked stale, but their audience isn't narrowed until someone edits or re-approves them.
- A run named in `apps` has no tool to archive a note. An app that wants its tidy to do that calls `memory.archive` itself, from `onReady`.
