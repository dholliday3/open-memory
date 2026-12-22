import type {
  AudienceResolver,
  AudienceToken,
  ChangeFeed,
  Person,
  Search,
  SearchQuery,
  SourceReader,
  Storage,
  TokensResolver,
} from "@dholliday3/open-memory-core";
import { roomKey } from "@dholliday3/open-memory-core";
import { type QuarryClient, QuarryError, type QuarryLookup } from "./client.js";

/** Where `pushNotes` points each note in Quarry, and how `quarrySearch` reads the note id back. */
export const NOTE_URL_PREFIX = "open-memory://notes/";

export interface QuarryAudienceOptions {
  /**
   * Email domains whose `domain:<d>` token means "every company member" (Drive's "anyone at acme.com"), so
   * such a document can back a company note. In open-memory a company note is read by everyone in `people`,
   * so this needs `people` too, and every person in it must have an email at one of these domains: anyone
   * else would read notes built from documents Quarry won't show them. Leave it out if guests or contractors
   * get company emails; such documents then back notes read only by people Quarry says hold the token.
   */
  companyDomains?: string[];
  /** The same `people` given to `openMemory()`. Needed with `companyDomains`. */
  people?: Record<string, Person>;
}

/**
 * Who may read each source, from Quarry's ACLs as the writer sees them. What was said in the current room
 * gets the room's audience, as with `fromRoom()`. Any other source Quarry can't answer for (not indexed, not
 * readable by the writer, or Quarry down) is unknown, and the note stays personal: this never falls back to
 * guessing from the room.
 */
export function quarryAudience(client: QuarryClient, options: QuarryAudienceOptions = {}): AudienceResolver {
  const domains = new Set((options.companyDomains ?? []).map((d) => d.trim().toLowerCase()));
  if (domains.size > 0) {
    if (!options.people)
      throw new QuarryError(
        "quarryAudience needs people with companyDomains, to check every member is at one",
      );
    const outside = Object.values(options.people)
      .map((p) => p.email.toLowerCase())
      .filter((e) => !domains.has(e.slice(e.lastIndexOf("@") + 1)));
    if (outside.length > 0)
      throw new QuarryError(
        `companyDomains would let ${outside.length} people in \`people\` (such as ${outside[0]}) read notes built from documents shared only with ${[...domains].join(", ")}. Leave companyDomains out, or give those people emails at one of them.`,
      );
  }
  const toAudience = (
    l: QuarryLookup | undefined,
    writer: string,
    held: Set<string> | undefined,
  ): AudienceToken[] | "unknown" => {
    if (!l?.found || l.acl.length === 0) return "unknown";
    // Quarry ACLs are plain any-of tokens; anything shaped like open-memory's all-of tokens is no one's.
    const acl = l.acl.filter((t) => !t.toLowerCase().startsWith("all:"));
    if (acl.length === 0) return "unknown";
    const tokens = acl.map((t) => {
      const lower = t.toLowerCase();
      if (lower.startsWith("domain:") && domains.has(lower.slice(7))) return "public";
      return lower.startsWith("user:") ? lower : t;
    });
    const me = `user:${writer.toLowerCase()}`;
    if (tokens.includes(me) || tokens.includes("public")) return [...new Set(tokens)];
    // Quarry found it as the writer through a token they hold today (a group, a domain). Name that
    // token with them, so open-memory checks it again at every read and leaving the group ends it.
    if (held) {
      const through = tokens.filter((t) => held.has(t));
      return [...new Set([...tokens, ...through.map((t) => `all:${JSON.stringify([t, me].sort())}`)])];
    }
    // Quarry can't say which tokens the writer holds (/v1/me/acl failed): the writer reads it, as of now.
    return [...new Set([...tokens, me])];
  };
  return {
    async audienceOf(sources, context) {
      const here = `conversation:${roomKey(context.room)}`;
      const inRoom = (uri: string) => uri === here || uri.startsWith(`${here}/`);
      const ask = [
        ...new Set(sources.map((s) => s.uri).filter((u) => !inRoom(u) && !u.startsWith("conversation:"))),
      ];
      const found = new Map<string, QuarryLookup>();
      let held: Set<string> | undefined;
      if (ask.length > 0) {
        try {
          for (const l of await client.lookup(ask, context.principal.email)) found.set(l.uri, l);
        } catch {
          // Quarry is down or answered badly: every document is unknown, so the note stays personal.
        }
        if (found.size > 0)
          try {
            held = new Set(
              (await client.tokens(context.principal.email)).map((t) =>
                t.toLowerCase().startsWith("user:") ? t.toLowerCase() : t,
              ),
            );
          } catch {
            held = undefined;
          }
      }
      return sources.map((s) => {
        if (inRoom(s.uri)) return context.roomAudience;
        const l = found.get(s.uri);
        const audience = toAudience(l, context.principal.email, held);
        // The version Quarry holds as the note cites the document: what the change feed and lint compare with.
        return l?.found && l.version !== undefined ? { audience, version: l.version } : audience;
      });
    },
  };
}

