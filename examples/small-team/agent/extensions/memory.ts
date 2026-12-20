import { fromRoom } from "@dholliday3/open-memory-core";
import memory from "@dholliday3/open-memory-eve";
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
  provider: { untrustedSource: (uri) => uri.startsWith("email:") || uri.startsWith("https://web.") },
});
