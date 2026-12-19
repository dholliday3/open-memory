# eve-minimal

The least an eve agent writes to use open-memory: `agent/extensions/memory.ts` (the mount, config from env vars) and `agent/memory/notes.ts` (two lines). The rest is test scaffolding: a scripted model (`agent.ts`), a sign-in that only `check.mjs` can use (`channels/eve.ts`) and two people (`lib/people.ts`).

```sh
pnpm install && pnpm build                     # from the repo root, Node 24
cd examples/eve-minimal
env -u DATABASE_URL pnpm run build             # no env vars needed
OPEN_MEMORY_TEST_DATABASE_URL=postgres://... pnpm run check
```

`check.mjs` runs `node .output/server/index.mjs` as a deploy would, with a fake Slack and a fake Quarry, and checks that the schedules and skill are built in, that memory is off (not failing) without a database, and that on Postgres a note is written, pushed to Quarry and recalled by its owner only, and a proposal's card reaches the decider before the tool answers. CI runs it against Postgres directly and through PgBouncer in transaction mode.
