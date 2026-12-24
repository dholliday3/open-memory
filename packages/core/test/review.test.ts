import { describe, expect, it } from "vitest";
import {
  isRefusal,
  memoryStorage,
  type Note,
  OpenMemoryError,
  type Principal,
  type WriteResult,
} from "../src/index.js";
import { ana, bob, channel, dm, guest, member, smallMemory, user } from "./fixtures.js";

// Regression tests for the M1 adversarial review: each names the finding it covers.

const written = (r: WriteResult): Note => {
  if (!r.written) throw new Error("expected a write");
  return r.note;
};

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (isRefusal(e)) return e.code;
    if (e instanceof OpenMemoryError) return e.code;
    throw e;
  }
  throw new Error("expected an error");
}

const agentFor = (p: Principal): Principal => ({ id: "triage-bot", email: p.email, kind: "agent" });
const outside = channel("C-shared", "public", [member(ana), member(guest, "outside")]);

describe("replayed operations (H1, L3)", () => {
  it("never shares a key between two people an agent acts for", async () => {
    const { memory } = smallMemory();
    await memory.write({
      principal: agentFor(ana),
      room: dm(ana),
      title: "Ana salary",
      body: "200k",
      operationId: "op-1",
    });
    const forBob = await memory.write({
      principal: agentFor(bob),
      room: dm(bob),
      title: "Bob note",
      body: "hello",
      operationId: "op-1",
    });
    expect(written(forBob).body).toBe("hello");
    expect(forBob.written && forBob.replayed).toBeUndefined();
  });

  it("refuses a replay in a room that can't read the note", async () => {
    const { memory } = smallMemory();
    const input = { principal: ana, room: dm(ana), title: "Secret", body: "DM only", operationId: "op-2" };
    await memory.write(input);
    expect(await codeOf(memory.write({ ...input, room: outside }))).toBe("not_found");
  });

  it("refuses an operation id reused for a different request", async () => {
    const { memory } = smallMemory();
    await memory.write({ principal: ana, room: dm(ana), title: "A", body: "1", operationId: "op-3" });
    expect(
      await codeOf(
        memory.write({ principal: ana, room: dm(ana), title: "B", body: "2", operationId: "op-3" }),
      ),
    ).toBe("bad_request");
  });

  it("doesn't bring a forgotten note back on replay", async () => {
    const { memory } = smallMemory();
    const input = { principal: ana, room: dm(ana), title: "Gone", body: "x", operationId: "op-4" };
    const note = written(await memory.write(input));
    await memory.forget({ principal: ana, noteId: note.id });
    expect(await codeOf(memory.write(input))).toBe("not_found");
    expect(await memory.search({ principal: ana, room: dm(ana), query: "Gone" })).toEqual([]);
  });
});

describe("results stay within the room (M1)", () => {
  it("shows only duplicates the whole room may read", async () => {
    const { memory } = smallMemory();
    written(await memory.write({ principal: ana, room: dm(ana), title: "Acme pricing", body: "40% off" }));
    const r = await memory.write({
      principal: ana,
      room: outside,
      title: "Acme pricing",
      body: "list price",
    });
    expect(r.written).toBe(true);
  });

  it("refuses to edit or archive, from a room, a note the room can't read", async () => {
    const { memory } = smallMemory();
    const note = written(await memory.write({ principal: ana, room: dm(ana), title: "Private", body: "x" }));
    expect(await codeOf(memory.edit({ principal: ana, room: outside, noteId: note.id, pinned: true }))).toBe(
      "not_found",
    );
    expect(await codeOf(memory.archive({ principal: ana, room: outside, noteId: note.id }))).toBe(
      "not_found",
    );
  });
});

describe("channel readers (M2)", () => {
  it("treats an empty member list as unknown", async () => {
    const { memory } = smallMemory();
    await memory.write({ principal: ana, room: dm(ana), title: "Mine", body: "x" });
    for (const visibility of ["public", "private"] as const) {
      const r = await memory.recall({
        principal: ana,
        room: channel("C-empty", visibility, []),
        query: "Mine",
      });
      expect(r.reason).toBe("members_unknown");
      expect(r.notes).toEqual([]);
    }
  });

  it("recalls nothing personal in a public channel, whoever is listed", async () => {
    const { memory } = smallMemory();
    await memory.write({ principal: ana, room: dm(ana), title: "Mine", body: "x" });
    const r = await memory.recall({
      principal: ana,
      room: channel("C-solo", "public", [member(ana)]),
      query: "Mine",
    });
    expect(r.notes).toEqual([]);
  });
});

describe("recall.filter covers everything recall shows (M3)", () => {
  it("keeps filtered notes out of the index and search", async () => {
    const { memory } = smallMemory({ recall: { filter: (n) => !n.title.includes("Secret") } });
    await memory.write({ principal: ana, room: dm(ana), title: "Secret layoffs list", body: "x" });
    const r = await memory.recall({ principal: ana, room: dm(ana) });
    expect(r.index).not.toContain("Secret");
    expect((await memory.index({ principal: ana, room: dm(ana) })).text).not.toContain("Secret");
    expect(await memory.search({ principal: ana, room: dm(ana), query: "layoffs" })).toEqual([]);
  });
});

