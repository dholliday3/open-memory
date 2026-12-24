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
import { FEED_CURSOR_KEY } from "../src/lint.js";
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
    // All changed before the note (cited at 08:00); the feed serves the backlog over several pages, each
    // with the document's version now, as Quarry does.
    log.push(
      { uri: "doc:plan", version: "v3", at: "2026-12-17T06:00:00.000Z" },
      { uri: "doc:plan", version: "v3", at: "2026-12-17T07:00:00.000Z" },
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

describe("pollChanges with the version a note was based on", () => {
  /** A resolver that knows each doc's version as the note cites it, as Quarry's lookup does. */
  const versions = new Map<string, string>();
  const resolver = {
    async audienceOf(sources: Array<{ uri: string }>) {
      return sources.map((s) =>
        s.uri.startsWith("doc:")
          ? { audience: ["public"], ...(versions.has(s.uri) ? { version: versions.get(s.uri) } : {}) }
          : ("unknown" as const),
      );
    },
  };
  const cite = async (memory: ReturnType<typeof setup>["memory"], uri: string) =>
    written(
      await memory.write({ principal: ana, room: dm(ana), title: uri, body: "P.", sources: [{ uri }] }),
    );

  it("records the version read as the note cites a source", async () => {
    versions.set("doc:plan", "v1");
    const { memory } = setup({ audience: resolver });
    const note = await cite(memory, "doc:plan");
    expect(note.sources.find((s) => s.uri === "doc:plan")?.seen).toBe("v1");
  });

  it("takes a version the caller gives over the one read at citation", async () => {
    versions.set("doc:plan", "v2");
    const { memory } = setup({ audience: resolver });
    const note = written(
      await memory.write({
        principal: ana,
        room: dm(ana),
        title: "Plan",
        body: "P.",
        sources: [{ uri: "doc:plan", version: "v1" }],
      }),
    );
    expect(note.sources.find((s) => s.uri === "doc:plan")?.seen).toBe("v1");
  });

  it("marks a note stale for a new version recorded just before the note was written", async () => {
    versions.set("doc:plan", "v1");
    const { memory, log } = setup({ audience: resolver });
    const note = await cite(memory, "doc:plan");
    // The feed dates the change a moment before the citation (its clock, or whole seconds), but its version
    // isn't the one the note was based on.
    log.push({ uri: "doc:plan", version: "v2", at: "2026-12-17T07:59:59.000Z" });
    expect((await memory.pollChanges({ principal: app })).markedStale).toEqual([note.id]);
  });

  it("takes the new citation when an edit cites the same document again, and keeps it untrusted", async () => {
    versions.set("doc:plan", "v1");
    const { memory, log } = setup({ audience: resolver });
    const mine = { principal: ana, room: dm(ana), title: "Plan" };
    const note = written(
      await memory.write({ ...mine, body: "March.", sources: [{ uri: "doc:plan", excerpt: "March" }] }),
    );
    versions.set("doc:plan", "v2");
    const april = { uri: "doc:plan", excerpt: "April", untrusted: true };
    await memory.edit({ ...mine, noteId: note.id, body: "April.", sources: [april] });
    log.push({ uri: "doc:plan", version: "v2" });
    expect((await memory.pollChanges({ principal: app })).markedStale).toEqual([]);
    const { note: again } = await memory.edit({
      ...mine,
      noteId: note.id,
      body: "Late April.",
      sources: [{ uri: "doc:plan" }],
    });
    // Cited without a quote: the one from the same version is still its evidence, until the document changes.
    expect(again.sources).toEqual([
      expect.objectContaining({ uri: "doc:plan", seen: "v2", untrusted: true, excerpt: "April" }),
    ]);
    versions.set("doc:plan", "v3");
    const may = { ...mine, noteId: note.id, body: "May.", sources: [{ uri: "doc:plan" }] };
    expect((await memory.edit(may)).note.sources[0]).not.toHaveProperty("excerpt");
  });

  it("ignores a change dated after the citation that holds the version the note was based on", async () => {
    versions.set("doc:plan", "v1");
    const { memory, log, time } = setup({ audience: resolver });
    const note = await cite(memory, "doc:plan");
    time.advance(60_000);
    log.push({ uri: "doc:plan", version: "v1", at: "2026-12-17T09:00:00.000Z" });
    expect((await memory.pollChanges({ principal: app })).markedStale).toEqual([]);
    expect((await memory.config.storage.get(note.id))?.status).toBe("approved");
  });
});

describe("pollChanges when the feed's cursor expires", () => {
  /** A feed whose log was trimmed: any cursor before `oldest` is expired. */
  function trimmedFeed() {
    const log: SourceChange[] = [];
    const asked: Array<string | undefined> = [];
    let oldest = 0;
    const feed: ChangeFeed = {
      async changes(cursor) {
        asked.push(cursor);
        const from = Number(cursor ?? oldest);
        if (from < oldest) throw Object.assign(new Error("cursor expired"), { code: "cursor_expired" });
        const page = log.slice(from, from + 10);
        return { changes: page, cursor: String(from + page.length), more: from + page.length < log.length };
      },
    };
    return {
      feed,
      log,
      asked,
      trim: (n: number) => {
        oldest = n;
      },
    };
  }

  it("starts again without a cursor rather than retrying the expired one", async () => {
    const f = trimmedFeed();
    const { memory } = setup({ changes: f.feed });
    const note = written(
      await memory.write({
        principal: ana,
        room: dm(ana),
        title: "Plan",
        body: "P.",
        sources: [{ uri: "doc:plan" }],
      }),
    );
    f.log.push({ uri: "doc:other", version: "a1" });
    await memory.pollChanges({ principal: app });
    expect(f.asked).toEqual([undefined]);
    // The log loses everything up to entry 3 while open-memory still holds cursor "1".
    f.log.push(
      { uri: "doc:other", version: "a2" },
      { uri: "doc:other", version: "a3" },
      {
        uri: "doc:plan",
        version: "p2",
        at: "2026-12-17T09:00:00.000Z",
      },
    );
    f.trim(3);
    const result = await memory.pollChanges({ principal: app });
    expect(result.feed).toMatchObject({ restarted: true, changes: 1 });
    expect(result.feed?.error).toBeUndefined();
    expect(f.asked).toEqual([undefined, "1", undefined]);
    expect(result.markedStale).toEqual([note.id]);
    // The new place is saved: the next poll goes on from it.
    await memory.pollChanges({ principal: app });
    expect(f.asked.at(-1)).toBe("4");
  });

  it("re-reads every cited source after a restart, since changes in the gap are lost", async () => {
    const f = trimmedFeed();
    const read: string[] = [];
    const { memory } = setup({
      changes: f.feed,
      sources: {
        async read(uri) {
          read.push(uri);
          return { missing: true as const };
        },
      },
    });
    const note = written(
      await memory.write({
        principal: ana,
        room: dm(ana),
        title: "Plan",
        body: "P.",
        sources: [{ uri: "doc:gone" }],
      }),
    );
    f.log.push({ uri: "doc:x", version: "1" });
    await memory.pollChanges({ principal: app });
    expect(read).toEqual([]);
    f.log.push({ uri: "doc:x", version: "2" }, { uri: "doc:x", version: "3" });
    f.trim(2);
    const result = await memory.pollChanges({ principal: app });
    expect(result.feed?.restarted).toBe(true);
    expect(read).toEqual(["doc:gone"]);
    expect(result.markedStale).toEqual([note.id]);
  });

  it("reports an error when even a fresh start is refused, and keeps its place", async () => {
    let calls = 0;
    const { memory } = setup({
      changes: {
        async changes() {
          calls++;
          throw Object.assign(new Error("cursor expired"), { code: "cursor_expired" });
        },
      },
    });
    await memory.config.storage.putOperation(FEED_CURSOR_KEY, "old");
    const result = await memory.pollChanges({ principal: app });
    expect(result.feed?.error).toContain("cursor expired");
    expect(calls).toBe(2);
    expect(await memory.config.storage.getOperation(FEED_CURSOR_KEY)).toBe("old");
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
      'all:["channel:C-team","group:slack:C0ENG","public"]',
      'all:["group:slack:C0ENG","user:ana@acme.test"]',
    ]);
    const readers = async (p: Principal) =>
      (await memory.recall({ principal: p, room: { ...team, members: [member(p)] }, query: "runbook" })).notes
        .length;
    expect([await readers(ana), await readers(bob), await readers(carol)]).toEqual([1, 1, 0]);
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
