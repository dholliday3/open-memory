import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { memoryStorage } from "@dholliday3/open-memory";
import type { MemoryProvider } from "eve/memory";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { databaseUrl } from "../../pg/test/helpers.js";
import { fakeQuarry } from "../../quarry/test/fake-quarry.js";
import { CONNECT_TIMEOUT_MS, QUERY_TIMEOUT_MS } from "../extension/lib/build.js";
import type { MemoryExtensionConfig } from "../extension/lib/config.js";
import { configSchema } from "../extension/lib/config.js";
import { APPROVE_ACTION, FLUSH_MS, RECALL_ID } from "../extension/lib/runtime.js";
import { fakeSlack, scope } from "./fakes.js";

const DOC = "https://docs.acme.test/refunds";
const people = {
  U0ANA: { name: "Ana", email: "ana@acme.test", groups: [] },
  U0BEN: { name: "Ben", email: "ben@acme.test", groups: ["admins"] },
};

/** Mounts the extension the way eve does, in a fresh module graph, and returns what the agent's files import. */
async function mount(config: MemoryExtensionConfig) {
  vi.resetModules();
  const extension = (await import("../extension/extension.js")).default;
  extension(config);
  return {
    ...(await import("../extension/lib/memory.js")),
    lint: (await import("../extension/schedules/lint.js")).default,
    changes: (await import("../extension/schedules/changes.js")).default,
  };
}

/** A web chat with `email`, as eve's own HTTP channel reports it. */
const webContext = (email: string) => ({
  abortSignal: new AbortController().signal,
  channel: { kind: "channel:eve" },
  session: {
    id: "s1",
    auth: {
      current: { principalId: email, principalType: "user", authenticator: "web", attributes: { email } },
    },
  },
  conversation: { channel: { kind: "channel:eve" } },
  memory: { scope, slot: "notes" },
});

let calls = 0;
// biome-ignore lint/suspicious/noExplicitAny: tools are called the way eve calls them
const call = (tool: any, input: unknown) => tool.execute(input, { callId: `call-${++calls}` });

/** Answers every request after `ms`, so work left running after a tool returns is still unfinished then. */
function slow(fetch: typeof globalThis.fetch, ms: number, done: string[]): typeof globalThis.fetch {
  return async (url, init) => {
    await new Promise((r) => setTimeout(r, ms));
    const res = await fetch(url, init);
    done.push(String(url));
    return res;
  };
}

