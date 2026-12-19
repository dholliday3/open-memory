import { OpenMemoryError, type Principal } from "@open-memory/core";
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
  await work(built);
}
