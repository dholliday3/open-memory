import { notesMemory } from "@dholliday3/open-memory-eve/memory";

// One company per deployment. open-memory filters by audience inside it.
export default notesMemory({
  scope: "acme",
  description: "Team notes: decisions, preferences, procedures and who owns what.",
});
