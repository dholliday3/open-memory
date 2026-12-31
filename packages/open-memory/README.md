# @dholliday3/open-memory

Memory for AI agents as notes people can read and fix. It's a TypeScript library: a small team keeps its notes in a folder of markdown, and a bigger company keeps them in Postgres.

- **Each note has sources:** the document or conversation it came from. Lint checks them again over time and marks a note stale when its source has changed.
- **Each note has an audience:** a personal note is recalled only for its owner, and a channel's note only for people in that channel. The library works that out; neither the model nor the caller sets it.
- **People stay in charge:** notes are readable markdown. On the team tier, a note for a department or the whole company waits for a person to approve it.

Using [eve](https://www.npmjs.com/package/eve)? Install [@dholliday3/open-memory-eve](https://www.npmjs.com/package/@dholliday3/open-memory-eve) instead: two short files set this up.

```sh
pnpm add @dholliday3/open-memory
```

```ts
import { openMemory } from "@dholliday3/open-memory";
import { files } from "@dholliday3/open-memory/files";

const memory = openMemory({
  storage: files({ dir: "./memory" }),
  groups: () => ["everyone"], // the groups a person is in; leave "everyone" out for guests
  grants: { "notes.write:personal": ["everyone"] },
});

const ana = { id: "ana", email: "ana@example.com", kind: "user" } as const;
const room = { kind: "dm", principal: ana } as const;

await memory.write({ principal: ana, room, title: "Summary first", body: "Ana wants the summary before the details." });
const { notes } = await memory.recall({ principal: ana, room, query: "how does Ana like reports?" });
```

| Import | What it has |
|---|---|
| `@dholliday3/open-memory` | `openMemory()`, `Refusal` and the types |
| `/files` | notes in a folder of markdown |
| `/pg` | notes in Postgres; needs `pg` 8 |
| `/quarry` | [Quarry](https://github.com/dholliday3/quarry) plug-ins: audiences from document permissions, and search |
| `open-memory` (CLI) | `check`, `migrate`, `lint` |

It needs Node 24 or later. Not proven yet: a real Slack workspace (tests use a fake one), and answers from a live model.

[Docs, every option and examples](https://github.com/dholliday3/open-memory#readme). MIT.
