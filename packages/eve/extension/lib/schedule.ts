import type { LintCheck, LintResult, OpenMemory, Principal } from "@dholliday3/open-memory-core";
import { defineSchedule } from "eve/schedules";

export interface LintScheduleOptions {
  memory: OpenMemory;
  /** Cron in `timezone`. Default every day at 06:00. */
  cron?: string;
  timezone?: string;
  /** The checks to run; default the instance's `lint.checks`. */
  checks?: LintCheck[];
  /** Who runs it, as logged. Default an app principal named `eve-lint`. */
  principal?: Principal;
  /** Called with each run's result, for logs or a digest. Findings already went to `lint.onFinding`. */
  onResult?: (result: LintResult) => void | Promise<void>;
}

/**
 * An eve schedule that runs open-memory's lint: notes whose sources changed are marked stale, and
 * findings go to their owners through `lint.onFinding` (for Slack, `slackFindings`). Default export it
 * from a file in `agent/schedules/`. It runs no model turn and costs nothing but the source reads.
 */
export function lintSchedule(options: LintScheduleOptions) {
  const principal = options.principal ?? { id: "eve-lint", email: "lint@open-memory.invalid", kind: "app" };
  if (principal.kind !== "app") throw new Error('lintSchedule runs as an app principal (kind: "app").');
  return defineSchedule({
    cron: options.cron ?? "0 6 * * *",
    ...(options.timezone ? { timezone: options.timezone } : {}),
    async run() {
      const result = await options.memory.lint({
        principal,
        ...(options.checks ? { checks: options.checks } : {}),
      });
      await options.onResult?.(result);
    },
  });
}
