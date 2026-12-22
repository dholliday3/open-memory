import { describe, expect, it } from "vitest";
import { DEFAULTS, OpenMemoryError, type OpenMemoryOptions, openMemory } from "../src/index.js";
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
    expect(e.message).toContain('names groups bare, as the shared access config does: "everyone"');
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
    expect(team.config.write.directScopes).toEqual(["personal", "company", "department"]);
    expect(team.config.write.requireSources).toBe(false);
    // Explicit grants override the preset key by key; the rest of the preset stays.
    expect(team.config.grants["notes.approve:dept:sales"]).toEqual(["sales-leads"]);
    expect(team.config.grants["notes.write:personal"]).toEqual(["everyone"]);
    const noCompany = openMemory({ storage: stubStorage(), people, grants: { "notes.write:company": [] } });
    expect(noCompany.config.grants["notes.write:company"]).toEqual([]);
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

  it("reports bad options as the one config error, never a crash", () => {
    const e = errorOf(() =>
      openMemory({
        storage: stubStorage(),
        people,
        tier: "team",
        departments: 5,
        grants: { "notes.approve:dept:sales": ["sales-leads"] },
        lint: { autoApply: "duplicates" },
      } as unknown as OpenMemoryOptions),
    );
    expect(e.fields).toEqual(["departments", "grants.notes.approve:dept:sales", "lint.autoApply"]);
  });

  it("names misspelled options instead of ignoring them", () => {
    const e = errorOf(() =>
      openMemory({
        storage: stubStorage(),
        people,
        teir: "team",
        write: { requireSorces: false },
      } as unknown as OpenMemoryOptions),
    );
    expect(e.fields).toEqual(["teir", "write.requireSorces"]);
  });

  it("checks group names, duplicate emails and the shape of injected objects", () => {
    const e = errorOf(() =>
      openMemory({
        storage: { ...stubStorage(), search: 5 },
        people: {
          U1: { email: "ana@acme.test", groups: ["group:x"] },
          U2: { email: "ANA@acme.test", groups: ["Sales Leads"] },
        },
        grants: { "notes.write:company": [" "] },
        logger: { info: 5 },
        write: { directScopes: ["department"] },
        recall: { rank: { weights: { toString: 1 } } },
      } as unknown as OpenMemoryOptions),
    );
    expect(e.fields).toEqual([
      "people.U1.groups",
      "people.U2.email",
      "people.U2.groups",
      "grants.notes.write:company",
      "logger.info",
      "storage.search",
      "write.directScopes",
      "recall.rank.weights.toString",
    ]);
  });

  it("matches people by email only and hands out groups nobody can change", async () => {
    const m = openMemory({ storage: stubStorage(), people });
    expect(await m.config.groupsOf({ id: "U1", email: "mallory@evil.test", kind: "user" })).toEqual([]);
    expect(await m.config.groupsOf({ id: "constructor", email: "x@acme.test", kind: "user" })).toEqual([]);
    expect(() => m.config.personByEmail("ana@acme.test")?.groups.push("ops")).toThrow(TypeError);
    expect(await m.config.groupsOf({ id: "W9", email: "Ana@Acme.test", kind: "user" })).toEqual([
      "everyone",
      "admins",
    ]);
  });

  it("lets a groups function decide who holds everyone", async () => {
    const m = openMemory({
      storage: stubStorage(),
      groups: (p) => (p.email.endsWith("@acme.test") ? ["everyone", "sales", "sales"] : ["sales"]),
    });
    expect(await m.config.groupsOf({ id: "U1", email: "a@acme.test", kind: "user" })).toEqual([
      "everyone",
      "sales",
    ]);
    expect(await m.config.groupsOf({ id: "G1", email: "g@guest.test", kind: "user" })).toEqual(["sales"]);
  });

  it("leaves the objects you pass in alone and keeps defaults fixed", () => {
    const storage = { ...stubStorage(), cache: {} as Record<string, number> };
    const logger = {
      lines: [] as string[],
      info(m: string) {
        this.lines.push(m);
      },
    };
    openMemory({ storage, people, logger });
    storage.cache.x = 1;
    logger.info("still works");
    expect(logger.lines).toEqual(["still works"]);
    expect(Object.isFrozen(DEFAULTS.weights)).toBe(true);
  });
});