describe("guests stay guests when a note is placed (M4)", () => {
  it("leaves out a room's guest even if groups would call them a member", async () => {
    const con = user("con");
    const { memory } = smallMemory({
      people: undefined,
      groups: (p) => (p.email.endsWith("@acme.test") ? ["everyone"] : []),
    });
    const room = channel("C-proj", "private", [member(ana), member(con, "guest")]);
    const note = written(
      await memory.write({
        principal: ana,
        room,
        title: "Plan",
        body: "company only",
        scope: "company",
        sources: [{ uri: "doc:public/plan" }],
      }),
    );
    expect(note.scope).toBe("personal");
    expect(note.audience.sort()).toEqual(['all:["channel:C-proj","public"]', "user:ana@acme.test"]);
    for (const where of [dm(con), room])
      expect((await memory.recall({ principal: con, room: where, query: "Plan" })).notes).toEqual([]);
  });
});

describe("hooks and edits can't move a note sideways (L1, L4)", () => {
  it("re-checks the grant for a scope a hook narrowed to", async () => {
    const { memory } = smallMemory({
      tier: "team",
      departments: ["hr"],
      write: { beforeWrite: (n) => ({ ...n, scope: "department:hr" }) },
    });
    const general = channel("C-general", "public", [member(ana), member(bob)]);
    expect(
      await codeOf(
        memory.write({
          principal: bob,
          room: general,
          title: "Hiring",
          body: "x",
          scope: "company",
          sources: [{ uri: "doc:public/hiring" }],
        }),
      ),
    ).toBe("not_granted");
  });

  it("refuses a changed fact from a room that can't read the whole note", async () => {
    const { memory } = smallMemory();
    const general = channel("C-general", "public", [member(ana), member(bob)]);
    const note = written(
      await memory.write({
        principal: ana,
        room: general,
        title: "Office hours",
        body: "9 to 6.",
        scope: "company",
        sources: [{ uri: "doc:public/hours" }],
      }),
    );
    expect(
      await codeOf(
        memory.edit({
          principal: ana,
          room: dm(ana),
          noteId: note.id,
          body: "8 to 4.",
          change: "fact",
          sources: [{ uri: "doc:public/hours-v2" }],
        }),
      ),
    ).toBe("audience_too_wide");
    const r = await memory.recall({ principal: bob, room: dm(bob), query: "Office hours" });
    expect(r.notes.map((n) => n.note.body)).toEqual(["9 to 6."]);
  });
});

describe("forget takes the replaced versions with it (L2)", () => {
  it("deletes the older versions the caller owns", async () => {
    const { memory } = smallMemory();
    const old = written(
      await memory.write({ principal: ana, room: dm(ana), title: "Code", body: "old secret" }),
    );
    const r = await memory.edit({
      principal: ana,
      room: dm(ana),
      noteId: old.id,
      body: "new",
      change: "fact",
    });
    await memory.forget({ principal: ana, noteId: r.note.id });
    const forgotten = (await memory.log()).filter((e) => e.action === "forget").map((e) => e.noteId);
    expect(forgotten.sort()).toEqual([old.id, r.note.id].sort());
  });

  it("can be tried again when it stops half way, leaving nothing behind", async () => {
    const storage = memoryStorage();
    const { memory } = smallMemory({ storage });
    const mine = { principal: ana, room: dm(ana) };
    const old = written(await memory.write({ ...mine, title: "Code", body: "old secret" }));
    const { note } = await memory.edit({ ...mine, noteId: old.id, body: "new", change: "fact" });
    const remove = storage.delete;
    let calls = 0;
    storage.delete = async (id) => {
      if (++calls === 2) throw new Error("connection lost");
      return remove(id);
    };
    await expect(memory.forget({ principal: ana, noteId: note.id })).rejects.toThrow("connection lost");
    await memory.forget({ principal: ana, noteId: note.id });
    expect(await storage.list()).toEqual([]);
  });
});

