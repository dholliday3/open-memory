import { memorySkill } from "../lib/skill.js";

// The tool names assume the slot is agent/memory/notes.ts. For another slot name, override this file with
// agent/extensions/memory/skills/notes.ts: export default memorySkill("<slot>") from "@dholliday3/open-memory-eve/runtime".
export default memorySkill("notes");
