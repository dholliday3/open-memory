import { describe, expect, it } from "vitest";
import {
  type ChangeFeed,
  fromRoom,
  memoryStorage,
  type Note,
  openMemory,
  type SourceChange,
  type WriteResult,
} from "../src/index.js";
import type { Principal } from "../src/types.js";
import { ana, bob, carol, channel, dm, fakeClock, ids, member, people } from "./fixtures.js";

const app: Principal = { id: "schedule", email: "lint@open-memory.invalid", kind: "app" };
const written = (r: WriteResult): Note => {
  if (!r.written) throw new Error("expected a write");
  return r.note;
};
const team = channel("C-team", "private", [member(ana), member(bob), member(carol)]);

/** A feed over a list the test appends to; the cursor is the index reached. */
function listFeed() {
  const log: SourceChange[] = [];
  const asked: Array<string | undefined> = [];
  let fail = false;
  const feed: ChangeFeed = {
    async changes(cursor) {
      asked.push(cursor);
      if (fail) throw new Error("feed down");
      const from = Number(cursor ?? 0);
      const page = log.slice(from, from + 2);
      return { changes: page, cursor: String(from + page.length), more: from + page.length < log.length };
    },
  };
  return {
    feed,
    log,
    asked,
    setFail: (v: boolean) => {
      fail = v;
    },
  };
}

function setup(extra: Parameters<typeof openMemory>[0] extends infer O ? Partial<O> : never = {}) {
  const time = fakeClock();
  const f = listFeed();
  const memory = openMemory({
    storage: memoryStorage(),
    people,
    audience: fromRoom({ known: (uri) => (uri.startsWith("doc:") ? ["public"] : undefined) }),
    changes: f.feed,
    clock: time.clock,
    ids,
    ...extra,
  });
  return { memory, time, ...f };
}

describe("pollChanges", () => {
  it("records a version seen before the note as its baseline, then marks a later version stale", async () => {
    const { memory, log } = setup();
    log.push({ uri: "doc:plan", version: "v1", at: "2026-12-17T07:00:00.000Z" });
    const note = written(
      await memory.write({
        principal: ana,
        room: dm(ana),
        title: "Plan",
        body: "Plan.",
        sources: [{ uri: "doc:plan" }],
      }),
    );
    expect((await memory.pollChanges({ principal: app })).markedStale).toEqual([]);
    expect((await memory.config.storage.get(note.id))?.sources.find((s) => s.uri === "doc:plan")?.seen).toBe(
      "v1",
    );
    // The same version again changes nothing.
    log.push({ uri: "doc:plan", version: "v1", at: "2026-12-17T09:00:00.000Z" });
    expect((await memory.pollChanges({ principal: app })).markedStale).toEqual([]);
    log.push({ uri: "doc:plan", version: "v2" });
    expect((await memory.pollChanges({ principal: app })).markedStale).toEqual([note.id]);
  });

  it("counts a change dated after the note was cited, and a removal", async () => {
    const { memory, log } = setup();
    const a = written(
      await memory.write({
        principal: ana,
        room: dm(ana),
        title: "A",
        body: "A.",
        sources: [{ uri: "doc:a" }],
      }),
    );
    const b = written(
      await memory.write({
        principal: ana,
        room: dm(ana),
        title: "B",
        body: "B.",
        sources: [{ uri: "doc:b" }],
      }),
    );
    log.push({ uri: "doc:a", at: "2026-12-17T09:00:00.000Z" }, { uri: "doc:b", removed: true });
    expect((await memory.pollChanges({ principal: app })).markedStale.sort()).toEqual([a.id, b.id].sort());
  });

  it("pages through the feed and saves its place", async () => {
    const { memory, log, asked } = setup();
    for (let i = 0; i < 5; i++) log.push({ uri: `doc:other-${i}` });
    const r = await memory.pollChanges({ principal: app });
    expect(r.feed?.changes).toBe(5);
    expect(asked).toEqual([undefined, "2", "4"]);
    await memory.pollChanges({ principal: app });
    expect(asked.at(-1)).toBe("5");
  });

  it("reports a failing feed and keeps its place", async () => {
    const { memory, log, asked, setFail } = setup();
    log.push({ uri: "doc:x" });
    await memory.pollChanges({ principal: app });
    setFail(true);
    expect((await memory.pollChanges({ principal: app })).feed?.error).toMatch(/feed down/);
    setFail(false);
    await memory.pollChanges({ principal: app });
    expect(asked.at(-1)).toBe("1");
  });

  it("emits a change event for each note it marks stale", async () => {
    const { memory, log } = setup();
    const note = written(
      await memory.write({
        principal: ana,
        room: dm(ana),
        title: "Plan",
        body: "Plan.",
        sources: [{ uri: "doc:plan" }],
      }),
    );
    const events: unknown[] = [];
    memory.on("change", (p) => events.push(p));
    log.push({ uri: "doc:plan", removed: true });
    await memory.pollChanges({ principal: app });
    expect(events).toEqual([{ noteId: note.id, action: "stale" }]);
  });

  it("runs from lint too, when a feed is configured", async () => {
    const { memory, log } = setup();
    const note = written(
      await memory.write({
        principal: ana,
        room: dm(ana),
        title: "Plan",
        body: "Plan.",
        sources: [{ uri: "doc:plan" }],
      }),
    );
    log.push({ uri: "doc:plan", removed: true });
    expect((await memory.lint({ principal: app, checks: ["stale"] })).markedStale).toEqual([note.id]);
  });

  it("skips stale checks when there is no feed", async () => {
    const memory = openMemory({ storage: memoryStorage(), people });
    expect((await memory.pollChanges({ principal: app })).skipped).toEqual(["stale"]);
  });
});

