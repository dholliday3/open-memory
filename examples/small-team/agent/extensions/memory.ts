import { fromRoom } from "@dholliday3/open-memory";
import memory from "@dholliday3/open-memory-eve";
import { isScheduleAuth } from "eve/schedules";
import { people } from "#lib/team.js";

// Notes live as Markdown files in this folder. Self-hosted only, on a persistent volume: point MEMORY_DIR at it.
export default memory({
  tier: "small",
  dir: process.env.MEMORY_DIR ?? ".eve/memory",
  people,
  // The team's public docs site counts as readable by everyone; any other link is unknown.
  audience: fromRoom({
    known: (uri) => (uri.startsWith("https://docs.acme.test/") ? ["public"] : undefined),
  }),
  // The agent's own schedules have no person behind them: this is all they read, and what they may change.
  apps: { weekly: { reads: ["company"], can: ["notes.edit:company"], owner: people.ana.email } },
  provider: {
    app: (caller) => (isScheduleAuth(caller) ? "weekly" : undefined),
    untrustedSource: (uri) => uri.startsWith("email:") || uri.startsWith("https://web."),
  },
});
