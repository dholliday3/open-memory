import { defineSchedule } from "eve/schedules";
import { job, SCHEDULE } from "../lib/jobs.js";

// Daily at 06:00 UTC: re-checks notes against their sources; findings go to owners. To change the time, override
// it with agent/extensions/memory/schedules/lint.ts.
export default defineSchedule({
  cron: "0 6 * * *",
  async run() {
    await job("lint", ({ memory }) => memory.lint({ principal: SCHEDULE }));
  },
});