describe("pollChanges and the time a note cited its source", () => {
  const cite = async (memory: ReturnType<typeof setup>["memory"], uri: string) =>
    written(
      await memory.write({ principal: ana, room: dm(ana), title: uri, body: "P.", sources: [{ uri }] }),
    );

  it("ignores every change from before the citation, even replayed one per page", async () => {
    const { memory, log } = setup();
    const note = await cite(memory, "doc:plan");
    // Both changed before the note (cited at 08:00); the feed serves the backlog over several pages.
    log.push(
      { uri: "doc:plan", version: "v1", at: "2026-12-17T06:00:00.000Z" },
      { uri: "doc:plan", version: "v2", at: "2026-12-17T07:00:00.000Z" },
      { uri: "doc:plan", version: "v3", at: "2026-12-17T07:30:00.000Z" },
    );
    expect((await memory.pollChanges({ principal: app })).markedStale).toEqual([]);
    expect((await memory.config.storage.get(note.id))?.status).toBe("approved");
  });

  it("counts a removal in the same instant as the citation", async () => {
    const { memory, log } = setup();
    const note = await cite(memory, "doc:plan");
    log.push({ uri: "doc:plan", removed: true, at: "2026-12-17T08:00:00.000Z" });
    expect((await memory.pollChanges({ principal: app })).markedStale).toEqual([note.id]);
  });

  it("keeps its place when a page holds a change it can't read", async () => {
    const asked: Array<string | undefined> = [];
    const memory = openMemory({
      storage: memoryStorage(),
      people,
      audience: fromRoom({ known: () => ["public"] }),
      changes: {
        async changes(cursor) {
          asked.push(cursor);
          return { changes: [{ uri: "" } as SourceChange], cursor: "next" };
        },
      },
      clock: fakeClock().clock,
      ids,
    });
    const first = await memory.pollChanges({ principal: app });
    expect(first.feed?.error).toBeDefined();
    await memory.pollChanges({ principal: app });
    expect(asked).toEqual([undefined, undefined]);
  });
});

describe("change events", () => {
  it("fire on forget and archive", async () => {
    const { memory } = setup();
    const events: unknown[] = [];
    memory.on("change", (p) => events.push(p));
    const a = written(await memory.write({ principal: ana, room: dm(ana), title: "A", body: "A." }));
    const b = written(await memory.write({ principal: ana, room: dm(ana), title: "B", body: "B." }));
    await memory.forget({ principal: ana, noteId: a.id });
    await memory.archive({ principal: ana, room: dm(ana), noteId: b.id });
    expect(events).toEqual([
      { noteId: a.id, action: "forget" },
      { noteId: b.id, action: "archive" },
    ]);
  });
});