export interface QuarrySearchOptions {
  /** The storage given to `openMemory()`, searched on every query as well. It must have a `search` of its own. */
  storage: Pick<Storage, "search">;
  /** The push source notes go to. Default `memory`. */
  source?: string;
}

/** Reciprocal rank fusion's usual constant, the one Quarry's own hybrid search uses. */
const RRF_K = 60;

/**
 * Searches notes through Quarry (hybrid keyword and vector search) as the person asking, and through the
 * storage's own search, and joins the two by rank. Quarry alone would miss notes it doesn't hold: ones whose
 * push hasn't landed, ones only an `all:` token reads, and ones its limit of 50 left out. While either search
 * fails, the other answers. open-memory checks every hit against the room again, as with any search.
 */
export function quarrySearch(client: QuarryClient, options: QuarrySearchOptions): Search {
  const source = options?.source ?? "memory";
  const storage = options?.storage;
  if (typeof storage?.search !== "function")
    throw new QuarryError(
      "quarrySearch needs storage: a storage with its own search, for notes not in Quarry",
    );

  async function inQuarry(query: SearchQuery): Promise<string[]> {
    if (!query.principal) throw new QuarryError("quarrySearch needs the asking principal");
    const results = await client.search(
      { query: query.text, limit: Math.min(Math.max(1, query.limit), 50), sources: [source] },
      query.principal.email,
    );
    return results.flatMap((r) =>
      r.url?.startsWith(NOTE_URL_PREFIX) ? [decodeURIComponent(r.url.slice(NOTE_URL_PREFIX.length))] : [],
    );
  }
  const inStorage = async (query: SearchQuery) => ((await storage.search?.(query)) ?? []).map((h) => h.id);

  return {
    async search(query) {
      const answers = await Promise.allSettled([inQuarry(query), inStorage(query)]);
      const lists = answers.flatMap((a) => (a.status === "fulfilled" ? [a.value] : []));
      if (lists.length === 0) throw (answers[0] as PromiseRejectedResult).reason;
      const scores = new Map<string, number>();
      for (const ids of lists)
        for (const [i, id] of [...new Set(ids)].entries())
          scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + i + 1));
      // Not cut to query.limit: a forgotten note still in Quarry would take a place from one that's there.
      return [...scores]
        .map(([id, score]) => ({ id, score }))
        .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    },
  };
}

/** Quarry's document changes as open-memory's `changes` feed: `memory.pollChanges()` marks citing notes stale. */
export function quarryChanges(client: QuarryClient, options: { pageSize?: number } = {}): ChangeFeed {
  return {
    async changes(cursor) {
      return client.changes(cursor, options.pageSize ?? 500);
    },
  };
}

/**
 * Re-reads a cited document for lint, as the note's owner: its Quarry version, or missing when it's gone or
 * the owner can no longer read it. Conversation sources aren't Quarry's, so they're left to others.
 */
export function quarrySources(client: QuarryClient): SourceReader {
  return {
    async read(uri, { runAs }) {
      if (uri.startsWith("conversation:")) return undefined;
      const [l] = await client.lookup([uri], runAs.email);
      if (!l?.found) return { missing: true };
      const version = l.version ?? l.updatedAt;
      return version === undefined ? undefined : { version };
    },
  };
}

/**
 * The ACL tokens each person holds in Quarry, for open-memory's `tokens` option, cached for `ttlMs`
 * (default a minute) so a busy channel doesn't ask Quarry for every member on every turn.
 */
export function quarryTokens(
  client: QuarryClient,
  options: { ttlMs?: number; now?: () => number } = {},
): TokensResolver {
  const ttl = options.ttlMs ?? 60_000;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { at: number; tokens: Promise<string[]> }>();
  return (principal) => {
    const key = principal.email.toLowerCase();
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttl) return hit.tokens;
    const tokens = client.tokens(principal.email);
    cache.set(key, { at: now(), tokens });
    // A failure isn't kept: the next call asks again.
    tokens.catch(() => {
      if (cache.get(key)?.tokens === tokens) cache.delete(key);
    });
    return tokens;
  };
}
