import { fromRoom, memoryStorage, type OpenMemoryOptions, openMemory } from "../src/index.js";
import type { Principal, Room, RoomMember } from "../src/types.js";

export const user = (name: string, domain = "acme.test"): Principal => ({
  id: `U-${name}`,
  email: `${name}@${domain}`,
  kind: "user",
});

export const ana = user("ana");
export const bob = user("bob");
export const carol = user("carol");
export const guest = user("gus", "partner.test");

export const people = {
  "U-ana": { name: "Ana", email: "ana@acme.test", groups: ["admins"] },
  "U-bob": { name: "Bob", email: "bob@acme.test", groups: [] },
  "U-carol": { name: "Carol", email: "carol@acme.test", groups: [] },
};

export const dm = (p: Principal): Room => ({ kind: "dm", principal: p });
export const member = (p: Principal, kind: RoomMember["kind"] = "member"): RoomMember => ({
  principal: p,
  kind,
});
export const channel = (
  id: string,
  visibility: "public" | "private",
  members?: RoomMember[],
): Extract<Room, { kind: "channel" }> =>
  members ? { kind: "channel", id, visibility, members } : { kind: "channel", id, visibility };

/** A clock that only moves when told to. */
export function fakeClock(start = "2026-12-17T08:00:00.000Z") {
  let now = new Date(start);
  return {
    clock: () => new Date(now),
    advance(ms: number) {
      now = new Date(now.getTime() + ms);
    },
  };
}

let counter = 0;
export const ids = (title: string) => `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${++counter}`;

export function smallMemory(extra: Partial<OpenMemoryOptions> = {}) {
  const time = fakeClock();
  const memory = openMemory({
    storage: memoryStorage(),
    people,
    audience: fromRoom({ known: (uri) => (uri.startsWith("doc:public/") ? ["public"] : undefined) }),
    // Ana and Bob are in #deals, as the tests' rooms have it.
    channelsOf: (p) => (p.email === ana.email || p.email === bob.email ? ["C-deals"] : []),
    clock: time.clock,
    ids,
    ...extra,
  });
  return { memory, time };
}
