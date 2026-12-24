import { describe, expect, it } from "vitest";
import {
  appPrincipal,
  isRefusal,
  keywordSearch,
  memoryStorage,
  type Note,
  openMemory,
} from "../src/index.js";
import type { WriteInput } from "../src/operations.js";
import type { Principal, Room } from "../src/types.js";
import { ana, bob, carol, channel, dm, guest, member, people, smallMemory } from "./fixtures.js";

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

describe("a run with no person behind it", () => {
  const apps = {
    tidy: { reads: ["company" as const], can: ["notes.edit:company"], owner: ana.email },
    alerts: { reads: [], owner: ana.email },
    reader: { reads: ["company" as const], owner: ana.email },
  };
  const tidy = appPrincipal("tidy");
  const run: Room = { kind: "scheduled", owner: tidy };

  it("recalls the company's notes for a schedule, and nobody's own or any channel's", async () => {
    const { memory } = smallMemory({ apps });
    const hours = await save(memory, ana, general, "Weekly hours", { scope: "company" });
    await save(memory, ana, dm(ana), "Weekly mood");
    await save(memory, ana, deals(ana, bob), "Weekly deal", { scope: "channel:C-deals" });
    expect(await titles(memory, tidy, run)).toEqual(["Weekly hours"]);
    const { note } = await memory.edit({ principal: tidy, room: run, noteId: hours.id, body: "9 to 5." });
    expect(note.scope).toBe("company");
    expect(note.audience).toEqual(["public"]);
  });

  it("reads nothing unless it's listed, whatever it calls itself", async () => {
    const { memory } = smallMemory({ apps });
    await save(memory, ana, general, "Weekly hours", { scope: "company" });
    const room = (owner: Principal): Room => ({ kind: "scheduled", owner });
    for (const p of [
      appPrincipal("other"),
      appPrincipal("alerts"),
      { id: "tidy", email: "tidy@elsewhere.test", kind: "app" as const },
      { ...tidy, kind: "user" as const },
      { ...tidy, id: "alerts" },
    ])
      expect(await titles(memory, p, room(p))).toEqual([]);
  });

  it("isn't stopped from being narrow: with someone from outside in the channel, it recalls nothing", async () => {
    const { memory } = smallMemory({ apps });
    await save(memory, ana, general, "Weekly hours", { scope: "company" });
    expect(await titles(memory, tidy, general)).toEqual(["Weekly hours"]);
    const mixed = channel("C-mixed", "public", [member(ana), member(guest, "guest")]);
    expect(await titles(memory, tidy, mixed)).toEqual([]);
  });

  it("does only what `can` lists, keeps no personal note and decides nothing", async () => {
    const { memory } = smallMemory({ apps });
    const write = (id: string, scope?: "company") =>
      memory.write({
        principal: appPrincipal(id),
        room: { kind: "scheduled", owner: appPrincipal(id) },
        title: "Weekly summary",
        body: "x",
        sources: [{ uri: "doc:public/handbook" }],
        ...(scope ? { scope } : {}),
      });
    expect(await code(write("reader", "company"))).toBe("not_granted");
    expect(await code(write("tidy"))).toBe("not_granted");
    expect(await memory.proposals({ principal: tidy })).toEqual({ toDecide: [], mine: [] });
  });

  it("is checked when open-memory starts, so a mistake can't read too much", () => {
    const start = (tidyApp: unknown) =>
      openMemory({ storage: memoryStorage(), people, apps: { tidy: tidyApp } as never });
    expect(() => start({ reads: ["company"], owner: "ana@acme.test" })).not.toThrow();
    for (const bad of [
      { reads: ["everything"], owner: ana.email },
      { reads: ["personal"], owner: ana.email },
      { reads: ["channel:C-deals"], owner: ana.email },
      { reads: ["company"] },
      { owner: ana.email },
      { reads: "company", owner: ana.email },
    ])
      expect(() => start(bad)).toThrow(/apps/);
  });
});