describe("the tokens option", () => {
  const groupDoc = "doc:eng/runbook";
  const known = (uri: string) => (uri === groupDoc ? ["group:slack:C0ENG"] : undefined);
  const holders = new Set(["ana@acme.test", "bob@acme.test"]);

  it("lets a person holding a source system's token read what that token covers", async () => {
    const memory = openMemory({
      storage: memoryStorage(),
      people,
      audience: fromRoom({ known }),
      tokens: (p) => (holders.has(p.email) ? ["group:slack:C0ENG"] : []),
      clock: fakeClock().clock,
      ids,
    });
    const note = written(
      await memory.write({
        principal: ana,
        room: team,
        title: "Runbook",
        body: "Restart the worker first.",
        sources: [{ uri: groupDoc }],
        scope: "company",
      }),
    );
    // Bob and Ana (who wrote it) read through the group token, checked again at every read.
    expect(note.audience.sort()).toEqual([
      'all:["group:slack:C0ENG","user:ana@acme.test"]',
      'all:["group:slack:C0ENG","user:bob@acme.test"]',
    ]);
  });

  // Mallory isn't in people. Each case gives a source that only the token tokens() claims for her would cover.
  const mallory: Principal = { id: "U-m", email: "mallory@acme.test", kind: "user" };
  for (const [claimed, sourceAudience] of [
    ["public", "public"],
    ["group:memory:everyone", "group:memory:everyone"],
    ["group:memory:dept-sales", "group:memory:dept-sales"],
    ["Group:Memory:dept-sales", "group:memory:dept-sales"],
    [" group:memory:dept-sales", "group:memory:dept-sales"],
    ["user:ana@acme.test", "user:ana@acme.test"],
    ["user:ANA@acme.test", "user:ana@acme.test"],
  ] as const) {
    it(`never grants ${JSON.stringify(claimed)} from a source system`, async () => {
      const memory = openMemory({
        storage: memoryStorage(),
        people: {},
        audience: fromRoom({ known: () => [sourceAudience] }),
        tokens: () => [claimed],
        clock: fakeClock().clock,
        ids,
      });
      await expect(
        memory.write({
          principal: mallory,
          room: dm(mallory),
          title: "X",
          body: "X.",
          sources: [{ uri: "doc:x" }],
        }),
      ).rejects.toMatchObject({ code: "audience_too_wide" });
    });
  }

  it("still grants a source system's own token next to ones it drops", async () => {
    const memory = openMemory({
      storage: memoryStorage(),
      people: { "U-m": { email: "mallory@acme.test", groups: [] } },
      audience: fromRoom({ known: () => ["group:slack:C0ENG"] }),
      tokens: () => ["public", "group:memory:everyone", "group:slack:C0ENG"],
      clock: fakeClock().clock,
      ids,
    });
    const note = written(
      await memory.write({
        principal: mallory,
        room: dm(mallory),
        title: "X",
        body: "X.",
        sources: [{ uri: "doc:x" }],
      }),
    );
    // Mallory reads her note while she holds the source's token.
    expect(note.audience).toEqual(['all:["group:slack:C0ENG","user:mallory@acme.test"]']);
  });

  it("gives no tokens when the lookup fails", async () => {
    const warnings: string[] = [];
    const memory = openMemory({
      storage: memoryStorage(),
      people,
      audience: fromRoom({ known }),
      tokens: () => {
        throw new Error("down");
      },
      logger: { warn: (m: string) => warnings.push(m) },
      clock: fakeClock().clock,
      ids,
    });
    await expect(
      memory.write({
        principal: ana,
        room: team,
        title: "Runbook",
        body: "R.",
        sources: [{ uri: groupDoc }],
      }),
    ).rejects.toMatchObject({ code: "audience_too_wide" });
    expect(warnings).toContain("tokens lookup failed");
  });

  it("is validated as a function", () => {
    expect(() =>
      openMemory({ storage: memoryStorage(), people, tokens: "nope" as unknown as () => string[] }),
    ).toThrow(/tokens/);
  });
});
