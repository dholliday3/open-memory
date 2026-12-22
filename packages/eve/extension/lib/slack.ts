import { setTimeout as sleep } from "node:timers/promises";
import type { Finding, MembersResolver, Person, RoomMember, Storage } from "@dholliday3/open-memory";
import type { Caller } from "./room.js";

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

/** Slack users looked up with `users.info`, cached, and sorted into members, guests and outsiders. */
function slackDirectory(options: SlackOptions) {
  const api = new SlackApi(options);
  const ttl = options.cacheMs ?? 10 * 60_000;
  type Profiles = Record<string, { at: number; user: SlackUser }>;
  const users: Profiles = {};
  const fresh = (hit: Profiles[string] | undefined) => hit !== undefined && Date.now() - hit.at < ttl;

  /** Adds the profiles other processes looked up. A store that fails only costs the lookups. */
  const readStore = async () => {
    const saved = await options.store?.getOperation(USERS_KEY).catch(() => undefined);
    for (const [id, hit] of Object.entries(JSON.parse(saved ?? "{}") as Profiles))
      if (fresh(hit) && hit.at > (users[id]?.at ?? 0)) users[id] = hit;
  };

  const lookUp = async (id: string): Promise<void> => {
    const { user } = await api.call<{ user: SlackUser }>("users.info", { user: id });
    // Only what `kindOf` reads: these are kept in storage.
    const { team_id, deleted, is_bot, is_restricted, is_ultra_restricted, is_stranger, profile } = user;
    const flags = { team_id, deleted, is_bot, is_restricted, is_ultra_restricted, is_stranger };
    users[id] = { at: Date.now(), user: { id, ...flags, profile: { email: profile?.email } } };
  };

  /** The profiles of these users, in order, from the cache where it's fresh. */
  const usersInfo = async (ids: readonly string[]): Promise<SlackUser[]> => {
    const missing = () => ids.filter((id) => !fresh(users[id]));
    if (missing().length > 0) await readStore();
    const queue = missing();
    if (queue.length > 0) {
      const errors: unknown[] = [];
      const worker = async () => {
        for (let id = queue.shift(); id !== undefined && errors.length === 0; id = queue.shift())
          await lookUp(id).catch((error: unknown) => errors.push(error));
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

  /** How a user counts in `team`. An unknown workspace or a missing email is outside. */
  const kindOf = (user: SlackUser, team: string): { kind: RoomMember["kind"]; email: string | undefined } => {
    const email = options.people?.[user.id]?.email ?? user.profile?.email;
    const outside =
      user.is_stranger === true || user.team_id === undefined || user.team_id !== team || email === undefined;
    const kind: RoomMember["kind"] = outside
      ? "outside"
      : user.is_restricted || user.is_ultra_restricted
        ? "guest"
        : "member";
    return { kind, email };
  };

  return { api, usersInfo, kindOf };
}

/**
 * open-memory's `members` resolver for Slack channels, keyed by eve's space id (`slack:T…:C…`).
 * Guests (single- and multi-channel) and people from other workspaces (Slack Connect) are guests and
 * outside members, so they hold only their own `user:` token and company notes stay out of the room.
 * Anyone without an email is outside, except the workspace's own bots, which are left out. If Slack can't answer, the members are unknown and recall
 * narrows to nothing.
 */
export function slackMembers(options: SlackOptions): MembersResolver {
  const { api, usersInfo, kindOf } = slackDirectory(options);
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

  return async (room) => {
    const m = /^slack:([A-Z0-9]+):([CG][A-Z0-9]+)$/.exec(room.id);
    if (!m) return undefined;
    const [, team, channel] = m as unknown as [string, string, string];
    const ids: string[] = [];
    let cursor = "";
    do {
      const page = await api.call<{ members: string[]; response_metadata?: { next_cursor?: string } }>(
        "conversations.members",
        { channel, limit: "1000", ...(cursor ? { cursor } : {}) },
      );
      ids.push(...page.members);
      cursor = page.response_metadata?.next_cursor ?? "";
    } while (cursor);
    const me = await botId();
    const members: RoomMember[] = [];
    for (const user of await usersInfo([...new Set(ids)].filter((id) => id !== me))) {
      const { id } = user;
      if (user.deleted) continue;
      const ownBot = user.is_bot === true && user.team_id === team;
      if (ownBot && options.bots !== "outside") continue;
      const found = kindOf(user, team);
      const { email } = found;
      const kind = ownBot ? "outside" : found.kind;
      members.push({ principal: { id, email: email ?? `${id}@slack.invalid`, kind: "user" }, kind });
    }
    return members;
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
  const { usersInfo, kindOf } = slackDirectory(options);
  return async (caller) => {
    if (caller.authenticator !== "slack-webhook") return null;
    const id = typeof caller.attributes.user_id === "string" ? caller.attributes.user_id : undefined;
    const team = /^slack:([A-Z0-9]+):/.exec(caller.principalId)?.[1];
    if (!id || !team) return "outside";
    const [user] = (await usersInfo([id])) as [SlackUser];
    if (user.deleted) return "outside";
    return kindOf(user, team).kind;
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
