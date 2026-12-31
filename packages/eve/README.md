# @dholliday3/open-memory-eve

[open-memory](https://github.com/dholliday3/open-memory) for [eve](https://www.npmjs.com/package/eve) agents: one mount file and one memory file give an agent team notes with sources, recalled only for the people allowed to read them. It works with eve 1.0.0 and later 1.x releases.

```sh
pnpm add @dholliday3/open-memory-eve pg
```

```ts
// agent/extensions/memory.ts
import memory from "@dholliday3/open-memory-eve";

export default memory({
  tier: "team",
  databaseUrl: process.env.DATABASE_URL,
  people: { U0ANA: { name: "Ana", email: "ana@example.com", groups: ["admins"] } }, // keyed by Slack user id
  grants: { "notes.edit:company": ["admins"] },
  slack: { token: process.env.SLACK_BOT_TOKEN, teamId: process.env.SLACK_TEAM_ID },
});
```

```ts
// agent/memory/notes.ts (eve doesn't let an extension add a memory slot)
import { notesMemory } from "@dholliday3/open-memory-eve/memory";
export default notesMemory();
```

That gives the agent tools to write and find notes, a skill that says when to use them, and a schedule that lints the notes. Add Quarry to the mount and a note is also marked stale when a document it cites changes. It creates its tables on first use, and `eve build` needs no env vars.

- [Setup, step by step](https://github.com/dholliday3/open-memory/blob/main/docs/eve.md)
- [Every option](https://github.com/dholliday3/open-memory/blob/main/docs/configuration.md)
- [How it works, and why](https://github.com/dholliday3/open-memory/blob/main/docs/design.md)

It needs Node 24 or later. Tested on self-hosted eve 1.0.0, 1.20.0 and the newest release. Not proven yet: eve on Vercel, a real Slack workspace (tests use a fake one), and answers from a live model. MIT.
