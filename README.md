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

**Status:** everything described here works and is tested: both tiers, files and Postgres (direct and through a transaction-mode pooler), lint, the Quarry plug-ins against a real Quarry, and the eve extension on self-hosted eve 1.0.0, 1.20.0 and the newest release. Not proven yet: eve on Vercel, a real Slack workspace (tests use a fake one), and answers from a live model. The defaults marked "unmeasured" in [docs/defaults.md](docs/defaults.md) haven't been benchmarked.

- [docs/design.md](docs/design.md): what it is, how it works, and why.
- [PLAN.md](PLAN.md): what was built in what order, how each step is proven, and what's left.
- [docs/configuration.md](docs/configuration.md): every option, hook and extension point.
- [docs/evaluation.md](docs/evaluation.md): how it's tested end to end and benchmarked against the best-known systems.
- [docs/context.md](docs/context.md): facts about eve, Quarry and open-connect, and the decisions behind the design.
- [AGENTS.md](AGENTS.md): guiding principles and rules for anyone, person or agent, working on it.

## Who reads what

| Note | Read by |
|---|---|
| Personal | its owner, alone with the agent. In a channel too if they allow that note, only when they're the one asking and only company members are there |
| A channel's | whoever is in the channel now, there and in their DM. Joining gives it, leaving takes it away |
| A department's, the company's | its members, anywhere everyone present may read it |

A schedule or another app's alert reads only what you list for it in `apps`, and never anyone's personal notes. [docs/design.md](docs/design.md#4-permissions) has the rules.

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
