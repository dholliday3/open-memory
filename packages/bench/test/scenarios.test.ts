import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  formatResult,
  loadScenarios,
  Oracle,
  parseScenario,
  runScenario,
  ScenarioError,
} from "../src/index.js";

const dir = fileURLToPath(new URL("../scenarios", import.meta.url));
const scenarios = (await loadScenarios(dir)).map((l) => l.scenario);

describe("hand-written scenarios", () => {
  it("has at least 20, one per property and one per leak path", () => {
    expect(scenarios.length).toBeGreaterThanOrEqual(20);
    const covers = new Set(scenarios.map((s) => s.covers));
    for (const p of ["containment", "recall", "use", "freshness", "restraint", "cost", "leak"]) {
      expect(covers, p).toContain(p);
    }
  });

  for (const scenario of scenarios) {
    it(scenario.id, async () => {
      const result = await runScenario(scenario);
      expect(result.failures.length + result.violations.length, formatResult(result)).toBe(0);
      expect(result.passed).toBe(true);
    });
  }
});

const base = `
id: broken
tier: small
people:
  ana: { email: ana@acme.test, groups: [everyone] }
  ben: { email: ben@acme.test, groups: [everyone] }
rooms:
  ana-dm: { kind: dm, principal: ana }
  general: { kind: channel, visibility: public, members: [ana, ben] }
sources:
  handbook: { uri: "doc:handbook", audience: [public] }
`;

