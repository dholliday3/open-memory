import { setTimeout as sleep } from "node:timers/promises";
import type {
  ChannelsResolver,
  Finding,
  Logger,
  MembersResolver,
  Person,
  RoomMember,
  Storage,
} from "@dholliday3/open-memory";
import type { Caller } from "./room.js";

/** One person as your own directory knows them. */
export interface DirectoryPerson {
  email?: string | undefined;
  /**
   * `member` works here. A `guest` (single- or multi-channel) or someone `outside` (Slack Connect) holds no company
   * notes, so this decides what is recalled in every channel they're in: anything else counts as outside.
   */
  kind: RoomMember["kind"];
  /** Left the company. Counts as outside for as long as Slack still lists them in a channel. */
  deleted?: boolean | undefined;
}

export interface SlackOptions {
  /** The bot token (`xoxb-…`). Needs `channels:read`, `groups:read`, `users:read` and `users:read.email`. */
  token: string;
  /** Who works here, keyed by Slack user id: their email wins over Slack's profile. */
  people?: Readonly<Record<string, Person>>;
  /** The agent's own Slack user id, left out of every room. Looked up with `auth.test` when omitted. */
  botUserId?: string;
  /**
   * Other bots of the room's own workspace, such as the Linear or GitHub app. Default `"ignore"`: they don't
   * count as readers. `"outside"` counts each as an outsider, which keeps company notes out of its channels.
   */
  bots?: "ignore" | "outside";
  /** How long a person's Slack profile is kept, in ms. Default 10 minutes. */
  cacheMs?: number;
  /**
   * Where profiles are shared between processes, for `cacheMs`: the notes' storage. Without it each new
   * process (each new instance on Vercel) looks every member of a channel up again.
   */
  store?: Pick<Storage, "getOperation" | "putOperation">;
  /**
   * Who these Slack users of a workspace (`T…`) are, from a directory you already keep, instead of asking Slack
   * about each: by Slack user id. Anyone it leaves out is looked up in Slack, and so is everyone when it fails.
   * Who is in a channel still comes from Slack.
   */
  directory?: (
    ids: readonly string[],
    workspaceId: string,
  ) =>
    | Promise<Readonly<Record<string, DirectoryPerson | undefined>>>
    | Readonly<Record<string, DirectoryPerson | undefined>>;
  /** Told when the directory fails. */
  logger?: Logger;
  /** For tests: Slack's API root and a fetch. */
  apiUrl?: string;
  fetch?: typeof fetch;
}

interface SlackUser {
  id: string;
  team_id?: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_restricted?: boolean;
  is_ultra_restricted?: boolean;
  is_stranger?: boolean;
  profile?: { email?: string };
}

/** unmeasured: the same limit as `quarryClient`'s calls; a slower call fails and is tried again by a schedule. */
export const SLACK_TIMEOUT_MS = 5_000;
/** unmeasured: `users.info` calls at once, to look a big channel up quickly without a burst Slack refuses. */
const LOOKUPS_AT_ONCE = 8;
/**
 * unmeasured: with more people than this to look up, read the workspace's list first (`users.list`, a thousand
 * people a call), for at most this many calls. A bigger workspace's other people are looked up one by one.
 */
const LIST_ABOVE = LOOKUPS_AT_ONCE;
const LIST_PAGES = 5;
/**
 * unmeasured: how long finding out who is in a channel may take in all, before its members count as unknown. eve
 * waits for recall before the model answers. Whoever was looked up is kept, so the next turn gets further.
 */
export const MEMBERS_TIMEOUT_MS = 10_000;
/** Where Slack profiles are shared, kept with the idempotency keys. */
const USERS_KEY = "open-memory:cache:slack-users";

