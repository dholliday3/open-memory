import type { Finding, MembersResolver, Person, RoomMember } from "@dholliday3/open-memory";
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

export class SlackApi {
  private readonly url: string;
  private readonly fetch: typeof fetch;
  constructor(private readonly options: Pick<SlackOptions, "token" | "apiUrl" | "fetch">) {
    this.url = (options.apiUrl ?? "https://slack.com/api").replace(/\/$/, "");
    this.fetch = options.fetch ?? fetch;
  }

  async call<T>(method: string, params: Record<string, string>): Promise<T> {
    const abort = new AbortController();
    const timer = setTimeout(
      () => abort.abort(new Error(`Slack ${method} took longer than ${SLACK_TIMEOUT_MS} ms`)),
      SLACK_TIMEOUT_MS,
    );
    try {
      const res = await this.fetch(`${this.url}/${method}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.options.token}`,
          "content-type": "application/x-www-form-urlencoded; charset=utf-8",
        },
        body: new URLSearchParams(params).toString(),
        signal: abort.signal,
      });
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
  const users = new Map<string, { at: number; user: SlackUser }>();

  const userInfo = async (id: string): Promise<SlackUser> => {
    const hit = users.get(id);
    if (hit && Date.now() - hit.at < ttl) return hit.user;
    const { user } = await api.call<{ user: SlackUser }>("users.info", { user: id });
    users.set(id, { at: Date.now(), user });
    return user;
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

  return { api, userInfo, kindOf };
}

/**
 * open-memory's `members` resolver for Slack channels, keyed by eve's space id (`slack:T…:C…`).
 * Guests (single- and multi-channel) and people from other workspaces (Slack Connect) are guests and
 * outside members, so they hold only their own `user:` token and company notes stay out of the room.
 * Anyone without an email is outside, except the workspace's own bots, which are left out. If Slack can't answer, the members are unknown and recall
 * narrows to nothing.
 */
export function slackMembers(options: SlackOptions): MembersResolver {
  const { api, userInfo, kindOf } = slackDirectory(options);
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
    for (const id of new Set(ids)) {
      if (id === me) continue;
      const user = await userInfo(id);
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
  const { userInfo, kindOf } = slackDirectory(options);
  return async (caller) => {
    if (caller.authenticator !== "slack-webhook") return null;
    const id = typeof caller.attributes.user_id === "string" ? caller.attributes.user_id : undefined;
    const team = /^slack:([A-Z0-9]+):/.exec(caller.principalId)?.[1];
    if (!id || !team) return "outside";
    const user = await userInfo(id);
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
      text: `Memory check (${finding.check}): ${finding.message}\nNotes: ${finding.noteIds.join(", ")}`,
      unfurl_links: "false",
      unfurl_media: "false",
    });
  };
}
