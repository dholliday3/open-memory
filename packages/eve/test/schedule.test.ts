import { describe, expect, it } from "vitest";
import { lintSchedule, memorySkill, memorySkillText } from "../extension/lib/runtime.js";
import { smallMemory } from "./fakes.js";

describe("lintSchedule", () => {
  it("runs lint as an app on the schedule and hands back the result", async () => {
    const memory = smallMemory();
    const results: unknown[] = [];
    const schedule = lintSchedule({
      memory,
      timezone: "America/Los_Angeles",
      onResult: (r) => void results.push(r),
    });
    expect(schedule.cron).toBe("0 6 * * *");
    expect(schedule.timezone).toBe("America/Los_Angeles");
    // biome-ignore lint/suspicious/noExplicitAny: the run handler ignores its arguments
    await (schedule.run as any)?.({});
    expect(results).toEqual([expect.objectContaining({ findings: [], markedStale: [] })]);
  });

  it("refuses to run as a person", () => {
    expect(() =>
      lintSchedule({ memory: smallMemory(), principal: { id: "U1", email: "a@acme.test", kind: "user" } }),
    ).toThrow(/app principal/);
  });
});

describe("memorySkill", () => {
  it("names the slot's tools", () => {
    expect(memorySkillText("team")).toContain("`team__write`");
    expect(memorySkill().content).toContain("`notes__search`");
  });
});
