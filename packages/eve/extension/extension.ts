import { defineExtension } from "eve/extension";
import { configSchema } from "./lib/config.js";

/**
 * open-memory as an eve extension. Mount it in `agent/extensions/memory.ts`:
 *
 * ```ts
 * import memory from "@dholliday3/open-memory-eve";
 *
 * export default memory({
 *   tier: "team",
 *   databaseUrl: process.env.DATABASE_URL,
 *   people: { U0ANA: { name: "Ana", email: "ana@example.com", groups: ["admins"] } },
 *   slack: { token: process.env.SLACK_BOT_TOKEN, teamId: process.env.SLACK_TEAM_ID },
 * });
 * ```
 *
 * and add the slot in `agent/memory/notes.ts`: `export default notesMemory()` from `@dholliday3/open-memory-eve/memory`.
 * It brings the notes skill and the lint, change-feed, card and Quarry catch-up schedules, creates its tables
 * on first use, and builds nothing until then, so `eve build` needs no secrets.
 */
export default defineExtension({ config: configSchema });
