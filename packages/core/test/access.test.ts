import { describe, expect, it } from "vitest";
import { Access, allOf, canRead, simplify } from "../src/access.js";
import { fromRoom, memoryStorage, openMemory } from "../src/index.js";
import { isAudienceToken } from "../src/note.js";
import { resolveOptions } from "../src/options.js";

const BEN_SALES = 'all:["group:memory:sales","user:ben@acme.test"]';

describe("all-of audience tokens", () => {
  it("are valid only as a JSON list of two or more plain tokens", () => {
    expect(isAudienceToken(BEN_SALES)).toBe(true);
    expect(isAudienceToken('all:["user:ben@acme.test","group:slack:C0ENG","public"]')).toBe(true);
    expect(isAudienceToken("all:[]")).toBe(false);
    expect(isAudienceToken('all:["user:ben@acme.test"]')).toBe(false);
    expect(isAudienceToken(`all:["user:ben@acme.test",${JSON.stringify(BEN_SALES)}]`)).toBe(false);
    expect(isAudienceToken('all:["user:ben@acme.test","everyone"]')).toBe(false);
    expect(isAudienceToken('all:["user:ben@acme.test",1]')).toBe(false);
    expect(isAudienceToken("all:not json")).toBe(false);
    expect(isAudienceToken('all:{"a":"public"}')).toBe(false);
  });

  it("are read only by someone holding every part, and malformed ones by nobody", () => {
    const ben = new Set(["user:ben@acme.test", "public", "group:memory:sales"]);
    const formerBen = new Set(["user:ben@acme.test", "public"]);
    const cy = new Set(["user:cy@acme.test", "public", "group:memory:sales"]);
    expect(canRead([BEN_SALES], [ben])).toBe(true);
    expect(canRead([BEN_SALES], [formerBen])).toBe(false);
    expect(canRead([BEN_SALES], [cy])).toBe(false);
    // Parts compare as single tokens do: emails ignore case, everyone is public.
    expect(canRead(['all:["group:memory:everyone","user:Ben@Acme.test"]'], [formerBen])).toBe(true);
    for (const bad of ["all:[]", "all:nope", 'all:["user:ben@acme.test",7]', 'all:{"x":"public"}'])
      expect(canRead([bad], [ben])).toBe(false);
  });

  it("are written in one normal form, and drop what another token already gives", () => {
    expect(allOf(["user:Ben@Acme.test", "group:memory:sales", "user:ben@acme.test"])).toBe(BEN_SALES);
    expect(allOf(["user:ben@acme.test"])).toBe("user:ben@acme.test");
    // Every holder of a group:memory: token holds public anyway.
    expect(allOf(["public", "group:memory:sales", "user:ben@acme.test"])).toBe(BEN_SALES);
    expect(simplify([BEN_SALES, "user:ben@acme.test"])).toEqual(["user:ben@acme.test"]);
    expect(simplify([BEN_SALES, "group:memory:sales", "user:ana@acme.test"])).toEqual([
      "group:memory:sales",
      "user:ana@acme.test",
    ]);
  });
});

describe("Access.meet", () => {
  const groups: Record<string, string[]> = {
    "ben@acme.test": ["everyone", "sales"],
    "cy@acme.test": ["everyone", "sales"],
    "dee@acme.test": ["everyone"],
  };
  const access = () =>
    new Access(
      resolveOptions({
        storage: memoryStorage(),
        groups: (p) => groups[p.email.toLowerCase()] ?? [],
        // Ben is in the #eng Slack channel today.
        tokens: (p) => (p.email.toLowerCase() === "ben@acme.test" ? ["group:slack:C0ENG"] : []),
      }),
    );

  it("keeps a group checked at read time rather than copying it onto a person", async () => {
    // A private channel of ben and dee, citing a Sales document.
    const room = ["user:ben@acme.test", "user:dee@acme.test"];
    const audience = await access().meet(room, ["group:memory:sales"]);
    expect(audience).toEqual([BEN_SALES]);
    const sales = new Set(["user:ben@acme.test", "public", "group:memory:sales"]);
    expect(canRead(audience, [sales])).toBe(true);
    // Ben leaves Sales: his next read no longer holds the group.
    expect(canRead(audience, [new Set(["user:ben@acme.test", "public"])])).toBe(false);
  });

  it("needs nothing more when the person is named in both, or the company reads both", async () => {
    expect(await access().meet(["user:ben@acme.test"], ["user:Ben@Acme.test", "public"])).toEqual([
      "user:ben@acme.test",
    ]);
    expect(await access().meet(["public"], ["group:memory:sales"])).toEqual(["group:memory:sales"]);
    expect(await access().meet(["user:dee@acme.test"], ["group:memory:sales"])).toEqual([]);
  });

  it("joins the parts of all-of tokens it meets again", async () => {
    const once = await access().meet(["user:ben@acme.test"], ["group:memory:sales"]);
    expect(once).toEqual([BEN_SALES]);
    expect(await access().meet(once, ["group:slack:C0ENG"])).toEqual([
      'all:["group:memory:sales","group:slack:C0ENG","user:ben@acme.test"]',
    ]);
    expect(await access().meet(once, once)).toEqual([BEN_SALES]);
  });
});

