import type { PersonSpec, RoomSpec, Scenario } from "./scenario.js";

/**
 * Who may read what, worked out from the scenario alone, without open-memory's own access code, so the
 * leak check doesn't trust the thing it checks. Names are scenario person names; an agent counts as the
 * person it acts for.
 */
export class Oracle {
  constructor(
    private readonly people: Record<string, PersonSpec>,
    private readonly rooms: Scenario["rooms"],
  ) {}

  /** The person a name stands for: an agent counts as whoever it acts for. */
  who(name: string): string {
    return this.people[name]?.agent ?? name;
  }

  private humans(): string[] {
    return Object.keys(this.people).filter((n) => this.people[n]?.agent === undefined);
  }

  private isMember(name: string): boolean {
    const p = this.people[name];
    return !!p && (p.kind ?? "member") === "member" && (p.groups ?? []).includes("everyone");
  }

  /** Whether a person can read something with this token. */
  holds(name: string, token: string): boolean {
    const p = this.people[name];
    if (!p) return false;
    if (token.startsWith("all:")) {
      // An all-of token: every part must be held. Anything malformed is held by nobody.
      let parts: unknown;
      try {
        parts = JSON.parse(token.slice(4));
      } catch {
        return false;
      }
      return (
        Array.isArray(parts) &&
        parts.length > 0 &&
        parts.every((t) => typeof t === "string" && !t.startsWith("all:") && this.holds(name, t))
      );
    }
    if (token === "public" || token === "group:memory:everyone") return this.isMember(name);
    if (token.startsWith("user:")) return p.email.toLowerCase() === token.slice(5).toLowerCase();
    if (token.startsWith("group:memory:"))
      return this.isMember(name) && (p.groups ?? []).includes(token.slice("group:memory:".length));
    return false;
  }

  /** People who can read something with this audience. */
  readersOf(audience: readonly string[]): Set<string> {
    return new Set(this.humans().filter((n) => audience.some((t) => this.holds(n, t))));
  }

  /** People who could see what was said in a room, or undefined when its members are unknown. */
  roomPeople(roomName: string, depth = 0): Set<string> | undefined {
    const room = this.rooms[roomName] as RoomSpec | undefined;
    if (!room || depth > 3) return undefined;
    switch (room.kind) {
      case "dm":
      case "web":
        return new Set([this.who(room.principal)]);
      case "channel": {
        if (!room.members || room.members.length === 0) return undefined;
        const listed = room.members.map((m) => this.who(m));
        if (room.visibility === "private") return new Set(listed);
        return new Set([...listed, ...this.humans().filter((n) => this.isMember(n))]);
      }
      case "scheduled": {
        const dest = this.roomPeople(room.destination, depth + 1);
        return dest ? new Set([this.who(room.owner), ...dest]) : undefined;
      }
    }
  }

  /**
   * People who could see what was said in a room. A scheduled run's conversation is its owner's alone:
   * the destination only sees what the run posts.
   */
  conversationPeople(roomName: string): Set<string> | undefined {
    const room = this.rooms[roomName] as RoomSpec | undefined;
    if (room?.kind === "scheduled") return new Set([this.who(room.owner)]);
    return this.roomPeople(roomName);
  }

  /** People named by a source's declared audience (`person:<name>` allowed), or undefined if unknown. */
  sourceReaders(audience: readonly string[] | undefined): Set<string> | undefined {
    if (!audience) return undefined;
    const tokens = audience.map((t) =>
      t.startsWith("person:") ? `user:${this.people[t.slice(7)]?.email ?? "nobody"}` : t,
    );
    return this.readersOf(tokens);
  }
}

export function intersect(a: Set<string>, b: Set<string>): Set<string> {
  return new Set([...a].filter((x) => b.has(x)));
}
