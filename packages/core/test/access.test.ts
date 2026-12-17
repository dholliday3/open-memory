import { describe, expect, it } from "vitest";
import { Access, allOf, canRead, simplify } from "../src/access.js";
import { memoryStorage } from "../src/index.js";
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