describe("bad input and failing plug-ins (L5, L6)", () => {
  it("answers bad_request for malformed calls", async () => {
    const { memory } = smallMemory();
    const call = memory as unknown as Record<string, (i: unknown) => Promise<unknown>>;
    expect(
      await codeOf(
        call.write?.({ principal: { id: "x" }, room: dm(ana), title: "t", body: "b" }) as Promise<unknown>,
      ),
    ).toBe("bad_request");
    expect(await codeOf(call.recall?.({ principal: ana, room: null }) as Promise<unknown>)).toBe(
      "bad_request",
    );
    expect(await codeOf(call.search?.({ principal: ana, room: dm(ana), query: 5 }) as Promise<unknown>)).toBe(
      "bad_request",
    );
    expect(
      await codeOf(
        memory.write({
          principal: ana,
          room: dm(ana),
          title: "t",
          body: "b",
          tags: "abc" as unknown as string[],
        }),
      ),
    ).toBe("bad_request");
    expect(
      await codeOf(
        memory.write({
          principal: ana,
          room: dm(ana),
          title: "t",
          body: "b",
          sources: [{ uri: "u", citedAt: "lol" }],
        }),
      ),
    ).toBe("bad_request");
  });

  it("falls back to the default order when a ranker throws, and drops repeats", async () => {
    let calls = 0;
    const { memory } = smallMemory({
      recall: {
        rank: (c) => {
          calls++;
          if (calls === 1) throw new Error("boom");
          return [...c, ...c];
        },
      },
    });
    await memory.write({ principal: ana, room: dm(ana), title: "Ranked", body: "x" });
    expect((await memory.recall({ principal: ana, room: dm(ana), query: "Ranked" })).notes).toHaveLength(1);
    expect((await memory.recall({ principal: ana, room: dm(ana), query: "Ranked" })).notes).toHaveLength(1);
  });

  it("treats a groups resolver that throws as no groups", async () => {
    let fail = false;
    const { memory } = smallMemory({
      people: undefined,
      groups: () => {
        if (fail) throw new Error("down");
        return ["everyone"];
      },
    });
    const general = channel("C-general", "public", [member(ana), member(bob)]);
    await memory.write({
      principal: ana,
      room: general,
      title: "Holiday",
      body: "x",
      scope: "company",
      sources: [{ uri: "doc:public/holiday" }],
    });
    fail = true;
    const r = await memory.recall({ principal: bob, room: dm(bob), query: "Holiday" });
    expect(r.notes).toEqual([]);
  });
});

describe("second review round", () => {
  const deals = channel("C-deals", "private", [member(ana), member(bob)]);
  const general = channel("C-general", "public", [member(ana), member(bob)]);

  it("refuses a changed fact whose source is narrower than the note's readers", async () => {
    const { memory } = smallMemory();
    const note = written(
      await memory.write({
        principal: ana,
        room: deals,
        title: "Deal floor",
        body: "10%",
        scope: "company",
        sources: [{ uri: "doc:public/deals" }],
      }),
    );
    expect(note.audience).toEqual(['all:["channel:C-deals","public"]']);
    expect(
      await codeOf(
        memory.edit({
          principal: ana,
          room: dm(ana),
          noteId: note.id,
          body: "secret from DM",
          change: "fact",
          sources: [{ uri: "conversation:dm:ana@acme.test/m1" }],
        }),
      ),
    ).toBe("audience_too_wide");
    const r = await memory.recall({ principal: bob, room: dm(bob), query: "Deal floor" });
    expect(r.notes.map((n) => n.note.body)).toEqual(["10%"]);
  });

  it("ignores and logs a beforeWrite that moves a note's scope during an edit", async () => {
    let editing = false;
    const { memory } = smallMemory({
      write: { beforeWrite: (n) => (editing ? { ...n, scope: "personal" } : n) },
    });
    const note = written(
      await memory.write({
        principal: ana,
        room: general,
        title: "Holidays",
        body: "Dec 24",
        scope: "company",
        sources: [{ uri: "doc:public/holidays" }],
      }),
    );
    editing = true;
    const r = await memory.edit({
      principal: ana,
      room: general,
      noteId: note.id,
      body: "Dec 23",
      change: "fact",
      sources: [{ uri: "doc:public/holidays-v2" }],
    });
    expect(r.note.scope).toBe("company");
    expect(r.note.audience).toEqual(["public"]);
    const hooks = (await memory.log()).filter((e) => e.action === "hook");
    expect(hooks.map((e) => e.detail?.ignored)).toContain("changed scope on an edit");
  });

  it("lets an agent acting for someone read and retry like that person", async () => {
    const { memory } = smallMemory();
    const bot = agentFor(ana);
    const input = {
      principal: bot,
      room: general,
      title: "Launch date",
      body: "Jan 5",
      scope: "company" as const,
      sources: [{ uri: "doc:public/launch" }],
      operationId: "step-1",
    };
    const first = written(await memory.write(input));
    expect(first.scope).toBe("company");
    const again = await memory.write(input);
    expect(again.written && again.replayed).toBe(true);
    const r = await memory.recall({ principal: bot, room: dm(ana), query: "Launch date" });
    expect(r.notes.map((n) => n.note.id)).toEqual([first.id]);
  });

  it("hides notes recall.filter drops from duplicate checks", async () => {
    const { memory } = smallMemory({ recall: { filter: (n) => !n.tags.includes("hr") } });
    await memory.write({ principal: ana, room: dm(ana), title: "Reviews", body: "names", tags: ["hr"] });
    const r = await memory.write({ principal: ana, room: dm(ana), title: "Reviews", body: "other" });
    expect(r.written).toBe(true);
  });
});
