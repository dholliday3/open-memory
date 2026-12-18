# Running open-memory in Dwight (team tier)

This is how Dwight, ServicePro's eve agent, runs open-memory on the team tier: notes in Postgres, sources and search through Quarry, proposals sent to leads as Slack cards. Everything here is tested end to end against a fake Slack and a fake Quarry in `packages/eve/test/team.test.ts`. None of it has run against ServicePro's real Slack yet; the manual check at the end is that step.

## 1. Postgres

```sh
DATABASE_URL=postgres://... npx open-memory migrate     # creates schema open_memory
```

Safe to run on every deploy.

## 2. Quarry

Make the `memory` push source and two tokens once, as in [quarry.md](quarry.md#setup). Keep the source id and both tokens:

| Env var | What it is |
|---|---|
| `QUARRY_URL` | Quarry's base URL |
| `QUARRY_SERVICE_TOKEN` | a service token, for search and access checks |
| `QUARRY_MEMORY_TOKEN` | a connector token for the `memory` source, for pushing notes |
| `QUARRY_MEMORY_SOURCE_ID` | the `memory` source's id |

Three Quarry routes open-memory uses (`/v1/lookup`, `/v1/changes`, `/v1/me/acl`) come with the Quarry release after v0.1.0. Against an older Quarry, a note can cite only the conversation it came from, and changed documents aren't flagged. See [quarry.md](quarry.md#what-works-with-quarry-today-and-what-waits-on-quarry).

## 3. The access config

Every person who may use memory needs an entry keyed by their real Slack user id, with the name cards show, their work email and their groups. The ids and emails below are placeholders. Departments and who decides for each come from groups and grants:

```ts
// agent/lib/memory.ts
import { openMemory } from "@open-memory/core";
import { postgres } from "@open-memory/pg";
import pg from "pg";
import {
  pushNotes, quarryAudience, quarryChanges, quarryClient, quarrySearch, quarrySources, quarryTokens,
} from "@open-memory/quarry";
import { slackFindings, slackMembers, slackProposals } from "@open-memory/eve";

export const people = {
  U0DANIEL: { name: "Daniel", email: "daniel@example.com", groups: ["admins", "dept-sales"] },
  U0TIM: { name: "Tim", email: "tim@example.com", groups: ["admins", "dept-sales", "sales-leads"] },
};
const token = process.env.SLACK_BOT_TOKEN!;

const client = quarryClient({
  url: process.env.QUARRY_URL!,
  token: process.env.QUARRY_SERVICE_TOKEN!,
  connectorToken: process.env.QUARRY_MEMORY_TOKEN,
});
const storage = postgres(new pg.Pool({ connectionString: process.env.DATABASE_URL }));

export const memory = openMemory({
  tier: "team",
  storage,
  people,
  departments: ["sales", "support"],
  grants: {
    "notes.approve:dept:sales": ["sales-leads"],
    "notes.approve:dept:support": ["support-leads"],
    "notes.edit:company": ["admins"],
  },
  members: slackMembers({ token, people }),
  audience: quarryAudience(client, { companyDomains: ["example.com"], people }),
  tokens: quarryTokens(client),
  search: quarrySearch(client, storage.search ? { fallback: { search: storage.search.bind(storage) } } : {}),
  changes: quarryChanges(client),
  sources: quarrySources(client),
  lint: { onFinding: slackFindings({ token, people }) },
});

export const cards = slackProposals({ memory, token, people, teamId: process.env.SLACK_TEAM_ID });
export const pusher = pushNotes(memory, client, { sourceId: process.env.QUARRY_MEMORY_SOURCE_ID!, people });
```

A person is in department `sales` when they're in group `dept-sales`. Everyone on the team tier may write personal notes and propose them to a department or the company; only a grant holder decides, and never on their own proposal.

## 4. The eve files

```ts
// agent/memory/notes.ts
import { defineMemory } from "eve/memory";
import { openMemoryProvider, slackCallerKind } from "@open-memory/eve";
import { memory, people } from "../lib/memory";
export default defineMemory({
  description: "Notes the team wrote on purpose, with sources.",
  scope: "my-company",
  provider: openMemoryProvider({
    memory,
    people,
    callerKind: slackCallerKind({ token: process.env.SLACK_BOT_TOKEN!, people }),
  }),
});

// agent/skills/notes.ts
import { memorySkill } from "@open-memory/eve";
export default memorySkill("notes");

// agent/channels/slack.ts: card buttons come back through eve's own Slack route
import { slackChannel } from "eve/channels/slack";
import { cards } from "../lib/memory";
export default slackChannel({
  // ...Dwight's existing options
  onInteraction: cards.onInteraction,
});

// agent/schedules/memory-lint.ts: daily at 06:00
import { lintSchedule } from "@open-memory/eve";
import { memory } from "../lib/memory";
export default lintSchedule({ memory, timezone: "America/Los_Angeles" });
```

Two more jobs, on whatever runs Dwight's schedules, both as an app principal:

```ts
const app = { id: "schedule", email: "dwight@example.com", kind: "app" } as const;
await memory.pollChanges({ principal: app });   // every few minutes: marks notes stale when a source changes
await cards.sync();                             // every few minutes: cards for proposals made or decided elsewhere
await pusher.sync();                            // on start, then hourly: catches Quarry up
```

eve checks Slack's signature on `/eve/v1/slack` before `onInteraction` runs, so nothing else is needed for the buttons. If the cards ever live behind a separate route, `slackInteractions({ signingSecret, onPayload: cards.handle })` is a fetch-style handler that does the same check itself.

## 5. The Slack app

- Bot scopes: `chat:write`, `users:read`, `users:read.email`, `channels:read`, `groups:read` (and `im:read`, `mpim:read` if Dwight is in group DMs).
- **Interactivity & Shortcuts** on, with the request URL set to eve's route, `https://<dwight>/eve/v1/slack`. eve's generated manifest already does this.

## 6. Manual check in Slack

ServicePro's workspace has two people, both admins, so the check gives them temporary roles: Daniel is a sales rep (`dept-sales`), Tim is the sales lead (`dept-sales`, `sales-leads`), as in the config above. Keep the check to a DM with Dwight or #dwight-lab.

1. **A proposal reaches the lead.** Daniel, in a DM with Dwight: "Note that annual plans get 15% off when a customer asks about price, and share it with Sales." Dwight writes a personal note and proposes it to `department:sales`. Tim gets a DM card from Dwight: "Daniel asks to share a note with sales", the note, its source, and Approve / Reject. Daniel gets no card.
2. **Approving shares it with Sales and nobody else.** Tim presses Approve and confirms. The card changes to "Shared with sales, decided by Tim." Ask Dwight about annual discounts in a DM from each of you: both see it. Then take `dept-sales` off Daniel, restart, and ask again: Daniel no longer sees it. Put the group back afterwards.
3. **A changed source flags the note.** Needs Quarry's `/v1/changes` route, so it waits on Quarry. Once it's there: write a note citing a Google Doc Quarry indexes, edit the doc, wait for `pollChanges`. The note's owner gets a DM from Dwight saying the note may be out of date, and recall shows it as stale.
4. **An edit reaches the card.** Daniel proposes another note, then asks Dwight to correct it and propose it again. Tim's card changes to the corrected text, with no second card.
5. **A press that isn't allowed.** Take `sales-leads` off Tim, restart, and have him press Approve on a waiting card. A reply under the card says he needs the grant, and the note stays Daniel's. Put the group back afterwards.

## What isn't covered

- A note citing a document shared only with a Drive group (not the company domain or named people) can't be shared with a department: open-memory can't tell whether the department can read that group, so `propose` refuses it as too wide. It stays personal.
- When a source's sharing shrinks, notes that cite it are marked stale, but their audience isn't narrowed until someone edits or re-approves them.
