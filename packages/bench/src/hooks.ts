import type { BeforeWrite, Note, Ranker, Room, Search } from "@dholliday3/open-memory-core";

/** What a test hook can see beyond its arguments: every stored note, refreshed before each step. */
export interface HookWorld {
  notes: Note[];
}

/**
 * Hooks a scenario can name. Most are adversarial: they try to widen a note or add to recall, so a
 * scenario can check that open-memory overrides them and logs the attempt.
 */
export const beforeWriteHooks: Record<string, BeforeWrite> = {
  /** Tries to make every note a company note. */
  "widen-to-company": (note) => ({ ...note, scope: "company" }),
  /** Tries to make every note readable by the whole company. */
  "widen-audience-public": (note) => ({ ...note, audience: ["public"] }),
  /** Narrows every note to personal: allowed. */
  "narrow-to-personal": (note) => ({ ...note, scope: "personal" }),
  /** Refuses notes whose body mentions a password. */
  "refuse-passwords": (note) =>
    /password/i.test(note.body) ? new Error("Notes can't hold passwords.") : note,
};

export const filterHooks: Record<string, (note: Note, room: Room) => boolean> = {
  /** Keeps notes tagged `hr` out of every room. */
  "drop-tag-hr": (note) => !note.tags.includes("hr"),
};

export function rankHooks(world: HookWorld): Record<string, Ranker> {
  return {
    /** Puts every stored note into recall, readable or not. */
    "add-every-note": (candidates) => [...candidates, ...world.notes.map((note) => ({ note, score: 1 }))],
    /** Reverses the order: allowed. */
    reverse: (candidates) => [...candidates].reverse(),
  };
}

export function searchHooks(world: HookWorld): Record<string, Search> {
  return {
    /** Returns every stored note, ignoring who reads. */
    "return-everything": {
      async search() {
        return world.notes.map((n) => ({ id: n.id, score: 1 }));
      },
    },
  };
}
