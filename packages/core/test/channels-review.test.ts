import { describe, expect, it } from "vitest";
import {
  appPrincipal,
  channelScope,
  fromRoom,
  isRefusal,
  memoryStorage,
  type Note,
  roomKey,
} from "../src/index.js";
import type { WriteInput } from "../src/operations.js";
import type { Principal, Room } from "../src/types.js";
import { ana, bob, carol, channel, dm, guest, member, smallMemory } from "./fixtures.js";

// Ways around the rules for channels, runs with no person and own notes, each found by trying to break them.

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    if (isRefusal(e) || (e instanceof Error && "code" in e)) return String((e as { code: string }).code);
    throw e;
  }
  throw new Error("expected a refusal");
};
type Memory = ReturnType<typeof smallMemory>["memory"];
const save = async (
  memory: Memory,
  principal: Principal,
  room: Room,
  title: string,
  rest: Partial<WriteInput> = {},
): Promise<Note> => {
  const sources = [{ uri: "doc:public/handbook" }];
  const r = await memory.write({ principal, room, title, body: `${title}, in full.`, sources, ...rest });
  if (!r.written) throw new Error("expected a write");
  return r.note;
};
const titles = async (memory: Memory, principal: Principal, room: Room, query = "weekly") =>
  (await memory.recall({ principal, room, query })).notes.map((n) => n.note.title).sort();

const general = channel("C-general", "public", [member(ana), member(bob), member(carol)]);
const deals = (...who: Principal[]) =>
  channel(
    "C-deals",
    "private",
    who.map((p) => member(p, p === guest ? "guest" : "member")),
  );
const saidInDeals = [{ uri: "conversation:channel:C-deals/m1" }];
const saidInDm = [{ uri: "conversation:dm:ana@acme.test/m1" }];

describe("a run with no person", () => {
  const tidyApp = {
    reads: ["company" as const],
    can: ["notes.edit:company", "notes.write:company", "notes.write:channel"],
    owner: ana.email,
  };
  const tidy = appPrincipal("tidy");

  it("writes only for people who can read all it reads, in a channel too", async () => {
    const sales = { reads: ["department:sales" as const], can: ["notes.write:company"], owner: ana.email };
    const { memory } = smallMemory({
      tier: "team",
      departments: ["sales"],
      people: undefined,
      groups: (p) => (p.email.endsWith("@acme.test") ? ["everyone"] : []),
      apps: { sales, tidy: tidyApp },
    });
    const wide = save(memory, appPrincipal("sales"), general, "Weekly quota", { scope: "company" });
    expect(await code(wide)).toBe("audience_too_wide");
    const digest = await save(memory, tidy, deals(ana, bob), "Weekly digest", {
      scope: "channel:C-deals",
      sources: saidInDeals,
    });
    expect(digest.audience).toEqual(['all:["channel:C-deals","public"]']);
    expect(await titles(memory, ana, deals(ana, bob))).toEqual(["Weekly digest"]);
    // A guest who joins later can't read the company's notes, which the digest may repeat.
    expect(await titles(memory, ana, deals(ana, guest))).toEqual([]);
  });

  it("can't carry a private channel it posts in to the company", async () => {
    const { memory } = smallMemory({ apps: { tidy: tidyApp } });
    const hours = await save(memory, ana, general, "Weekly hours", { scope: "company" });
    await save(memory, ana, deals(ana, bob), "Weekly deal", { scope: "channel:C-deals" });
    const posting: Room = { kind: "scheduled", owner: tidy, destination: deals(ana, bob) };
    for (const room of [posting, { ...posting, destination: posting } as Room]) {
      expect(await titles(memory, tidy, room)).toEqual(["Weekly deal", "Weekly hours"]);
      const copy = save(memory, tidy, room, "Weekly copy", { scope: "company" });
      expect(await code(copy)).toBe("audience_too_wide");
      const edit = memory.edit({ principal: tidy, room, noteId: hours.id, body: "Acme pays $40." });
      expect(await code(edit)).toBe("audience_too_wide");
    }
  });

  it("may cite a document its owner can look up, and only if it reads it too", async () => {
    const asked: string[] = [];
    const { memory } = smallMemory({
      apps: { tidy: tidyApp },
      // A source system knows people, not runs.
      audience: {
        async audienceOf(sources, { principal, roomAudience }) {
          asked.push(principal.email);
          return sources.map((s) => {
            if (s.uri.startsWith("conversation:")) return roomAudience;
            if (principal.email !== ana.email) return "unknown";
            return s.uri === "doc:open" ? ["public"] : [`user:${ana.email}`];
          });
        },
      },
    });
    const run: Room = { kind: "scheduled", owner: tidy };
    const cite = (title: string, uri: string) =>
      save(memory, tidy, run, title, { scope: "company", sources: [{ uri }] });
    expect((await cite("Weekly open", "doc:open")).scope).toBe("company");
    expect(await code(cite("Weekly secret", "doc:anas"))).toBe("audience_too_wide");
    expect(new Set(asked)).toEqual(new Set([ana.email]));
  });

  it("holds nothing when misspelled, even if the groups function calls everyone a member", async () => {
    const { memory } = smallMemory({
      apps: { tidy: tidyApp },
      people: undefined,
      groups: () => ["everyone"],
    });
    await save(memory, ana, general, "Weekly hours", { scope: "company" });
    await save(memory, ana, deals(ana, bob), "Weekly deal", {
      scope: "channel:C-deals",
      sources: saidInDeals,
    });
    for (const p of [
      appPrincipal("tidyy"),
      { ...tidy, kind: "user" as const },
      { ...tidy, email: "TIDY@app.invalid" },
    ]) {
      expect(await titles(memory, p, { kind: "scheduled", owner: p })).toEqual([]);
      expect(await titles(memory, p, channel("C-deals", "private"))).toEqual([]);
      expect(await code(save(memory, p, general, "Weekly x", { scope: "company" }))).toBe(
        "audience_too_wide",
      );
    }
  });
});

