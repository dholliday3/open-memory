import { fromRoom, openMemory } from "@open-memory/core";
import { files } from "@open-memory/files";

/**
 * Who works here, keyed by the id each channel gives. In Slack that's the user id (U…); here it's
 * the demo caller's id. Their email is how open-memory names them.
 */
export const people = {
  ana: { name: "Ana", email: "ana@acme.test", groups: ["admins"] },
  bob: { name: "Bob", email: "bob@acme.test", groups: [] },
};

/** Notes live as Markdown files in this folder; point MEMORY_DIR elsewhere to keep them. */
export const memory = openMemory({
  tier: "small",
  storage: files({ dir: process.env.MEMORY_DIR ?? ".eve/memory", git: false }),
  people,
  // The team's public docs site counts as readable by everyone; any other link is unknown.
  audience: fromRoom({
    known: (uri) => (uri.startsWith("https://docs.acme.test/") ? ["public"] : undefined),
  }),
});