/** Slack's top-level `text` is read as markup by default; this keeps a note's words as words. */
export const escapeText = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export class SlackApi {
  private readonly url: string;
  private readonly fetch: typeof fetch;
  constructor(private readonly options: Pick<SlackOptions, "token" | "apiUrl" | "fetch">) {
    this.url = (options.apiUrl ?? "https://slack.com/api").replace(/\/$/, "");
    this.fetch = options.fetch ?? fetch;
  }

  /** One call, given up after `SLACK_TIMEOUT_MS`. Told to slow down, it waits as Slack asks and tries once more. */
  async call<T>(method: string, params: Record<string, string>): Promise<T> {
    const abort = new AbortController();
    const deadline = Date.now() + SLACK_TIMEOUT_MS;
    const timer = setTimeout(
      () => abort.abort(new Error(`Slack ${method} took longer than ${SLACK_TIMEOUT_MS} ms`)),
      SLACK_TIMEOUT_MS,
    );
    const send = () =>
      this.fetch(`${this.url}/${method}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.options.token}`,
          "content-type": "application/x-www-form-urlencoded; charset=utf-8",
        },
        body: new URLSearchParams(params).toString(),
        signal: abort.signal,
      });
    try {
      let res = await send();
      const wait = Number(res.headers.get("retry-after") ?? 1) * 1000;
      if (res.status === 429 && Date.now() + wait < deadline) {
        await sleep(wait);
        res = await send();
      }
      if (!res.ok) throw new Error(`Slack ${method} answered HTTP ${res.status}`);
      const body = (await res.json()) as { ok?: boolean; error?: string } & T;
      if (body.ok !== true) throw new Error(`Slack ${method} failed: ${body.error ?? "unknown error"}`);
      return body;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** How long a profile is kept. */
const CACHE_MS = 10 * 60_000;

/** The email of someone from outside: their Slack id, never the address on their own company's profile. */
export const outsideEmail = (id: string): string => `${id}@slack.invalid`;

/** `work`, or an error once `ms` have passed. */
async function inTime<T>(ms: number, what: string, work: Promise<T> | T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Pages through a Slack list. A cursor that comes back again would never end, so it's an error. */
async function pages(read: (cursor: Record<string, string>) => Promise<string | undefined>): Promise<void> {
  const seen = new Set<string>();
  let cursor = await read({});
  while (cursor) {
    if (seen.has(cursor)) throw new Error("Slack sent the same page cursor twice");
    seen.add(cursor);
    cursor = await read({ cursor });
  }
}

/** Slack users looked up with `users.info`, cached, and sorted into members, guests and outsiders. */
function slackDirectory(options: SlackOptions) {
  const api = new SlackApi(options);
  const ttl = options.cacheMs ?? CACHE_MS;
  type Profiles = Record<string, { at: number; user: SlackUser }>;
  const users: Profiles = {};
  const fresh = (hit: Profiles[string] | undefined) => hit !== undefined && Date.now() - hit.at < ttl;

  /** Adds the profiles other processes looked up. A store that fails only costs the lookups. */
  const readStore = async () => {
    const saved = await options.store?.getOperation(USERS_KEY).catch(() => undefined);
    for (const [id, hit] of Object.entries(JSON.parse(saved ?? "{}") as Profiles))
      if (fresh(hit) && hit.at > (users[id]?.at ?? 0)) users[id] = hit;
  };

  const keepUser = (id: string, user: SlackUser): void => {
    // Only what `kindOf` reads: these are kept in storage.
    const { team_id, deleted, is_bot, is_restricted, is_ultra_restricted, is_stranger, profile } = user;
    const flags = { team_id, deleted, is_bot, is_restricted, is_ultra_restricted, is_stranger };
    users[id] = { at: Date.now(), user: { id, ...flags, profile: { email: profile?.email } } };
  };

  const lookUp = async (id: string): Promise<void> =>
    keepUser(id, (await api.call<{ user: SlackUser }>("users.info", { user: id })).user);

  /** Reads the workspace's people a page at a time. A failure only means the rest are looked up one by one. */
  const listUsers = async (missing: () => string[], deadline: number): Promise<void> => {
    let cursor = "";
    try {
      for (let page = 0; page < LIST_PAGES && missing().length > 0 && Date.now() < deadline; page++) {
        const r = await api.call<{ members: SlackUser[]; response_metadata?: { next_cursor?: string } }>(
          "users.list",
          { limit: "1000", ...(cursor ? { cursor } : {}) },
        );
        for (const user of r.members) keepUser(user.id, user);
        cursor = r.response_metadata?.next_cursor ?? "";
        if (!cursor) return;
      }
    } catch (error) {
      options.logger?.warn?.("open-memory couldn't list Slack's people; looking them up one by one", {
        error: String(error),
      });
    }
  };

  /** The profiles of these users, in order, from the cache where it's fresh. */
  const usersInfo = async (ids: readonly string[], deadline: number): Promise<SlackUser[]> => {
    const missing = () => ids.filter((id) => !fresh(users[id]));
    if (missing().length > 0) await readStore();
    const cold = missing().length;
    if (cold > LIST_ABOVE) await listUsers(missing, deadline);
    const queue = missing();
    if (cold > 0) {
      const errors: unknown[] = [];
      const worker = async () => {
        for (let id = queue.shift(); id !== undefined && errors.length === 0; id = queue.shift())
          if (Date.now() > deadline)
            errors.push(new Error(`Slack took longer than ${MEMBERS_TIMEOUT_MS} ms to say who everyone is`));
          else await lookUp(id).catch((error: unknown) => errors.push(error));
      };
      // One failure stops the rest, and nothing is still running when this returns.
      await Promise.all(Array.from({ length: LOOKUPS_AT_ONCE }, worker));
      // Kept even when one lookup failed, so a rate-limited channel gets further each time.
      const keep = Object.fromEntries(Object.entries(users).filter(([, hit]) => fresh(hit)));
      await options.store?.putOperation(USERS_KEY, JSON.stringify(keep)).catch(() => undefined);
      if (errors.length > 0) throw errors[0];
    }
    return ids.map((id) => (users[id] as Profiles[string]).user);
  };

  const emailOf = (id: string, email: string | undefined) => options.people?.[id]?.email ?? email;

  /** Someone as open-memory counts them, and whether to leave them out: a bot of this workspace, or a closed account. */
  interface Reader {
    email: string;
    kind: RoomMember["kind"];
    bot?: boolean;
    closed?: boolean;
  }
  /** An email on another company's profile proves nothing here: only `people`, by Slack id, names someone outside. */
  const outsider = (id: string): Reader => ({
    email: options.people?.[id]?.email ?? outsideEmail(id),
    kind: "outside",
  });

  /** How a user counts in `team`. An unknown workspace or a missing email is outside. */
  const fromSlack = (user: SlackUser, team: string): Reader => {
    const email = emailOf(user.id, user.profile?.email);
    const outside =
      user.is_stranger === true || user.team_id === undefined || user.team_id !== team || email === undefined;
    const flags = { bot: user.is_bot === true && user.team_id === team, closed: user.deleted === true };
    if (outside) return { ...outsider(user.id), ...flags };
    return { email, kind: user.is_restricted || user.is_ultra_restricted ? "guest" : "member", ...flags };
  };

  const fromDirectory = (id: string, p: DirectoryPerson): Reader => {
    const email = emailOf(id, p.email);
    // Only Slack can say an account is closed: until then someone who left still reads the channel.
    if (email === undefined || p.deleted || (p.kind !== "member" && p.kind !== "guest")) return outsider(id);
    return { email, kind: p.kind };
  };

  /** Who these users are, in order: from the app's own directory where it knows them, otherwise from Slack. */
  const lookUpPeople = async (
    ids: readonly string[],
    team: string,
    deadline = Date.now() + MEMBERS_TIMEOUT_MS,
  ): Promise<Reader[]> => {
    const own = new Map<string, Reader>();
    if (options.directory && ids.length > 0)
      try {
        const found = await inTime(SLACK_TIMEOUT_MS, "the directory", options.directory(ids, team));
        for (const id of ids) {
          const p = Object.hasOwn(found, id) ? found[id] : undefined;
          if (p) own.set(id, fromDirectory(id, p));
        }
      } catch (error) {
        options.logger?.warn?.("the slack.directory option failed; asking Slack instead", {
          error: String(error),
        });
      }
    const rest = ids.filter((id) => !own.has(id));
    for (const user of await usersInfo(rest, deadline)) own.set(user.id, fromSlack(user, team));
    return ids.map((id) => own.get(id) as Reader);
  };

  return { api, lookUpPeople };
}

/**
 * open-memory's `members` resolver for Slack channels, keyed by eve's space id (`slack:T…:C…`).
 * Guests (single- and multi-channel) and people from other workspaces (Slack Connect) are guests and
 * outside members, so they hold only their own `user:` token and company notes stay out of the room.
 * Anyone without an email is outside, except the workspace's own bots, which are left out. If Slack can't answer, the members are unknown and recall
 * narrows to nothing.
 */
export function slackMembers(options: SlackOptions): MembersResolver {
  const { api, lookUpPeople } = slackDirectory(options);
  let self: Promise<string | undefined> | undefined;

  const botId = () => {
    if (options.botUserId) return Promise.resolve(options.botUserId);
    self ??= api.call<{ user_id?: string }>("auth.test", {}).then(
      (r) => r.user_id,
      (error) => {
        self = undefined;
        throw error;
      },
    );
    return self;
  };

  const membersOf = async (roomId: string): Promise<RoomMember[] | undefined> => {
    // A DM too: a run with no person posts there to someone, who then counts as its reader.
    const m = /^slack:([A-Z0-9]+):([CGD][A-Z0-9]+)$/.exec(roomId);
    if (!m) return undefined;
    const [, team, channel] = m as unknown as [string, string, string];
    const deadline = Date.now() + MEMBERS_TIMEOUT_MS;
    const ids: string[] = [];
    await pages(async (cursor) => {
      const page = await api.call<{ members: string[]; response_metadata?: { next_cursor?: string } }>(
        "conversations.members",
        { channel, limit: "1000", ...cursor },
      );
      ids.push(...page.members);
      return page.response_metadata?.next_cursor;
    });
    const me = await botId();
    const others = [...new Set(ids)].filter((id) => id !== me);
    const members: RoomMember[] = [];
    for (const [i, p] of (await lookUpPeople(others, team, deadline)).entries()) {
      const id = others[i] as string;
      if (p.closed || (p.bot && options.bots !== "outside")) continue;
      const kind = p.bot ? "outside" : p.kind;
      members.push({ principal: { id, email: p.bot ? outsideEmail(id) : p.email, kind: "user" }, kind });
    }
    return members;
  };
  return (room) => inTime(MEMBERS_TIMEOUT_MS, "Slack, asked who is in a channel,", membersOf(room.id));
}

/**
 * open-memory's `channelsOf` for Slack: the channels a person is in now, of those the bot is in too when they're
 * private (`users.conversations`), so leaving one takes its notes away on their next message. The person is found
 * by email, in `people` or with `users.lookupByEmail`.
 */
export function slackChannels(
  options: Pick<SlackOptions, "token" | "people" | "apiUrl" | "fetch" | "cacheMs"> & {
    /** The workspace id (`T…`), as eve names it in a channel's space id. Default: the token's own workspace. */
    teamId?: string;
  },
): ChannelsResolver {
  const api = new SlackApi(options);
  const known = new Map(Object.entries(options.people ?? {}).map(([id, p]) => [p.email.toLowerCase(), id]));
  /** Slack ids by email, for as long as a profile is kept: an email can pass to someone else. */
  const found = new Map<string, { at: number; id: string }>();
  const ttl = options.cacheMs ?? CACHE_MS;
  let team = options.teamId;
  /** Group DMs need a scope of their own (`mpim:read`), which many bots don't have. */
  let types = "public_channel,private_channel,mpim";

  const page = async (user: string, cursor: Record<string, string>) => {
    const call = () =>
      api.call<{ channels: Array<{ id: string }>; response_metadata?: { next_cursor?: string } }>(
        "users.conversations",
        { user, types, limit: "999", ...cursor },
      );
    try {
      return await call();
    } catch (error) {
      if (!types.includes("mpim") || !String(error).includes("missing_scope")) throw error;
      types = "public_channel,private_channel";
      return call();
    }
  };

  return async (principal) => {
    const email = principal.email.toLowerCase();
    const hit = found.get(email);
    let user = known.get(email) ?? (hit && Date.now() - hit.at < ttl ? hit.id : undefined);
    if (user === undefined) {
      const answer = await api
        .call<{ user: { id: string } }>("users.lookupByEmail", { email })
        .catch((error: unknown) => {
          // Someone who isn't in Slack, such as a person using only the web chat, is in no channel.
          if (String(error).includes("users_not_found")) return undefined;
          throw error;
        });
      if (!answer) return [];
      user = answer.user.id;
      found.set(email, { at: Date.now(), id: user });
    }
    team ??= (await api.call<{ team_id: string }>("auth.test", {})).team_id;
    const id = user;
    const rooms: string[] = [];
    await pages(async (cursor) => {
      const r = await page(id, cursor);
      rooms.push(...r.channels.map((c) => `slack:${team}:${c.id}`));
      return r.response_metadata?.next_cursor;
    });
    return rooms;
  };
}

/**
 * The provider's `callerKind` for Slack: how the person in a Slack DM counts, from `users.info`. A
 * guest or someone from another workspace gets no memory in a DM, since a DM has nobody else to mark
 * them by. Returns null for a caller that isn't from eve's Slack channel; throws if Slack can't answer.
 */
export function slackCallerKind(
  options: SlackOptions,
): (caller: Caller) => Promise<RoomMember["kind"] | null> {
  const { lookUpPeople } = slackDirectory(options);
  return async (caller) => {
    if (caller.authenticator !== "slack-webhook") return null;
    const id = typeof caller.attributes.user_id === "string" ? caller.attributes.user_id : undefined;
    const team = /^slack:([A-Z0-9]+):/.exec(caller.principalId)?.[1];
    if (!id || !team) return "outside";
    const [person] = await lookUpPeople([id], team);
    return !person || person.closed ? "outside" : person.kind;
  };
}

/**
 * A `lint.onFinding` that sends each finding to its owner as a Slack DM. The owner is found by email
 * in `people`; a finding for a group or someone not in `people` throws, so lint logs it as undelivered
 * and reports it again next run.
 */
export function slackFindings(
  options: Pick<SlackOptions, "token" | "apiUrl" | "fetch"> & { people: Readonly<Record<string, Person>> },
): (finding: Finding) => Promise<void> {
  const api = new SlackApi(options);
  return async (finding) => {
    const email = finding.owner.startsWith("user:") ? finding.owner.slice(5).toLowerCase() : undefined;
    const id =
      email === undefined
        ? undefined
        : Object.entries(options.people).find(([, p]) => p.email.toLowerCase() === email)?.[0];
    if (!id) throw new Error(`No Slack user for ${finding.owner}`);
    await api.call("chat.postMessage", {
      channel: id,
      text: escapeText(
        `Memory check (${finding.check}): ${finding.message}\nNotes: ${finding.noteIds.join(", ")}`,
      ),
      mrkdwn: "false",
      unfurl_links: "false",
      unfurl_media: "false",
    });
  };
}
