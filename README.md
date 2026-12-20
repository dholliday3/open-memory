# open-memory

Memory for AI agents as notes people can read and fix: written on purpose, with sources, read only by the people and rooms allowed, reviewed before they spread, and checked against their sources over time.

It's a TypeScript library. A small team runs it on a folder of markdown; a bigger company runs it on Postgres with Quarry. It shares its access config with [open-connect](https://github.com/dholliday3/open-connect).

## Add it to an eve agent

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

That's all an agent writes. The extension brings the notes tools and skill, and schedules for lint and catch-up; it creates its tables on first use, and `eve build` needs no env vars. It runs on self-hosted eve and on eve on Vercel. Quarry, Slack proposal cards and the small tier's folder of notes: see [docs/eve.md](docs/eve.md).

**Status:** being built, milestone by milestone (see PLAN.md). Done so far: the note format and options (M0), the core operations (M1), the scenario runner with its leak suite (M1e), file storage with git history and `open-memory check` (M2), the team tier with departments, proposals and grants (M3), Postgres storage with full-text search and `open-memory migrate` (M4), lint with `open-memory lint` (M5), the eve plug-in (M6), the Quarry plug-ins (M7; see [docs/quarry.md](docs/quarry.md) for the Quarry routes they need), the team tier with proposals as Slack cards (M8), and the eve extension. Not on npm yet.

- [docs/design.md](docs/design.md): what it is, how it works, and why.
- [PLAN.md](PLAN.md): the public API, and milestones M0–M10, each with how it's proven.
- [docs/configuration.md](docs/configuration.md): every option, hook and extension point.
- [docs/evaluation.md](docs/evaluation.md): how it's tested end to end and benchmarked against the best-known systems.
- [docs/context.md](docs/context.md): facts about eve, Quarry and open-connect, and the decisions behind the design.
- [AGENTS.md](AGENTS.md): guiding principles and rules for anyone, person or agent, working on it.

## The idea in one example

Without eve, the library is one package: `pnpm add @dholliday3/open-memory` (and `pg` for Postgres storage). Its subpaths are `/files`, `/pg` and `/quarry`, and it brings the `open-memory` CLI.

```ts
import { openMemory } from "@dholliday3/open-memory";
import { files } from "@dholliday3/open-memory/files";

export const memory = openMemory({
  storage: files({ dir: "./memory", git: true }),
  groups: (principal) => lookUpGroups(principal),   // the same resolver open-connect uses
  grants: { "notes.write:personal": ["everyone"], "notes.write:company": ["everyone"] },
});

// A note written from a DM stays personal even if company scope is asked for:
await memory.write({ principal, room: dm, title: "Summary first", body, sources, scope: "company" });
// → { note: { scope: "personal", ... }, narrowedFrom: "company" }
```

## Where it fits

| Project | Answers | Permission on |
|---|---|---|
| Quarry | What's true in our systems? | Reads |
| open-connect | How does the agent reach a tool? | Actions |
| open-memory | What has the agent learned working with us? | What's remembered, and who it's recalled for |
| [open-inbox](https://github.com/dholliday3/open-inbox) | What happened that the agent should act on? | Which events reach a turn, and what goes out |

## License

MIT. See [LICENSE](LICENSE).
