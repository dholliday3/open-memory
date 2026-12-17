import { openMemoryProvider } from "@open-memory/eve";
import { defineMemory } from "eve/memory";
import { memory, people } from "#lib/team.js";

export default defineMemory({
  description: "Team notes: decisions, preferences, procedures and who owns what.",
  // One company per deployment. open-memory filters by audience inside it.
  scope: "acme",
  provider: openMemoryProvider({
    memory,
    people,
    untrustedSource: (uri) => uri.startsWith("email:") || uri.startsWith("https://web."),
  }),
});
