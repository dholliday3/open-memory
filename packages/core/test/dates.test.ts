import { describe, expect, it } from "vitest";
import { dayIn, type Note, OpenMemoryError, type OpenMemoryOptions } from "../src/index.js";
import { ana, bob, carol, channel, dm, member, smallMemory } from "./fixtures.js";

const DAY = 86_400_000;
const general = channel("C-general", "public", [member(ana), member(bob), member(carol)]);

async function changed(options: Partial<OpenMemoryOptions> = {}, old: object = {}, fresh: object = {}) {
  const { memory, time } = smallMemory(options);
  const w = await memory.write({
    principal: ana,
    room: general,
    title: "Refund window",
    body: "Refunds within 30 days.",
    scope: "company",
    sources: [{ uri: "doc:public/refunds" }],
    ...old,
  });
  if (!w.written) throw new Error("not written");
  time.advance(10 * DAY);
  const e = await memory.edit({
    principal: ana,
    room: general,
    noteId: w.note.id,
    body: "Refunds within 14 days.",
    change: "fact",
    sources: [{ uri: "doc:public/refunds" }],
    ...fresh,
  });
  return { memory, time, old: e.superseded as Note, note: e.note };
}

describe("dayIn", () => {
  it("gives the day in the time zone, and leaves a plain date alone", () => {
    expect(dayIn("2026-12-30T01:30:00.000Z")).toBe("2026-12-30");
    expect(dayIn("2026-12-30T01:30:00.000Z", "America/New_York")).toBe("2026-12-29");
    expect(dayIn("2026-12-30", "America/New_York")).toBe("2026-12-30");
    // An offset no clock has passes the note format's check, and mustn't stop recall for everyone.
    expect(dayIn("2026-12-17T08:00:00+99:00", "America/New_York")).toBe("2026-12-17");
  });

  it("refuses a time zone that doesn't exist when options are read", () => {
    expect(() => smallMemory({ timezone: "Mars/Olympus" })).toThrow(OpenMemoryError);
  });
});

describe("what a note said before its fact changed", () => {
  it("comes with search, dated, and stays out of recall by default", async () => {
    const { memory, old, note } = await changed();
    const [hit] = await memory.search({ principal: bob, room: dm(bob), query: "refund window" });
    expect(hit?.note.id).toBe(note.id);
    expect(hit?.previous).toEqual({
      id: old.id,
      title: "Refund window",
      body: "Refunds within 30 days.",
      from: "2026-12-17T08:00:00.000Z",
      until: "2026-12-27T08:00:00.000Z",
    });
    const r = await memory.recall({ principal: bob, room: dm(bob), query: "refund window" });
    expect(r.notes[0]?.text).toContain("Saved: 2026-12-27. Checked: 2026-12-27.");
    expect(r.notes[0]?.text).not.toContain("30 days");
  });

  it("can be shown in recall too, or nowhere", async () => {
    const always = await changed({ recall: { previous: "always" } });
    const ask = { principal: bob, room: dm(bob), query: "refund window" };
    expect((await always.memory.recall(ask)).notes[0]?.text).toContain(
      "No longer true. From 2026-12-17 until 2026-12-27 this note said: Refund window: Refunds within 30 days.",
    );
    const off = await changed({ recall: { previous: "off" } });
    expect((await off.memory.search(ask))[0]).not.toHaveProperty("previous");
  });

  it("is only for people who could read the earlier note, even after the new one is shared more widely", async () => {
    const { memory, note } = await changed(
      {
        tier: "team",
        departments: [],
        grants: { "notes.edit:company": ["admins"] },
        recall: { previous: "always" },
      },
      { room: dm(ana), scope: "personal", body: "Refunds within 30 days, says our lawyer's draft." },
      { room: dm(ana) },
    );
    const p = await memory.propose({ principal: ana, noteId: note.id, scope: "company" });
    await memory.decide({ principal: ana, proposalId: p.id, decision: "approve" });
    const ask = { principal: bob, room: dm(bob), query: "refund window" };
    const [hit] = await memory.search(ask);
    expect(hit?.note.id).toBe(note.id);
    expect(hit).not.toHaveProperty("previous");
    expect((await memory.recall(ask)).notes[0]?.text).not.toContain("lawyer");
    // Ana still sees it alone, and not with Bob in the room.
    expect((await memory.search({ ...ask, principal: ana, room: dm(ana) }))[0]?.previous?.body).toContain(
      "lawyer",
    );
    expect((await memory.search({ ...ask, principal: ana, room: general }))[0]).not.toHaveProperty(
      "previous",
    );
  });

  it("never uses the owner's permission for channels, which was for text they replaced", async () => {
    const { memory, note } = await changed(
      { recall: { previous: "always" } },
      { room: dm(ana), scope: "personal", body: "Short, I'm swamped by the reorg.", inChannels: true },
      { room: dm(ana), inChannels: true },
    );
    const ask = { principal: ana, room: general, query: "refund window" };
    const [hit] = await memory.search(ask);
    expect(hit?.note.id).toBe(note.id);
    expect(hit).not.toHaveProperty("previous");
    expect((await memory.recall(ask)).notes[0]?.text).not.toContain("reorg");
    expect((await memory.search({ ...ask, room: dm(ana) }))[0]?.previous?.body).toContain("reorg");
  });

  it("shows the last change only", async () => {
    const { memory, time, note } = await changed();
    time.advance(DAY);
    const sources = [{ uri: "doc:public/refunds" }];
    const body = "Refunds within 7 days.";
    await memory.edit({ principal: ana, room: general, noteId: note.id, body, change: "fact", sources });
    const [hit] = await memory.search({ principal: bob, room: dm(bob), query: "refund window" });
    expect(hit?.previous?.body).toBe("Refunds within 14 days.");
  });

  it("goes with the earlier note when it's forgotten, filtered out, or held a secret", async () => {
    const ask = { principal: ana, room: dm(ana), query: "refund window" };
    const filtered = await changed({ recall: { filter: (n) => !n.body.includes("30") } });
    expect((await filtered.memory.search(ask))[0]).not.toHaveProperty("previous");

    const token = `ghp_${"a1B2".repeat(9)}`;
    const { memory, old } = await changed();
    await memory.config.storage.update(
      { ...old, body: `Use ${token}`, version: old.version + 1 },
      old.version,
    );
    expect((await memory.search(ask))[0]).not.toHaveProperty("previous");
    await memory.config.storage.delete(old.id);
    expect((await memory.search(ask))[0]).not.toHaveProperty("previous");
  });

  it("labels an earlier value that came from outside", async () => {
    const { memory } = await changed(
      { recall: { previous: "always" } },
      { sources: [{ uri: "doc:public/mail", untrusted: true }] },
    );
    const r = await memory.recall({ principal: bob, room: dm(bob), query: "refund window" });
    expect(r.notes[0]).toMatchObject({ untrusted: true, previous: { untrusted: true } });
    expect(r.notes[0]?.text).toContain("Some of its sources came from outside");
  });

  it("gets only the room that every note true now leaves", async () => {
    const { memory } = await changed({ recall: { previous: "always", budget: 320 } });
    await memory.write({
      principal: ana,
      room: general,
      title: "Refund contact",
      body: "Ask Ana.",
      scope: "company",
      sources: [{ uri: "doc:public/refunds" }],
    });
    const r = await memory.recall({ principal: bob, room: dm(bob), query: "refund window" });
    expect(r).toMatchObject({ omitted: 0 });
    expect(r.notes).toHaveLength(2);
    for (const n of r.notes) expect(n).not.toHaveProperty("previous");
  });
});
