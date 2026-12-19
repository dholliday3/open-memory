import { defineSchedule } from "eve/schedules";
import { job, SCHEDULE } from "../lib/jobs.js";

// Every 15 minutes (Vercel Hobby's shortest): marks notes stale when a cited source changed in Quarry. Does
// nothing without Quarry. For a shorter interval, override it with agent/extensions/memory/schedules/changes.ts.
export default defineSchedule({
  cron: "*/15 * * * *",
  async run() {
    await job("changes", async ({ memory }) => {
      if (memory.config.changes) await memory.pollChanges({ principal: SCHEDULE });
    });
  },
});