describe("@dholliday3/open-memory-eve as an extension", () => {
  it("finishes a write's Quarry push and a proposal's Slack card before the tool returns", async () => {
    // On Vercel the function freezes once the tool has answered; anything still queued waits for a schedule.
    const q = fakeQuarry();
    q.put(DOC, ["domain:acme.test"], { text: "Refunds within 30 days." });
    const slack = fakeSlack({ channels: {}, users: [] });
    const done: string[] = [];
    const { notesProvider } = await mount({
      tier: "team",
      storage: memoryStorage(),
      people,
      grants: { "notes.edit:company": ["admins"] },
      slack: { token: "xoxb-test", teamId: "T0ACME", fetch: slow(slack.fetch, 30, done) },
      quarry: {
        url: "https://quarry.test",
        token: q.serviceToken,
        memoryToken: q.connectorToken,
        memorySourceId: q.memorySourceId,
        companyDomains: ["acme.test"],
        fetch: slow(q.fetch, 30, done),
      },
    });
    // biome-ignore lint/suspicious/noExplicitAny: a test double for eve's context
    const tools = await notesProvider().tools?.(webContext("ana@acme.test") as any);
    if (!tools) throw new Error("no tools");

    const saved = await call(tools.write, {
      title: "Refund window",
      body: "30 days.",
      sources: [{ uri: DOC }],
    });
    expect(saved).toMatchObject({ written: true });
    expect(done.some((u) => u.endsWith(`/v1/sources/${q.memorySourceId}/documents`))).toBe(true);

    const proposed = await call(tools.propose, { noteId: saved.note.id, scope: "company" });
    expect(proposed).toMatchObject({ proposal: { scope: "company" } });
    const cards = slack.calls.filter((c) => c.method === "chat.postMessage");
    expect(cards.map((c) => c.params.channel)).toEqual(["U0BEN"]);
    expect(done.some((u) => u.endsWith("/chat.postMessage"))).toBe(true);
  });

  /** A team agent with Quarry's memory source, Slack cards and a company-readable document to cite. */
  async function team(slackFetch: (f: typeof globalThis.fetch) => typeof globalThis.fetch = (f) => f) {
    const q = fakeQuarry();
    q.put(DOC, ["domain:acme.test"], { text: "Refunds within 30 days." });
    const slack = fakeSlack({ channels: {}, users: [] });
    const done: string[] = [];
    const mounted = await mount({
      tier: "team",
      storage: memoryStorage(),
      people,
      grants: { "notes.edit:company": ["admins"] },
      slack: { token: "xoxb-test", teamId: "T0ACME", fetch: slackFetch(slack.fetch) },
      quarry: {
        url: "https://quarry.test",
        token: q.serviceToken,
        memoryToken: q.connectorToken,
        memorySourceId: q.memorySourceId,
        companyDomains: ["acme.test"],
        fetch: slow(q.fetch, 30, done),
      },
    });
    // biome-ignore lint/suspicious/noExplicitAny: a test double for eve's context
    const tools = await mounted.notesProvider().tools?.(webContext("ana@acme.test") as any);
    if (!tools) throw new Error("no tools");
    const pushes = () => done.filter((u) => u.endsWith(`/v1/sources/${q.memorySourceId}/documents`)).length;
    return { ...mounted, q, slack, tools, pushes };
  }

  it("answers a tool after FLUSH_MS when Slack never does, and leaves the card to the cards schedule", async () => {
    // Without a limit the model would retry with a new call id and write the note twice.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { tools } = await team(() => () => new Promise<Response>(() => undefined));
      let saved: { note: { id: string } } | undefined;
      void call(tools.write, { title: "Refund window", body: "30 days.", sources: [{ uri: DOC }] }).then(
        (r: typeof saved) => {
          saved = r;
        },
      );
      for (let i = 0; i < 100 && !saved; i++) await vi.advanceTimersByTimeAsync(30);
      if (!saved) throw new Error("the write didn't answer");
      let answer: unknown;
      void call(tools.propose, { noteId: saved.note.id, scope: "company" }).then((r: unknown) => {
        answer = r;
      });
      await vi.advanceTimersByTimeAsync(FLUSH_MS - 200);
      expect(answer).toBeUndefined();
      await vi.advanceTimersByTimeAsync(300);
      expect(answer).toMatchObject({ proposal: { scope: "company" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("pushes an approved note to Quarry before a card press returns", async () => {
    const { tools, slack, q, handleMemoryCard } = await team();
    const saved = await call(tools.write, {
      title: "Refund window",
      body: "30 days.",
      sources: [{ uri: DOC }],
    });
    await call(tools.propose, { noteId: saved.note.id, scope: "company" });
    const card = slack.calls.find((c) => c.method === "chat.postMessage" && c.params.channel === "U0BEN");
    const value = String(card?.params.blocks?.match(/"value":"([^"]+)"/)?.[1]);
    const acl = () => [...q.docs.values()].find((d) => d.externalId === saved.note.id)?.acl;
    expect(acl()).not.toContain("group:memory:everyone");
    const pressed = await handleMemoryCard(
      { actionId: APPROVE_ACTION, value, messageTs: "1.0", user: { id: "U0BEN" } },
      { slack: { channelId: "D0BEN", teamId: "T0ACME" } },
    );
    expect(pressed).toBe(true);
    expect(acl()).toContain("group:memory:everyone");
  });

  it("finishes the Quarry push a schedule's change caused before the schedule returns", async () => {
    const { tools, q, changes, pushes } = await team();
    await call(tools.write, { title: "Refund window", body: "30 days.", sources: [{ uri: DOC }] });
    q.put(DOC, ["domain:acme.test"], { text: "Refunds within 14 days." });
    const before = pushes();
    // biome-ignore lint/suspicious/noExplicitAny: the run handler ignores its arguments
    await (changes.run as any)({});
    expect(pushes()).toBeGreaterThan(before);
  });

  it("finds notes when Quarry is set up for access checks only, with nothing pushed there", async () => {
    const q = fakeQuarry();
    const { notesProvider } = await mount({
      tier: "team",
      storage: memoryStorage(),
      people,
      quarry: { url: "https://quarry.test", token: q.serviceToken, fetch: q.fetch },
    });
    // biome-ignore lint/suspicious/noExplicitAny: a test double for eve's context
    const tools = await notesProvider().tools?.(webContext("ana@acme.test") as any);
    await call(tools?.write, { title: "Refund window", body: "30 days." });
    expect((await call(tools?.search, { query: "refund window" })).notes).toHaveLength(1);
    expect(q.requests.some((r) => r.path === "/v1/search")).toBe(false);
  });

  it("fails the changes schedule when Quarry's feed can't be read, and logs without a logger set", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const q = fakeQuarry();
      const { changes } = await mount({
        tier: "team",
        storage: memoryStorage(),
        people,
        quarry: { url: "https://quarry.test", token: "wrong", fetch: q.fetch },
      });
      // biome-ignore lint/suspicious/noExplicitAny: the run handler ignores its arguments
      await expect((changes.run as any)({})).rejects.toThrow(/change feed.*401/);
      expect(warn.mock.calls.flat().join(" ")).toContain("changes feed failed");
    } finally {
      warn.mockRestore();
    }
  });

  it("refuses to build proposal cards without the Slack workspace id", async () => {
    const error = vi.fn();
    const { notesProvider } = await mount({
      tier: "team",
      storage: memoryStorage(),
      people,
      slack: { token: "xoxb-test", fetch: fakeSlack({ channels: {}, users: [] }).fetch },
      logger: { error, warn: vi.fn() },
    });
    // biome-ignore lint/suspicious/noExplicitAny: a test double for eve's context
    expect(await notesProvider().tools?.(webContext("ana@acme.test") as any)).toBeNull();
    expect(error.mock.calls[0]?.[1]).toEqual({ error: expect.stringMatching(/slack\.teamId/) });
  });

  it("turns memory off for the turn, instead of failing it, when open-memory can't be built", async () => {
    const error = vi.fn();
    const { notesProvider, lint } = await mount({ people, logger: { error, warn: vi.fn() } });
    const provider = notesProvider();
    // biome-ignore lint/suspicious/noExplicitAny: a test double for eve's context
    const ctx = webContext("ana@acme.test") as any;
    const recalled = await provider.recall["turn.started"]({
      ...ctx,
      messages: [],
      operationId: "op",
      turn: { id: "t", sequence: 1, input: [] },
    });
    expect(recalled?.messages?.[0]?.content).toMatch(/unavailable/);
    expect(await provider.tools?.(ctx)).toBeNull();
    expect(error.mock.calls[0]?.[1]).toEqual({ error: expect.stringMatching(/databaseUrl/) });
    // The schedules skip too, so an agent deployed before its secrets doesn't fail every run.
    // biome-ignore lint/suspicious/noExplicitAny: the run handler ignores its arguments
    await expect((lint.run as any)({})).resolves.toBeUndefined();
  });

  /** One turn's recall for Ana, as text. */
  const recall = async (provider: MemoryProvider) => {
    const result = await provider.recall["turn.started"]({
      ...webContext("ana@acme.test"),
      messages: [],
      operationId: "op",
      turn: { id: "t", sequence: 1, input: [] },
      // biome-ignore lint/suspicious/noExplicitAny: a test double for eve's context
    } as any);
    return result?.messages?.map((m) => [m.id, m.content]);
  };
  const UNAVAILABLE = [[RECALL_ID, "Notes are unavailable right now."]];

  it("turns memory off for the turn when the storage fails after it started, and back on after", async () => {
    const error = vi.fn();
    const storage = memoryStorage();
    const { notesProvider } = await mount({ people, storage, logger: { error } });
    const provider = notesProvider();
    const before = await recall(provider);
    const list = storage.list;
    storage.list = () => Promise.reject(new Error("connect ECONNREFUSED"));
    expect(await recall(provider)).toEqual(UNAVAILABLE);
    expect(error.mock.calls).toEqual([[expect.any(String), { error: "connect ECONNREFUSED" }]]);
    storage.list = list;
    expect(await recall(provider)).toEqual(before);
  });

  it("gives up on a database that accepts connections and never answers", async () => {
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { notesProvider } = await mount({ people, databaseUrl: `postgres://u:p@127.0.0.1:${port}/db` });
      const recalled = recall(notesProvider());
      await once(server, "connection");
      await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS);
      expect(await recalled).toEqual(UNAVAILABLE);
    } finally {
      vi.useRealTimers();
      server.close();
    }
  });

  it.skipIf(!databaseUrl)("gives up on a query the database doesn't finish", async () => {
    const schema = `om_ext_${Math.random().toString(16).slice(2, 10)}`;
    const admin = new pg.Client({ connectionString: databaseUrl });
    await admin.connect();
    try {
      const { notesProvider } = await mount({ people, databaseUrl, schema });
      const provider = notesProvider();
      expect(await recall(provider)).not.toEqual(UNAVAILABLE);
      await admin.query(`begin; lock table "${schema}".notes in access exclusive mode`);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const recalled = recall(provider);
      for (let waiting = 0; waiting === 0; )
        waiting = (
          await admin.query(
            `select 1 from pg_locks where not granted and relation = '"${schema}".notes'::regclass`,
          )
        ).rows.length;
      await vi.advanceTimersByTimeAsync(QUERY_TIMEOUT_MS);
      expect(await recalled).toEqual(UNAVAILABLE);
      vi.useRealTimers();
      await admin.query("rollback");
      expect(await recall(provider)).not.toEqual(UNAVAILABLE);
    } finally {
      vi.useRealTimers();
      await admin.query(`drop schema if exists "${schema}" cascade`);
      await admin.end();
    }
  });

  it("gives the agent's memory file the mount's config when its modules are a second copy", async () => {
    // A bundle built from the installed package can load agent/memory/notes.ts apart from the mount.
    vi.resetModules();
    (await import("../extension/extension.js")).default({ tier: "team", storage: memoryStorage(), people });
    vi.resetModules();
    const { notesProvider } = await import("../extension/lib/memory.js");
    // biome-ignore lint/suspicious/noExplicitAny: a test double for eve's context
    const tools = await notesProvider().tools?.(webContext("ana@acme.test") as any);
    expect(Object.keys(tools ?? {})).toContain("write");
  });

  it("handles only its own card buttons, and builds nothing for others", async () => {
    const { handleMemoryCard } = await mount({ people });
    const ctx = { slack: { channelId: "C1", teamId: "T1" } };
    expect(await handleMemoryCard({ actionId: "something_else", user: { id: "U0BEN" } }, ctx)).toBe(false);
  });

  it("checks the mount's shape, and leaves secrets unset at build time alone", () => {
    const validate = configSchema["~standard"].validate;
    expect(validate({ people, databaseUrl: undefined, slack: { token: undefined } })).toEqual({
      value: { people, databaseUrl: undefined, slack: { token: undefined } },
    });
    const bad = validate({ databaseUrl: 5, poolMax: 0 });
    expect(bad.issues?.map((i) => i.path?.[0])).toEqual(["people", "databaseUrl", "poolMax"]);
  });

  it.skipIf(!databaseUrl)("creates its tables on first use, and keeps working after a rollback", async () => {
    const schema = `om_ext_${Math.random().toString(16).slice(2, 10)}`;
    const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
    try {
      const config = { tier: "team" as const, pool, schema, people };
      const first = await mount(config);
      // biome-ignore lint/suspicious/noExplicitAny: the run handler ignores its arguments
      await (first.lint.run as any)({});
      const { rows } = await admin.query("select count(*)::int as n from pg_tables where schemaname = $1", [
        schema,
      ]);
      expect(rows[0].n).toBeGreaterThan(0);
      // A newer deploy migrated further; this one still starts on it.
      await admin.query(`insert into "${schema}".schema_migrations (version, name) values (999, 'newer')`);
      const second = await mount(config);
      // biome-ignore lint/suspicious/noExplicitAny: a test double for eve's context
      const tools = await second.notesProvider().tools?.(webContext("ana@acme.test") as any);
      expect(await call(tools?.write, { title: "After a rollback", body: "Still writes." })).toMatchObject({
        written: true,
      });
    } finally {
      await pool.end();
      await admin.query(`drop schema if exists "${schema}" cascade`);
      await admin.end();
    }
  });
});
