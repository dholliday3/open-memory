import type { ResolvedOptions } from "./options.js";
import type { AudienceToken, Principal, Room, RoomMember, Scope } from "./types.js";

/** The token naming one person. Emails compare case-insensitively. */
export const userToken = (email: string): AudienceToken => `user:${email.toLowerCase()}`;

/** How the log names who acted. */
export const actorOf = (p: Principal): string =>
  p.kind === "user" ? userToken(p.email) : `${p.kind}:${p.id}`;

/**
 * Resolves who holds which tokens, once per request.
 *
 * A principal holds `user:<email>`; and, only if they hold the reserved group `everyone` (a company member),
 * `public` and `group:memory:<g>` for each group. An agent or app acting for someone carries that person's
 * email and holds what they hold: it never sees more than the person it acts for. Guests and outside users
 * hold only their user token, and every holder of a `group:memory:` token also holds `public`.
 */
export class Access {
  private readonly cache = new Map<string, Promise<Set<AudienceToken>>>();
  private readonly groupCache = new Map<string, Promise<string[]>>();
  /** Emails a room marked as guests or outside members: they hold their user token only, whatever groups say. */
  private readonly guests = new Set<string>();

  constructor(private readonly config: ResolvedOptions) {}

  /** The principal's groups. A resolver that fails or answers nonsense gives no groups: narrower, never wider. */
  groupsOf(p: Principal): Promise<string[]> {
    const key = `${p.kind}:${p.id}:${p.email.toLowerCase()}`;
    let found = this.groupCache.get(key);
    if (!found) {
      found = (async () => {
        try {
          const groups = await this.config.groupsOf(p);
          if (Array.isArray(groups) && groups.every((g) => typeof g === "string")) return groups;
          this.config.logger.warn?.("groups lookup returned something other than a list of names", {
            principal: actorOf(p),
          });
        } catch (error) {
          this.config.logger.warn?.("groups lookup failed", { principal: actorOf(p), error: String(error) });
        }
        return [];
      })();
      this.groupCache.set(key, found);
    }
    return found;
  }

  /**
   * Tokens from the `tokens` option (a source system's ACL tokens). `public`, `group:memory:` and other
   * people's `user:` tokens are dropped: only the access config grants those. A failure gives none.
   */
  private async extraTokensOf(p: Principal): Promise<AudienceToken[]> {
    if (!this.config.tokens) return [];
    try {
      const tokens = await this.config.tokens(p);
      if (!Array.isArray(tokens)) throw new Error("tokens(principal) must return a list of tokens");
      const own = userToken(p.email);
      return tokens.filter(
        (t): t is AudienceToken =>
          typeof t === "string" &&
          t.length > 0 &&
          t !== "public" &&
          !t.startsWith("group:memory:") &&
          (!t.startsWith("user:") || userToken(t.slice(5)) === own),
      );
    } catch (error) {
      this.config.logger.warn?.("tokens lookup failed", { principal: actorOf(p), error: String(error) });
      return [];
    }
  }

  tokensOf(p: Principal): Promise<Set<AudienceToken>> {
    if (this.guests.has(p.email.toLowerCase())) return Promise.resolve(new Set([userToken(p.email)]));
    const key = `${p.kind}:${p.id}:${p.email.toLowerCase()}`;
    let found = this.cache.get(key);
    if (!found) {
      found = Promise.all([this.groupsOf(p), this.extraTokensOf(p)]).then(([groups, extra]) => {
        const tokens = new Set<AudienceToken>([userToken(p.email)]);
        if (groups.includes("everyone")) {
          tokens.add("public");
          for (const g of groups) tokens.add(`group:memory:${g}`);
        }
        for (const t of extra) tokens.add(t);
        return tokens;
      });
      this.cache.set(key, found);
    }
    return found;
  }

  /** The tokens of whoever owns an email, as far as the groups resolver knows them. */
  tokensOfEmail(email: string): Promise<Set<AudienceToken>> {
    return this.tokensOf({ id: email.toLowerCase(), email, kind: "user" });
  }

  /** Whether everyone holding `token` can read something whose audience is `audience`. */
  async covers(audience: readonly AudienceToken[], token: AudienceToken): Promise<boolean> {
    const t = normalize(token);
    const set = new Set(audience.map(normalize));
    if (set.has(t)) return true;
    if (set.has("public")) {
      // Only company members hold group:memory: tokens, and every member holds public.
      if (t.startsWith("group:memory:")) return true;
      if (t.startsWith("user:")) return (await this.tokensOfEmail(t.slice(5))).has("public");
      return false;
    }
    if (t.startsWith("user:")) {
      // One person: covered when they hold any of the audience's tokens.
      const held = await this.tokensOfEmail(t.slice(5));
      for (const a of set) if (held.has(a)) return true;
    }
    // Any other token is a group whose members open-memory can't list: covered only by itself (above).
    return false;
  }

