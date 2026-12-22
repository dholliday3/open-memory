// Run in a process of its own by pg.test.ts: the bug it guards against exits the process.
// Ends each operation's connection between two of its queries, then checks the pool still answers.
import { registerHooks } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

registerHooks({
  resolve: (specifier, context, next) =>
    next(
      specifier.startsWith(".") && context.parentURL?.endsWith(".ts")
        ? specifier.replace(/\.js$/, ".ts")
        : specifier,
      context,
    ),
});
const { migrate, postgres } = await import("../../src/index.ts");

const [url, schema] = process.argv.slice(2);
const pool = new pg.Pool({ connectionString: url, max: 1 });
pool.on("error", () => {});
const admin = new pg.Client({ connectionString: url });
await admin.connect();

const dropping = {
  query: pool.query.bind(pool),
  async connect() {
    const client = await pool.connect();
    const query = client.query;
    let calls = 0;
    client.query = async (...args) => {
      const result = await query.apply(client, args);
      if (++calls === 2) {
        client.query = query;
        await admin.query("select pg_terminate_backend($1)", [client.processID]);
        await sleep(100);
      }
      return result;
    };
    return client;
  },
};
const storage = postgres(dropping, { schema });
const note = {
  id: "n",
  title: "T",
  body: "b",
  scope: "company",
  audience: ["public"],
  owner: "user:ana@acme.test",
  sources: [],
  tags: [],
  validFrom: "2026-12-17T00:00:00.000Z",
  status: "approved",
  pinned: false,
  createdBy: "user:ana@acme.test",
  version: 1,
};
const outcome = {};
for (const [name, run] of Object.entries({
  read: () => storage.list(),
  write: () => storage.create(note),
  migrate: () => migrate(dropping, { schema }),
})) {
  outcome[name] = await run().then(
    () => "finished",
    () => "rejected",
  );
  outcome[`after ${name}`] = (await postgres(pool, { schema }).list()).length;
}
console.log(JSON.stringify(outcome));
await admin.end();
await pool.end();
