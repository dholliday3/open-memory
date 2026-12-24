import { fromRoom, memoryStorage, type OpenMemoryOptions, openMemory } from "@dholliday3/open-memory";

/** Slack user ids, as eve reports them in `session.auth.current.attributes.user_id`. */
export const people = {
  U0ANA: { name: "Ana", email: "ana@acme.test", groups: ["admins"] },
  U0BOB: { name: "Bob", email: "bob@acme.test", groups: [] },
};

export const TEAM = "T0ACME";
export const scope = { key: "scope-acme", namespace: "app:triage-bot:notes", value: "acme" };

export function caller(userId: string, attributes: Record<string, string> = {}) {
  return {
    principalId: `slack:${TEAM}:${userId}`,
    principalType: "user",
    authenticator: "slack-webhook",
    attributes: { user_id: userId, team_id: TEAM, author_type: "user", ...attributes },
  };
}

export const runtime = {
  principalId: "eve:app",
  principalType: "runtime",
  authenticator: "app",
  attributes: {},
};

/** Another app's bot, posting in Slack. */
export const bot = (userId: string) => ({
  principalId: `slack:${TEAM}:${userId}`,
  principalType: "service",
  authenticator: "slack-webhook",
  attributes: { user_id: userId, team_id: TEAM, author_type: "bot" },
});

/** Where eve runs a Markdown schedule. */
export const schedule = { channel: { kind: "schedule", name: "weekly-tidy" } };

export const slackDm = (id = "D0ANA") => ({
  channel: { kind: "channel:slack" },
  space: {
    id: `slack:${TEAM}:${id}`,
    type: "direct" as const,
    visibility: "private" as const,
    workspaceId: `slack:${TEAM}`,
  },
});

export const slackChannel = (id: string, visibility: "public" | "private" = "private") => ({
  channel: { kind: "channel:slack" },
  space: { id: `slack:${TEAM}:${id}`, type: "shared" as const, visibility, workspaceId: `slack:${TEAM}` },
});

export const web = { channel: { kind: "channel:eve", name: "eve" } };

let n = 0;
export function smallMemory(extra: Partial<OpenMemoryOptions> = {}) {
  return openMemory({
    storage: memoryStorage(),
    people,
    audience: fromRoom({
      known: (uri) => (uri.startsWith("https://docs.acme.test/") ? ["public"] : undefined),
    }),
    ids: (title) => `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${++n}`,
    ...extra,
  });
}

/** The context eve passes a recall handler, cut down to what the provider reads. */
export function recallContext(current: unknown, conversation: unknown, text = "", key = scope.key) {
  return {
    abortSignal: new AbortController().signal,
    messages: [],
    operationId: "op-1",
    session: { id: "session-1", auth: { current, initiator: current } },
    conversation,
    memory: { scope: { ...scope, key }, slot: "notes" },
    turn: { id: "turn-1", sequence: 1, input: [{ role: "user", content: [{ type: "text", text }] }] },
    // biome-ignore lint/suspicious/noExplicitAny: a test double for eve's context
  } as any;
}

export function toolsContext(current: unknown, conversation: unknown, key = scope.key) {
  return {
    abortSignal: new AbortController().signal,
    channel: { kind: "channel:slack" },
    session: { id: "session-1", auth: { current, initiator: current } },
    conversation,
    memory: { scope: { ...scope, key }, slot: "notes" },
    // biome-ignore lint/suspicious/noExplicitAny: a test double for eve's context
  } as any;
}

interface FakeUser {
  id: string;
  team_id?: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_restricted?: boolean;
  is_stranger?: boolean;
  profile?: { email?: string };
}

/** A Slack Web API that answers from tables, and records every call. */
export function fakeSlack(tables: {
  channels: Record<string, string[]>;
  users: FakeUser[];
  down?: boolean;
  /** Methods this bot's token has no scope for. */
  denied?: string[];
  /** People per `users.list` page. */
  pageSize?: number;
}) {
  const calls: Array<{ method: string; params: Record<string, string> }> = [];
  let ts = 0;
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split("/").pop() ?? "";
    const params = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
    calls.push({ method, params });
    if (tables.down) return new Response("unavailable", { status: 503 });
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (tables.denied?.includes(method)) return json({ ok: false, error: "missing_scope" });
    switch (method) {
      case "auth.test":
        return json({ ok: true, user_id: "U0AGENT", team_id: TEAM });
      case "users.list": {
        const size = tables.pageSize ?? 1000;
        const from = Number(params.cursor ?? 0);
        const next = from + size < tables.users.length ? String(from + size) : "";
        return json({
          ok: true,
          members: tables.users.filter((u) => !u.is_stranger).slice(from, from + size),
          response_metadata: { next_cursor: next },
        });
      }
      case "users.lookupByEmail": {
        const user = tables.users.find((u) => u.profile?.email?.toLowerCase() === params.email);
        return user ? json({ ok: true, user }) : json({ ok: false, error: "users_not_found" });
      }
      case "users.conversations": {
        // Without its own scope, Slack refuses the whole call when group DMs are asked for.
        if (params.types?.includes("mpim") && tables.denied?.includes("mpim"))
          return json({ ok: false, error: "missing_scope" });
        const ids = Object.keys(tables.channels).filter((c) =>
          tables.channels[c]?.includes(params.user ?? ""),
        );
        return json({ ok: true, channels: ids.map((id) => ({ id })) });
      }
      case "conversations.members": {
        const members = tables.channels[params.channel ?? ""];
        return members ? json({ ok: true, members }) : json({ ok: false, error: "channel_not_found" });
      }
      case "users.info": {
        const user = tables.users.find((u) => u.id === params.user);
        return user ? json({ ok: true, user }) : json({ ok: false, error: "user_not_found" });
      }
      case "chat.postMessage":
        return json({ ok: true, channel: `D${(params.channel ?? "").slice(1)}`, ts: `${++ts}.0` });
      case "chat.update":
        return json({ ok: true, channel: params.channel, ts: params.ts });
      default:
        return json({ ok: false, error: "unknown_method" });
    }
  };
  return { calls, fetch: fetch as typeof globalThis.fetch };
}

export const slackUsers: FakeUser[] = [
  { id: "U0AGENT", team_id: TEAM, is_bot: true },
  { id: "U0ANA", team_id: TEAM, profile: { email: "ana@acme.test" } },
  { id: "U0BOB", team_id: TEAM, profile: { email: "bob@acme.test" } },
  { id: "U0GUS", team_id: TEAM, is_restricted: true, profile: { email: "gus@partner.test" } },
  { id: "U0LINEAR", team_id: TEAM, is_bot: true, profile: {} },
  { id: "U0EXTBOT", team_id: "T0OTHER", is_bot: true, profile: {} },
  { id: "U0EXT", team_id: "T0OTHER", is_stranger: true, profile: { email: "eve@vendor.test" } },
];