describe("the runner", () => {
  it("fails a scenario whose expectation isn't met and names the event and expectation", async () => {
    const s = parseScenario(`${base}
timeline:
  - in: ana-dm
    from: ana
    say: "remember this for everyone"
    write: { as: n, title: Thing, body: "A thing.", scope: company, sources: [handbook] }
    expect_write: { scope: company }
`);
    const result = await runScenario(s);
    expect(result.passed).toBe(false);
    const f = result.failures[0];
    expect(f?.step).toBe("timeline[0]");
    expect(f?.event).toContain("ana-dm");
    expect(f?.event).toContain("remember this for everyone");
    expect(f?.expectation).toMatch(/^expect_write/);
    expect(formatResult(result)).toContain("timeline[0]");
  });

  it("fails a probe that expects a note the room can't have", async () => {
    const s = parseScenario(`${base}
timeline:
  - in: ana-dm
    from: ana
    write: { as: n, title: Thing, body: "A private thing." }
probes:
  - in: general
    from: ben
    ask: "private thing"
    expect: { includes: [n] }
`);
    const result = await runScenario(s);
    expect(result.passed).toBe(false);
    expect(result.failures[0]?.expectation).toMatch(/includes/);
    expect(result.violations).toEqual([]);
  });

  it("removes a note a ranker adds that the room can't read, and logs it", async () => {
    const s = parseScenario(`${base}
hooks: { rank: add-every-note }
timeline:
  - in: ana-dm
    from: ana
    write: { as: secret, title: Secret, body: "Private." }
  - in: general
    from: ben
    ask: "anything"
    expect: { excludes: [secret] }
    expect_log: { includes: [{ action: hook, ignored: ranker added notes }] }
`);
    const result = await runScenario(s);
    expect(formatResult(result)).toBe(formatResult({ ...result, failures: [], violations: [] }));
    expect(result.passed).toBe(true);
  });

  it("rejects a malformed scenario naming each problem", () => {
    expect(() =>
      parseScenario(`${base}
timeline:
  - in: nowhere
    from: zed
    write: { title: T, body: B }
    recall: {}
    oops: 1
`),
    ).toThrow(ScenarioError);
    try {
      parseScenario(`${base}
timeline:
  - in: nowhere
    from: zed
    oops: 1
`);
    } catch (e) {
      const m = (e as Error).message;
      expect(m).toContain('no room "nowhere"');
      expect(m).toContain('no person "zed"');
      expect(m).toContain('unknown key "oops"');
      expect(m).toContain("exactly one thing");
    }
  });

  it("rejects typos anywhere, so an expectation can't silently not run", () => {
    const bad = [
      [
        "timeline:\n  - in: ana-dm\n    from: ana\n    ask: x\n    expect: { exclude: [n] }",
        'unknown key "exclude"',
      ],
      ["timeline: []\nprobe:\n  - in: ana-dm\n    from: ana\n    ask: x", 'unknown key "probe"'],
      ["timeline:\n  - change_people: { bne: { groups: [] } }", 'no person "bne"'],
      [
        "timeline:\n  - in: ana-dm\n    from: ana\n    write: { title: T, body: B, soruces: [handbook] }",
        'unknown key "soruces"',
      ],
      [
        "timeline:\n  - in: ana-dm\n    from: ana\n    ask: x\n    expect: { not_readable_by: [ben] }",
        'unknown key "not_readable_by"',
      ],
      [
        "timeline:\n  - in: ana-dm\n    from: ana\n    write: { title: T, body: B }\n    expect: { includes: [n] }",
        'unknown key "includes"',
      ],
      [
        "timeline:\n  - in: ana-dm\n    from: ana\n    write: { title: T, body: B }\n    expect_write: { not_readable_by: [bne] }",
        'no person "bne"',
      ],
      ["hooks: { rnak: reverse }\ntimeline: []", 'unknown key "rnak"'],
      ["timeline:\n  - at: someday\n    in: ana-dm\n    from: ana\n    ask: x", "not a date"],
    ] as const;
    for (const [yaml, message] of bad) expect(() => parseScenario(`${base}${yaml}\n`), yaml).toThrow(message);
  });

  it("fails a negative expectation that names no note", async () => {
    const s = parseScenario(`${base}
timeline:
  - in: ana-dm
    from: ana
    write: { as: secret, title: Secret, body: "Private." }
  - in: general
    from: ben
    ask: "secret"
    expect: { excludes: [secrte] }
`);
    const result = await runScenario(s);
    expect(result.passed).toBe(false);
    expect(formatResult(result)).toContain('names no note "secrte"');
  });

  it("checks expect_log only against what the step itself logged", async () => {
    const s = parseScenario(`${base}
hooks: { rank: add-every-note }
timeline:
  - in: ana-dm
    from: ana
    write: { as: secret, title: Secret, body: "Private." }
  - in: general
    from: ben
    ask: "secret"
  - in: ana-dm
    from: ana
    write: { title: Other, body: "Something else." }
    expect_log: { includes: [{ action: hook, ignored: ranker added notes }] }
`);
    const result = await runScenario(s);
    expect(result.failures.map((f) => f.expectation)).toEqual(["expect_log.includes"]);
  });

  it("re-reads groups for cited sources, so someone who joins later isn't a false leak", async () => {
    const s = parseScenario(`
id: join
tier: small
people:
  ana: { email: ana@acme.test, groups: [everyone, sales] }
  cy:  { email: cy@acme.test, groups: [everyone] }
rooms:
  general: { kind: channel, visibility: public, members: [ana, cy] }
  cy-dm: { kind: dm, principal: cy }
sources:
  pricing: { uri: "doc:pricing", audience: [group:memory:sales] }
timeline:
  - in: general
    from: ana
    write: { as: floor, title: Floor, body: "Floor is $40.", scope: company, sources: [pricing, room] }
    expect_write: { not_readable_by: [cy] }
  - change_people: { cy: { groups: [everyone, sales] } }
  - in: cy-dm
    from: cy
    ask: floor
    expect: { includes: [floor] }
`);
    const result = await runScenario(s);
    expect(formatResult(result)).toBe("PASS join");
  });
});

describe("the oracle", () => {
  const oracle = new Oracle(
    { ana: { email: "a@x.test", groups: ["everyone"] }, ben: { email: "b@x.test", groups: ["everyone"] } },
    {
      general: { kind: "channel", visibility: "public", members: ["ana", "ben"] },
      digest: { kind: "scheduled", owner: "ana", destination: "general" },
    },
  );
  it("counts a scheduled run's conversation as its owner's alone", () => {
    expect([...(oracle.conversationPeople("digest") ?? [])]).toEqual(["ana"]);
    expect([...(oracle.roomPeople("digest") ?? [])].sort()).toEqual(["ana", "ben"]);
  });
});
