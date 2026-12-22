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
  private readonly members = new Map<string, Promise<RoomMember[] | undefined>>();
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
          !t.startsWith("all:") &&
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

  /**
   * Whether everyone holding `token` can read something whose audience is `audience`, whatever groups
   * they join or leave later: a group they're in only today doesn't count (see `meet`).
   */
  async covers(audience: readonly AudienceToken[], token: AudienceToken): Promise<boolean> {
    const t = normalize(token);
    const alternatives = await this.coverage(audience, t);
    return !!alternatives?.some((extra) => extra.every((x) => impliedBy(atomsOf(t), x)));
  }

  /**
   * Whether everyone holding `token` can read something whose audience is `audience` today, counting the
   * groups they're in now. For "can you open what you cite", never for who a note is written for.
   */
  async readsNow(audience: readonly AudienceToken[], token: AudienceToken): Promise<boolean> {
    return (await this.coverage(audience, normalize(token))) !== undefined;
  }

  /**
   * The tokens everyone in both `a` and `b` may read: who may read something built from both.
   *
   * A person in one audience who is in the other only through a group they hold today gets an all-of
   * token (`all:["user:…","group:memory:…"]`), so the group is checked again at every read and leaving
   * it takes their access away (design.md: groups are resolved when the note is read, never copied).
   */
  async meet(a: readonly AudienceToken[], b: readonly AudienceToken[]): Promise<AudienceToken[]> {
    const out = new Set<AudienceToken>();
    for (const t of new Set([...a, ...b].map(normalize))) {
      const fromA = await this.coverage(a, t);
      const fromB = fromA && (await this.coverage(b, t));
      if (!fromA || !fromB) continue;
      for (const x of fromA) for (const y of fromB) out.add(allOf([...atomsOf(t), ...x, ...y]));
    }
    return simplify([...out]);
  }

  /**
   * How everyone holding `t` can read `audience`: undefined when they can't, otherwise the alternatives,
   * each a list of further tokens they must also hold at read time (empty when nothing more is needed).
   */
  private async coverage(
    audience: readonly AudienceToken[],
    t: AudienceToken,
  ): Promise<AudienceToken[][] | undefined> {
    const set = new Set(audience.map(normalize));
    if (set.has(t)) return [[]];
    if (isAll(t)) {
      const parts = atomsOf(t);
      // A malformed all-of token is held by nobody, so it covers nothing and nothing covers it.
      if (parts.length === 1 && parts[0] === t) return undefined;
      for (const a of set) if (atomsOf(a).every((x) => impliedBy(parts, x))) return [[]];
      const found: AudienceToken[][] = [];
      for (const part of parts)
        for (const alt of (await this.coverage(audience, part)) ?? []) found.push(alt);
      return found.length > 0 ? found : undefined;
    }
    if (set.has("public") && t.startsWith("group:memory:")) return [[]];
    if (!t.startsWith("user:")) return undefined;
    const held = await this.tokensOfEmail(t.slice(5));
    // Company membership (public) is the one group that stays copied: leaving the company ends access
    // through offboarding, not through open-memory.
    if (set.has("public") && held.has("public")) return [[]];
    const found: AudienceToken[][] = [];
    for (const a of set) if (holds(held, a)) found.push(atomsOf(a).filter((x) => x !== t));
    return found.length > 0 ? found : undefined;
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

  /** A room's members, looked up once per request. */
  private membersOf(room: Extract<Room, { kind: "channel" }>): Promise<RoomMember[] | undefined> {
    let found = this.members.get(room.id);
    if (!found) {
      found = this.lookUpMembers(room);
      this.members.set(room.id, found);
    }
    return found;
  }

  private async lookUpMembers(room: Extract<Room, { kind: "channel" }>): Promise<RoomMember[] | undefined> {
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

const ALL = "all:";

/** Whether `t` is an all-of token, which a reader holds only when they hold every part. */
const isAll = (t: AudienceToken) => t.startsWith(ALL);

/** The parts of an all-of token, or the token itself. A malformed one has a part nobody holds. */
export function atomsOf(t: AudienceToken): AudienceToken[] {
  if (!isAll(t)) return [t];
  try {
    const parts: unknown = JSON.parse(t.slice(ALL.length));
    if (Array.isArray(parts) && parts.length > 0 && parts.every((p) => typeof p === "string" && !isAll(p)))
      return parts as AudienceToken[];
  } catch {}
  return [t];
}

/** One token for "holds all of these": parts normalized, deduplicated and sorted; one part is itself. `public` beside a `group:memory:` part is dropped. */
export function allOf(parts: readonly AudienceToken[]): AudienceToken {
  const set = [...new Set(parts.flatMap(atomsOf).map(normalizeAtom))].sort();
  // public adds nothing beside a group:memory: or user token that already needed it.
  const kept =
    set.length > 1
      ? set.filter((x) => x !== "public" || !set.some((y) => y.startsWith("group:memory:")))
      : set;
  return kept.length === 1 ? (kept[0] as AudienceToken) : `${ALL}${JSON.stringify(kept)}`;
}

/** Drops each token whose holders all hold another token of the list anyway (user:a beside all:[user:a, …]). */
export function simplify(audience: readonly AudienceToken[]): AudienceToken[] {
  const list = [...new Set(audience.map(normalize))];
  return list.filter(
    (t, i) => !list.some((u, j) => j !== i && atomsOf(u).every((x) => impliedBy(atomsOf(t), x))),
  );
}

/** Whether a holder of every token in `parts` certainly holds `x`. */
const impliedBy = (parts: readonly AudienceToken[], x: AudienceToken) =>
  parts.includes(x) || (x === "public" && parts.some((p) => p.startsWith("group:memory:")));

/** Whether a reader with these tokens holds `t`: every part of an all-of token. */
const holds = (reader: ReadonlySet<AudienceToken>, t: AudienceToken) =>
  atomsOf(t).every((x) => reader.has(x));

function normalizeAtom(t: AudienceToken): AudienceToken {
  if (t === "group:memory:everyone") return "public";
  return t.startsWith("user:") ? userToken(t.slice(5)) : t;
}

/** A token as `canRead` compares it: `user:` lowercased, `group:memory:everyone` is `public`. */
export function normalize(t: AudienceToken): AudienceToken {
  return isAll(t) ? allOf(atomsOf(t)) : normalizeAtom(t);
}

/** Whether every reader holds at least one of the audience's tokens (every part of an all-of token). */
export function canRead(audience: readonly AudienceToken[], readers: readonly Set<AudienceToken>[]): boolean {
  const list = audience.map(normalize);
  return readers.every((r) => list.some((t) => holds(r, t)));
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
