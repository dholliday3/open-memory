import { defineSchedule } from "eve/schedules";
import { job } from "../lib/jobs.js";

// Hourly: sends Quarry the full state of the notes, so a push that failed is caught up. Does nothing without
// Quarry's memory source.
export default defineSchedule({
  cron: "0 * * * *",
  async run() {
    await job("push", async ({ pusher }) => pusher?.sync());
  },
});
