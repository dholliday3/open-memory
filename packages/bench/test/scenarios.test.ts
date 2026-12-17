import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { formatResult, loadScenarios, parseScenario, runScenario, ScenarioError } from "../src/index.js";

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
});
