import { defineSchedule } from "eve/schedules";
import { job } from "../lib/jobs.js";

// Every 15 minutes: Slack cards for proposals another instance made or decided, and cards that failed to send.
// Cards are normally sent before the propose tool returns; this is the backstop. Does nothing without Slack.
export default defineSchedule({
  cron: "*/15 * * * *",
  async run() {
    await job("cards", async ({ cards }) => cards?.sync());
  },
});
