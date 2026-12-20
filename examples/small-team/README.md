# Small-team example

An eve agent with open-memory notes on the small tier, through the `@dholliday3/open-memory-eve` extension: notes in a folder of markdown, two people (Ana and Bob). The extension brings the memory skill and the lint schedule. It runs on a scripted model, so it needs no model key and its evals cost nothing.

```sh
pnpm install && pnpm build          # eve bundles the workspace packages from dist
cd examples/small-team
pnpm eval                           # Node 24
```

The eval checks, through eve's HTTP channel, that a note Ana writes in her web chat is recalled for her and not for Bob, and that a company note asked for there is saved as personal, because what's said in a one-to-one chat can't reach the company.

Files:

- `agent/extensions/memory.ts`: the mount: the folder, the people and the audience rule. A folder of notes needs a persistent volume, so it's for self-hosted agents; on Vercel, use Postgres (`databaseUrl`).
- `agent/memory/notes.ts`: the memory slot, `notesMemory()`.
- `agent/lib/team.ts`: the people.
- `agent/channels/eve.ts`: eve's HTTP channel; on a local dev server only, the `x-demo-user` header picks Ana or Bob.
- `agent/agent.ts`: the scripted model. Swap in a real one (`model: "anthropic/claude-haiku-5.5"`) to talk to it.

For Slack, add eve's Slack channel and `slack: { token: process.env.SLACK_BOT_TOKEN, teamId: process.env.SLACK_TEAM_ID }` to the mount, with `people` keyed by Slack user id. See `docs/eve.md`.