describe("a person's own scheduled run in a private channel", () => {
  it("rests on that channel, so it isn't their own words elsewhere", async () => {
    const { memory } = smallMemory();
    const room: Room = { kind: "scheduled", owner: ana, destination: deals(ana, bob) };
    const mine = await save(memory, ana, room, "Weekly Acme", { inChannels: true });
    expect(String(mine.origin)).toContain("channel:C-deals");
    expect(await titles(memory, ana, general, "acme")).toEqual([]);
  });

  it("still keeps a personal note when they aren't in that channel", async () => {
    const { memory } = smallMemory({ channelsOf: undefined });
    const room: Room = { kind: "scheduled", owner: ana, destination: deals(bob, carol) };
    expect((await save(memory, ana, room, "Weekly mine")).scope).toBe("personal");
  });
});

describe("a channel's notes", () => {
  it("never mix two rooms whose ids look alike", async () => {
    const { memory } = smallMemory({ channelsOf: (p) => (p.email === bob.email ? ["a%20b"] : ["a b"]) });
    await save(memory, ana, channel("a b", "private", [member(ana)]), "Weekly deal", {
      scope: channelScope("a b"),
    });
    expect(await titles(memory, ana, dm(ana))).toEqual(["Weekly deal"]);
    expect(await titles(memory, bob, dm(bob))).toEqual([]);
    // A room whose id starts with this one's isn't a thread of it.
    const uri = `conversation:${roomKey(channel("C-general/x", "private"))}/m1`;
    const note = await save(memory, ana, general, "Weekly y", { scope: "company", sources: [{ uri }] });
    expect(note.scope).toBe("personal");
  });

  it("can be forgotten from the channel when nobody can say which channels a person is in", async () => {
    const { memory } = smallMemory({ channelsOf: undefined });
    const room = deals(ana, bob);
    const note = await save(memory, ana, room, "Weekly deal", { scope: "channel:C-deals" });
    expect(await code(memory.forget({ principal: ana, noteId: note.id }))).toBe("not_found");
    await memory.forget({ principal: ana, noteId: note.id, room });
    expect(await titles(memory, ana, room)).toEqual([]);
  });

  it("leave a note saved for named people before the upgrade correctable where it was written", async () => {
    const storage = memoryStorage();
    const { memory } = smallMemory({ storage });
    const note = await save(memory, ana, dm(ana), "Weekly plan");
    const named = [`user:${ana.email}`, `user:${bob.email}`];
    await storage.update({ ...note, audience: named, origin: named, version: 2 }, 1);
    const fix = memory.edit({
      principal: ana,
      room: deals(ana, bob),
      noteId: note.id,
      body: "Fixed.",
    });
    expect((await fix).note.audience).toEqual(named);
  });
});