  /** The tokens of `a` and `b` that everyone in both may read: who may read something built from both. */
  async meet(a: readonly AudienceToken[], b: readonly AudienceToken[]): Promise<AudienceToken[]> {
    const out: AudienceToken[] = [];
    for (const t of new Set([...a, ...b].map(normalize)))
      if ((await this.covers(a, t)) && (await this.covers(b, t))) out.push(t);
    return out;
  }

  /** The tokens a scope's notes are read by. */
  scopeAudience(scope: Scope, writer: Principal): AudienceToken[] {
    if (scope === "personal") return [userToken(writer.email)];
    if (scope === "company") return ["public"];
    return [`group:memory:dept-${scope.slice("department:".length)}`];
  }

  /**
   * Each reader of a room, by the tokens they hold, or undefined when the room's members can't be known.
   * Guests and outside members count with their user token only. The caller always counts as a reader.
   */
  async readersOf(room: Room, caller: Principal): Promise<Set<AudienceToken>[] | undefined> {
    const readers: Set<AudienceToken>[] = [await this.tokensOf(caller)];
    switch (room.kind) {
      case "dm":
      case "web":
        readers.push(await this.tokensOf(room.principal));
        return readers;
      case "channel": {
        const members = await this.membersOf(room);
        // No members listed means unknown members, not "only the caller".
        if (!members || members.length === 0) return undefined;
        this.noteGuests(members);
        for (const m of members) readers.push(await this.memberTokens(m));
        // Any company member can open a public channel's history, so one with no groups counts as a reader.
        if (room.visibility === "public") readers.push(new Set<AudienceToken>(["public"]));
        return readers;
      }
      case "scheduled": {
        const rest = await this.readersOf(room.destination, room.owner);
        if (!rest) return undefined;
        readers.push(await this.tokensOf(room.owner), ...rest);
        return readers;
      }
    }
  }

  /** Who could read what was said in a room: the audience a conversation source gets. */
  async roomAudience(room: Room): Promise<AudienceToken[] | "unknown"> {
    switch (room.kind) {
      case "dm":
      case "web":
        return [userToken(room.principal.email)];
      case "scheduled":
        return [userToken(room.owner.email)];
      case "channel": {
        const members = await this.membersOf(room);
        if (members) this.noteGuests(members);
        if (room.visibility === "public") {
          // Company members can read a public channel; its guests and outside members can too.
          const extra = (members ?? [])
            .filter((m) => m.kind !== "member")
            .map((m) => userToken(m.principal.email));
          return ["public", ...extra];
        }
        if (!members || members.length === 0) return "unknown";
        return [...new Set(members.map((m) => userToken(m.principal.email)))];
      }
    }
  }

  private async membersOf(room: Extract<Room, { kind: "channel" }>): Promise<RoomMember[] | undefined> {
    if (room.members) return room.members;
    if (!this.config.members) return undefined;
    try {
      const members = await this.config.members(room);
      return Array.isArray(members) ? members : undefined;
    } catch (error) {
      // A members lookup that fails means unknown members: recall narrows to nothing.
      this.config.logger.warn?.("members lookup failed", { room: room.id, error: String(error) });
      return undefined;
    }
  }

  private noteGuests(members: RoomMember[]): void {
    for (const m of members) if (m.kind !== "member") this.guests.add(m.principal.email.toLowerCase());
  }

  private async memberTokens(m: RoomMember): Promise<Set<AudienceToken>> {
    if (m.kind !== "member") return new Set([userToken(m.principal.email)]);
    return this.tokensOf(m.principal);
  }
}

function normalize(t: AudienceToken): AudienceToken {
  if (t === "group:memory:everyone") return "public";
  return t.startsWith("user:") ? userToken(t.slice(5)) : t;
}

/** Whether every reader holds at least one of the audience's tokens. */
export function canRead(audience: readonly AudienceToken[], readers: readonly Set<AudienceToken>[]): boolean {
  const list = audience.map(normalize);
  return readers.every((r) => list.some((t) => r.has(t)));
}

/** A stable key naming a room, used in `conversation:<key>` source URIs. */
export function roomKey(room: Room): string {
  switch (room.kind) {
    case "dm":
      return `dm:${room.principal.email.toLowerCase()}`;
    case "web":
      return `web:${room.principal.email.toLowerCase()}`;
    case "channel":
      return `channel:${room.id}`;
    case "scheduled":
      return `scheduled:${room.owner.email.toLowerCase()}>${roomKey(room.destination)}`;
  }
}
