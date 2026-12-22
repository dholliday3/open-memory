import { OpenMemoryError, type Principal } from "@dholliday3/open-memory";
import type { Built } from "./config.js";
import { config, ready } from "./ready.js";

/** Who the schedules run as, as logged. */
export const SCHEDULE: Principal = { id: "eve-schedule", email: "schedule@open-memory.invalid", kind: "app" };

/**
 * Runs a schedule's job on the built open-memory. A config that can't build (no database set yet) is logged and
 * skipped, so an agent deployed before its secrets doesn't fail every run; anything else fails the run.
 */
export async function job(name: string, work: (built: Built) => Promise<unknown>): Promise<void> {
  let built: Built;
  try {
    built = await ready();
  } catch (error) {
    if (error instanceof OpenMemoryError && error.code === "config_error") {
      config().logger?.warn?.(`open-memory ${name} skipped: ${error.message}`, {});
      return;
    }
    throw error;
  }
  try {
    await work(built);
  } finally {
    await built.flush();
  }
}

/**
 * The extension's schedules, for an agent that wants another cadence. eve reads crons at build, so they're
 * constants; override one in a directory mount, for example agent/extensions/memory/schedules/lint.ts:
 * `export default defineSchedule({ ...memorySchedules.lint, cron: "0 14 * * *" })`.
 */
export const memorySchedules = {
  /** Daily at 06:00 UTC: re-checks notes against their sources; findings go to owners. */
  lint: {
    cron: "0 6 * * *",
    async run() {
      await job("lint", ({ memory }) => memory.lint({ principal: SCHEDULE }));
    },
  },
  /** Every 15 minutes (Vercel Hobby's shortest): marks notes stale when a cited source changed in Quarry. */
  changes: {
    cron: "*/15 * * * *",
    async run() {
      await job("changes", async ({ memory }) => {
        if (!memory.config.changes) return;
        const { feed } = await memory.pollChanges({ principal: SCHEDULE });
        // The poll keeps its place and reports a feed it can't read; fail the run, so eve shows it.
        if (feed?.error) throw new Error(`open-memory couldn't read the change feed: ${feed.error}`);
      });
    },
  },
  /**
   * Every 15 minutes: Slack cards for proposals another instance made or decided, and cards that failed to send.
   * Cards normally go out before the propose tool returns; this is the backstop.
   */
  cards: {
    cron: "*/15 * * * *",
    async run() {
      await job("cards", async ({ cards }) => cards?.sync());
    },
  },
  /** Hourly: sends Quarry the full state of the notes, so a push that failed is caught up. */
  push: {
    cron: "0 * * * *",
    async run() {
      await job("push", async ({ pusher }) => pusher?.sync());
    },
  },
} as const;