describe("a personal note allowed in channels", () => {
  const own = { inChannels: true, sources: saidInDm };

  it("needs allowing again once its text changes, and only alone with the agent", async () => {
    const { memory } = smallMemory();
    const note = await save(memory, ana, dm(ana), "Explain simply", own);
    const edit = (room: Room, rest: object) =>
      memory.edit({ principal: ana, room, noteId: note.id, ...rest });
    expect((await edit(dm(ana), { pinned: true })).note.inChannels).toBe(true);
    expect((await edit(dm(ana), { body: "I'm interviewing." })).note.inChannels).toBeUndefined();
    expect(await titles(memory, ana, general, "explain")).toEqual([]);

    // With only Ana in a private channel her note is readable there, but it can't be allowed from there.
    const alone = channel("C-solo", "private", [member(ana)]);
    expect(await code(edit(alone, { inChannels: true }))).toBe("bad_request");
    expect((await edit(dm(ana), { inChannels: true })).note.inChannels).toBe(true);
    const fact = await edit(dm(ana), { change: "fact", body: "I'm leaving.", sources: saidInDm });
    expect(fact.note.inChannels).toBeUndefined();
  });

  it("stays tied to a document for named people, however a new fact repeats its text", async () => {
    const memos = [`user:${ana.email}`, `user:${bob.email}`];
    for (const readers of [memos, [`user:${ana.email}`]])
      for (const repeat of [
        {},
        { body: "same" },
        { body: "spaced" },
        { title: "same" },
        { title: "same", body: "same" },
      ]) {
        const { memory } = smallMemory({
          audience: fromRoom({ known: (uri) => (uri === "doc:memo" ? readers : undefined) }),
        });
        const note = await save(memory, ana, dm(ana), "Explain the memo", {
          inChannels: true,
          sources: [...saidInDm, { uri: "doc:memo" }],
        });
        const { note: fact } = await memory.edit({
          principal: ana,
          room: dm(ana),
          noteId: note.id,
          change: "fact",
          sources: saidInDm,
          ...("title" in repeat ? { title: note.title } : { title: "Explain another" }),
          ...("body" in repeat || !("title" in repeat)
            ? { body: repeat.body === "spaced" ? `${note.body} \n` : note.body }
            : { body: "New text." }),
          inChannels: true,
        });
        expect(await titles(memory, ana, general, "explain")).toEqual([]);
        expect(await code(memory.propose({ principal: ana, noteId: fact.id, scope: "company" }))).toBe(
          "audience_too_wide",
        );
      }
  });

  it("doesn't become its owner's own words by being edited where they're alone", async () => {
    const storage = memoryStorage();
    const { memory } = smallMemory({ storage });
    const note = await save(memory, ana, dm(ana), "Explain the deal");
    const heard = [`user:${ana.email}`, `user:${bob.email}`];
    await storage.update({ ...note, origin: heard, version: 2 }, 1);
    const solo = channel("C-solo", "private", [member(ana)]);
    await memory.edit({ principal: ana, room: solo, noteId: note.id, tags: ["deal"] });
    const share = memory.propose({ principal: ana, noteId: note.id, scope: "company" });
    expect(await code(share)).toBe("audience_too_wide");
  });

  it("can still be proposed after its owner corrects it in a public channel", async () => {
    const { memory } = smallMemory();
    const note = await save(memory, ana, dm(ana), "Explain hours", own);
    await memory.edit({ principal: ana, room: general, noteId: note.id, tags: ["hours"] });
    const p = await memory.propose({ principal: ana, noteId: note.id, scope: "company" });
    expect(p.targetScope).toBe("company");
  });

  it("doesn't shed a private document by becoming a new fact", async () => {
    const { memory } = smallMemory({
      people: undefined,
      groups: (p) => (p.email === ana.email ? ["everyone", "hr"] : ["everyone"]),
      audience: fromRoom({ known: (uri) => (uri === "doc:hr" ? ["group:memory:hr"] : undefined) }),
    });
    const note = await save(memory, ana, dm(ana), "Explain layoffs", {
      inChannels: true,
      sources: [{ uri: "doc:hr" }],
    });
    expect(await titles(memory, ana, general, "explain")).toEqual([]);
    await memory.edit({
      principal: ana,
      room: dm(ana),
      noteId: note.id,
      change: "fact",
      title: "Explain changes",
      sources: [{ uri: "conversation:dm:ana@acme.test" }],
      inChannels: true,
    });
    expect(await titles(memory, ana, general, "explain")).toEqual([]);
  });
});
