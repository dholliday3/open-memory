import { memoryStorage } from "@open-memory/core";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { databaseUrl } from "../../pg/test/helpers.js";
import { fakeQuarry } from "../../quarry/test/fake-quarry.js";
import type { MemoryExtensionConfig } from "../extension/lib/config.js";
import { configSchema } from "../extension/lib/config.js";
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

describe("@open-memory/eve as an extension", () => {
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
      slack: { token: "xoxb-test", fetch: slow(slack.fetch, 30, done) },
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
