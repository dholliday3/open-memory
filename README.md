# open-memory

Memory for AI agents as notes people can read and fix: written on purpose, with sources, read only by the people and rooms allowed, reviewed before they spread, and checked against their sources over time.

It's a TypeScript library. A small team runs it on a folder of markdown in git; a bigger company runs it on Postgres with Quarry. It plugs into eve as a memory provider, tools, a skill and a lint schedule, and shares its access config with [open-connect](https://github.com/dholliday3/open-connect).

**Status:** being built, milestone by milestone (see PLAN.md). Done so far: the note format and options (M0), the core operations over in-memory storage (M1), the scenario runner with its leak suite (M1e), file storage with git history and `open-memory check` (M2), the team tier with departments, proposals and grants (M3), Postgres storage with full-text search and `open-memory migrate` (M4), lint with `open-memory lint` (M5), the eve plug-in with a runnable example agent (M6), and the Quarry plug-ins (M7; three of their Quarry routes are still to be built in Quarry, see [docs/quarry.md](docs/quarry.md)), and the team tier as Dwight would run it, with proposals as Slack cards (M8, [docs/dwight.md](docs/dwight.md)).

- [docs/design.md](docs/design.md): what it is, how it works, and why.
- [PLAN.md](PLAN.md): the public API, and milestones M0–M10, each with how it's proven.
- [docs/configuration.md](docs/configuration.md): every option, hook and extension point.
- [docs/evaluation.md](docs/evaluation.md): how it's tested end to end and benchmarked against the best-known systems.
- [docs/context.md](docs/context.md): facts about eve, Dwight, Quarry and open-connect, and the decisions behind the design.
- [AGENTS.md](AGENTS.md): guiding principles and rules for anyone, person or agent, working on it.

## The idea in one example

```ts
import { openMemory } from "open-memory";
import { files } from "open-memory/files";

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