describe("a channel's notes", () => {
  it("are read by whoever is in the channel now: someone who joins gets them, someone who leaves doesn't", async () => {
    let inDeals = [ana, bob];
    const { memory } = smallMemory({
      channelsOf: (p) => (inDeals.some((x) => x.email === p.email) ? ["C-deals"] : []),
    });
    const note = await save(memory, ana, deals(ana, bob), "Weekly deal", {
      scope: "channel:C-deals",
      sources: [{ uri: "conversation:channel:C-deals/m1" }],
    });
    expect([note.scope, note.audience]).toEqual(["channel:C-deals", ["channel:C-deals"]]);
    expect(await titles(memory, carol, dm(carol))).toEqual([]);

    inDeals = [ana, carol];
    expect(await titles(memory, carol, deals(ana, carol))).toEqual(["Weekly deal"]);
    expect(await titles(memory, carol, dm(carol))).toEqual(["Weekly deal"]);
    expect(await titles(memory, bob, dm(bob))).toEqual([]);

    // Its writer has no hold on it either.
    inDeals = [carol];
    expect(await titles(memory, ana, dm(ana))).toEqual([]);
    const edit = memory.edit({ principal: ana, room: dm(ana), noteId: note.id, body: "x" });
    expect(await code(edit)).toBe("not_found");
  });

  it("show in no other channel, public ones included, whoever asks", async () => {
    const { memory } = smallMemory();
    await save(memory, ana, deals(ana, bob), "Weekly deal", { scope: "channel:C-deals" });
    expect(await titles(memory, ana, general)).toEqual([]);
    expect(await titles(memory, ana, channel("C-other", "private", [member(ana), member(bob)]))).toEqual([]);
    expect((await memory.recall({ principal: ana, room: general, query: "" })).index).not.toContain("Weekly");
  });

  it("are written only in that channel", async () => {
    const { memory } = smallMemory();
    for (const room of [dm(ana), general])
      expect(await code(save(memory, ana, room, "Weekly deal", { scope: "channel:C-deals" }))).toBe(
        "bad_request",
      );
  });

  it("stay in the channel when `channelsOf` is missing or fails", async () => {
    for (const channelsOf of [undefined, () => Promise.reject(new Error("Slack is down"))]) {
      const { memory } = smallMemory({ channelsOf });
      await save(memory, ana, deals(ana, bob), "Weekly deal", { scope: "channel:C-deals" });
      expect(await titles(memory, ana, dm(ana))).toEqual([]);
      expect(await titles(memory, ana, deals(ana, bob))).toEqual(["Weekly deal"]);
    }
  });

  it("are all that's recalled when nobody can say who is there", async () => {
    const { memory } = smallMemory();
    await save(memory, ana, deals(ana, bob), "Weekly deal", {
      scope: "channel:C-deals",
      sources: [{ uri: "conversation:channel:C-deals/m1" }],
    });
    await save(memory, ana, general, "Weekly hours", { scope: "company" });
    const r = await memory.recall({ principal: ana, room: channel("C-deals", "private"), query: "weekly" });
    expect(r.notes.map((n) => n.note.title)).toEqual(["Weekly deal"]);
    expect(r.reason).toBe("members_unknown");
  });
});

describe("a personal note its owner allows in channels", () => {
  const own = { inChannels: true, sources: [{ uri: "conversation:dm:ana@acme.test/m1" }] };

  it("is used in a channel for its owner, and marked as theirs", async () => {
    const { memory } = smallMemory();
    await save(memory, ana, dm(ana), "Explain simply", own);
    await save(memory, ana, dm(ana), "Explain nothing about my leave", { sources: own.sources });
    const r = await memory.recall({ principal: ana, room: general, query: "why did the build fail" });
    expect(r.notes.map((n) => [n.note.title, n.own])).toEqual([["Explain simply", true]]);
    expect(r.index).not.toContain("Explain");
  });

  it("isn't used for anyone else, where a guest is present, or where members are unknown", async () => {
    const { memory } = smallMemory();
    await save(memory, ana, dm(ana), "Explain simply", own);
    expect(await titles(memory, bob, general, "explain")).toEqual([]);
    expect(await titles(memory, ana, deals(ana, guest), "explain")).toEqual([]);
    expect(await titles(memory, ana, channel("C-x", "private"), "explain")).toEqual([]);
    expect(await titles(memory, ana, deals(ana, bob), "explain")).toEqual(["Explain simply"]);
  });

  it("is the owner's to allow: no one else, no hook and no other kind of note", async () => {
    const { memory } = smallMemory({
      write: { beforeWrite: (note) => ({ ...note, inChannels: true }) },
    });
    const kept = await save(memory, ana, dm(ana), "Explain simply", { sources: own.sources });
    expect(kept.inChannels).toBeUndefined();
    expect(await titles(memory, ana, general, "explain")).toEqual([]);
    const other = memory.edit({ principal: bob, room: dm(bob), noteId: kept.id, inChannels: true });
    expect(await code(other)).toBe("not_found");
    expect(await code(save(memory, ana, general, "Hours", { scope: "company", inChannels: true }))).toBe(
      "bad_request",
    );
  });

  it("can be taken back", async () => {
    const { memory } = smallMemory();
    const note = await save(memory, ana, dm(ana), "Explain simply", own);
    await memory.edit({ principal: ana, room: dm(ana), noteId: note.id, inChannels: false });
    expect(await titles(memory, ana, general, "explain")).toEqual([]);
  });
});

describe("a private channel's words", () => {
  it("can't reach the company by being edited into the owner's DM note there", async () => {
    const { memory } = smallMemory();
    const note = await save(memory, ana, dm(ana), "Weekly plan", {
      inChannels: true,
      sources: [{ uri: "conversation:dm:ana@acme.test/m1" }],
    });
    const edited = await memory.edit({
      principal: ana,
      room: deals(ana, bob),
      noteId: note.id,
      body: "Acme pays $40.",
    });
    expect(String(edited.note.origin)).toContain("channel:C-deals");
  });
});

describe("keyword search", () => {
  it("finds a word's other English forms, an exact word first", () => {
    const note = (id: string, title: string, body = "") => ({
      note: { id, title, body, tags: [] } as unknown as Note,
    });
    const notes = [
      note("billing", "Billing errors", "Refund the second charge."),
      note("deploys", "Deployments", "Friday is a no."),
      note("billed", "Billed twice"),
      note("umlaut", "Müller", "Kundin seit 2019."),
    ];
    const find = (text: string) => keywordSearch(notes, text, 10).map((h) => h.id);
    expect(find("double billed")).toEqual(["billed", "billing"]);
    expect(find("when do we deploy")).toEqual(["deploys"]);
    expect(find("charges")).toEqual(["billing"]);
    expect(find("müller")).toEqual(["umlaut"]);
    expect(find("policy")).toEqual([]);
  });
});
