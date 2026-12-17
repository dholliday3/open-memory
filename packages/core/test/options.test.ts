import { describe, expect, it } from "vitest";
import { OpenMemoryError, type OpenMemoryOptions, openMemory } from "../src/index.js";
import { stubStorage } from "./stub-storage.js";

const people = { U1: { name: "Ana", email: "ana@acme.test", groups: ["admins"] } };

function errorOf(fn: () => unknown): OpenMemoryError {
  try {
    fn();
  } catch (e) {
    if (e instanceof OpenMemoryError) return e;
    throw e;
  }
  throw new Error("expected an OpenMemoryError");
}

describe("openMemory options", () => {
  it("reports every bad field in one error", () => {
    const e = errorOf(() =>
      openMemory({
        storage: { get: "nope" },
        tier: "huge",
        people: { U1: { name: "Ana", groups: ["admins"] } },
        grants: { "notes.write:company": ["group:everyone"], "notes.approve:dept:sales": ["sales-leads"] },
        recall: { k: 0, includeStale: "sometimes" },
        lint: { checks: ["spelling"] },
      } as unknown as OpenMemoryOptions),
    );
    expect(e.code).toBe("config_error");
    expect(e.fields).toEqual(
      expect.arrayContaining([
        "storage.get",
        "storage.list",
        "tier",
        "people.U1.email",
        "grants.notes.write:company",
        "grants.notes.approve:dept:sales",
        "recall.k",
        "recall.includeStale",
        "lint.checks",
      ]),
    );
    expect(e.message).toContain('names groups bare, as Dwight\'s access config does: "everyone"');
  });

  it("requires storage and a groups source", () => {
    const e = errorOf(() => openMemory({} as OpenMemoryOptions));
    expect(e.fields).toEqual(["storage", "people"]);
  });

  it("refuses departments in the small tier and model-assisted options without a model", () => {
    const e = errorOf(() =>
      openMemory({
        storage: stubStorage(),
        people,
        departments: ["sales"],
        recall: { timeAware: true },
        index: { contextualPrefix: true },
      }),
    );
    expect(e.fields).toEqual(["departments", "recall.timeAware", "index.contextualPrefix"]);
  });

  it("applies the tier preset, and explicit options win", () => {
    const small = openMemory({ storage: stubStorage(), people });
    expect(small.config.write.directScopes).toEqual(["personal", "company"]);
    expect(small.config.grants["notes.write:company"]).toEqual(["everyone"]);

    const team = openMemory({
      storage: stubStorage(),
      people,
      tier: "team",
      departments: ["sales"],
      grants: { "notes.approve:dept:sales": ["sales-leads"] },
      write: { requireSources: false },
    });
    expect(team.config.write.directScopes).toEqual(["personal"]);
    expect(team.config.write.requireSources).toBe(false);
    expect(team.config.grants).toEqual({ "notes.approve:dept:sales": ["sales-leads"] });
  });

  it("leaves grants for other tools in the shared access config alone", () => {
    const m = openMemory({ storage: stubStorage(), people, grants: { shell: ["admins"] } });
    expect(m.config.grants.shell).toEqual(["admins"]);
  });

  it("gives two instances in one process nothing in common", async () => {
    const options = { storage: stubStorage(), people: structuredClone(people) };
    const a = openMemory(options);
    const b = openMemory(options);
    options.people.U1.groups.push("ops");
    expect(() => a.config.grants["notes.write:company"]?.push("ops")).toThrow(TypeError);
    expect(b.config.grants["notes.write:company"]).toEqual(["everyone"]);
    expect(await b.config.groupsOf({ id: "U1", email: "ana@acme.test", kind: "user" })).toEqual([
      "everyone",
      "admins",
    ]);
    const seen: string[] = [];
    a.on("write", () => seen.push("a"));
    expect(seen).toEqual([]);
  });
});