describe("narrowed notes, end to end", () => {
  const ana = { id: "U-ana", email: "ana@acme.test", kind: "user" as const };
  const ben = { id: "U-ben", email: "ben@acme.test", kind: "user" as const };
  const setup = (
    known: (uri: string) => string[] | undefined = (u) =>
      u === "doc:pricing" ? ["group:memory:sales"] : undefined,
  ) => {
    const groups: Record<string, string[]> = {
      "ana@acme.test": ["everyone", "sales"],
      "ben@acme.test": ["everyone", "sales"],
    };
    const memory = openMemory({
      storage: memoryStorage(),
      groups: (p) => groups[p.email.toLowerCase()] ?? [],
      audience: fromRoom({ known }),
    });
    const titles = async (who: typeof ana) =>
      (await memory.recall({ principal: who, room: { kind: "dm", principal: who } })).notes.map(
        (r) => r.note.title,
      );
    return { memory, groups, titles };
  };
  const dm = (p: typeof ana) => ({ kind: "dm" as const, principal: p });

  it("takes a note from its writer too when they leave the group it came from", async () => {
    const { memory, groups, titles } = setup();
    const r = await memory.write({
      principal: ana,
      room: dm(ana),
      title: "Pro floor",
      body: "The Pro floor is $40.",
      sources: [{ uri: "doc:pricing" }],
    });
    expect(r.written && r.note.audience).toEqual(['all:["group:memory:sales","user:ana@acme.test"]']);
    expect(r.written && r.narrowedFrom).toBeUndefined();
    expect(await titles(ana)).toEqual(["Pro floor"]);
    groups["ana@acme.test"] = ["everyone"];
    expect(await titles(ana)).toEqual([]);
  });

  it("holds the writer to the group even when another source's readers are unknown", async () => {
    const { memory, groups, titles } = setup();
    const r = await memory.write({
      principal: ana,
      room: dm(ana),
      title: "Pro floor",
      body: "The Pro floor is $40.",
      sources: [{ uri: "doc:pricing" }, { uri: "doc:unknown" }],
    });
    expect(r.written && r.note.audience).toEqual(['all:["group:memory:sales","user:ana@acme.test"]']);
    groups["ana@acme.test"] = ["everyone"];
    expect(await titles(ana)).toEqual([]);
    // She can still forget what she wrote, though she can no longer read it.
    if (!r.written) throw new Error("expected a write");
    await memory.forget({ principal: ana, noteId: r.note.id });
    expect(await memory.config.storage.get(r.note.id)).toBeUndefined();
  });

  it("refuses an edit that would put a group's content into a note read without the group", async () => {
    const { memory } = setup();
    const r = await memory.write({ principal: ana, room: dm(ana), title: "Pro floor", body: "About $40." });
    if (!r.written) throw new Error("expected a write");
    expect(r.note.audience).toEqual(["user:ana@acme.test"]);
    await expect(
      memory.edit({
        principal: ana,
        room: dm(ana),
        noteId: r.note.id,
        change: "fix",
        body: "The Pro floor is $40.",
        sources: [{ uri: "doc:pricing" }],
      }),
    ).rejects.toMatchObject({ code: "audience_too_wide" });
  });

  it("treats a malformed all-of token from a source as nobody's, without crashing", async () => {
    const { memory } = setup(() => ["all:nope", "public"]);
    const r = await memory.write({
      principal: ana,
      room: {
        kind: "channel",
        id: "C-gen",
        visibility: "public",
        members: [ana, ben].map((p) => ({ principal: p, kind: "member" as const })),
      },
      title: "Holidays",
      body: "Closed Dec 24.",
      scope: "company",
      sources: [{ uri: "doc:x" }],
    });
    expect(r.written && r.note.audience).toEqual(["public"]);
    const access = new Access(resolveOptions({ storage: memoryStorage(), groups: () => ["everyone"] }));
    expect(await access.covers(["public"], "all:nope")).toBe(false);
    expect(await access.meet(["user:ana@acme.test"], ["all:nope"])).toEqual([]);
  });
});
