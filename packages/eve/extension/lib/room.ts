import { appPrincipal, type Person, type Principal, type Room, roomKey } from "@dholliday3/open-memory";

/** The caller as eve's session reports it (`session.auth.current`). Only trusted channel data. */
export interface Caller {
  readonly principalId: string;
  readonly principalType: string;
  readonly authenticator: string;
  readonly attributes: Readonly<Record<string, string | readonly string[]>>;
}

/** Where eve says the conversation happens (`ctx.conversation`). */
export interface Conversation {
  readonly channel: { readonly kind: string; readonly name?: string };
  readonly space?: {
    readonly id: string;
    readonly type: "direct" | "shared";
    readonly visibility?: "public" | "private";
    readonly workspaceId?: string;
  };
}

export interface RoomOptions {
  /**
   * Who works here, keyed by Slack user id: the same `people` as open-memory's. Used only for callers
   * from eve's Slack channel (authenticator `slack-webhook`), since another channel's user id could
   * collide with a Slack id.
   */
  people?: Readonly<Record<string, Person>>;
  /**
   * Channel kinds that have no shared space, where a conversation is one person and the agent.
   * Default `["channel:eve"]`, eve's own HTTP channel (web chat, the TUI, `eve eval`). A chat channel
   * that reports no space recalls nothing.
   */
  webChannels?: readonly string[];
  /**
   * Which run of open-memory's `apps` a caller with no person behind it is, by id: a schedule
   * (`isScheduleAuth(caller)` from `eve/schedules`), or another bot's alert (its Slack id is
   * `caller.attributes.user_id`). Undefined turns memory off for it, as does leaving this out. It's never asked
   * about a person.
   */
  app?: (caller: Caller) => string | undefined;
  /** Override how a caller becomes a principal. Return undefined to turn memory off for this caller. */
  principal?: (caller: Caller) => Principal | undefined;
  /**
   * How the caller counts in their own DM or web chat, where no member list marks a guest. Anything but
   * `"member"`, or an error, turns memory off there; `null` means no opinion. For Slack, pass
   * `slackCallerKind({ token, people })`.
   */
  callerKind?: (
    caller: Caller,
  ) => Promise<"member" | "guest" | "outside" | null> | "member" | "guest" | "outside" | null;
}

const str = (v: string | readonly string[] | undefined): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;

/**
 * Who a turn is for. A schedule or a bot is one of `apps` when the `app` option names it, and otherwise nobody,
 * so memory is off. For a person, the email comes from `people` (Slack callers only, by Slack user id) or
 * from the caller's `email` attribute. No email, no principal: open-memory names people by email.
 */
export function principalOf(
  caller: Caller | null | undefined,
  options: RoomOptions = {},
): Principal | undefined {
  if (!caller) return undefined;
  if (options.principal) return options.principal(caller);
  const bot = str(caller.attributes.author_type) === "bot";
  if (caller.principalType !== "user" || bot) {
    // An anonymous visitor isn't a run either, whatever the option would say.
    const run = bot || caller.principalType === "runtime" || caller.principalType === "service";
    const app = run ? options.app?.(caller) : undefined;
    return app ? appPrincipal(app) : undefined;
  }
  const id = str(caller.attributes.user_id) ?? caller.principalId;
  const fromPeople = caller.authenticator === "slack-webhook" ? options.people?.[id]?.email : undefined;
  const email = fromPeople ?? str(caller.attributes.email);
  if (!email) return undefined;
  return { id, email, kind: "user" };
}

/**
 * The open-memory room for a conversation:
 * - a direct space is a DM with the caller;
 * - a shared space (a Slack channel or group DM) is a channel, keyed by the space id, whose members
 *   open-memory's `members` resolver looks up. A space whose visibility eve can't tell is private;
 * - no space, on a web channel, is a web chat with the caller;
 * - anything else is undefined, and nothing is recalled or written.
 *
 * A run with no person (`apps`) posts to whoever is in the space. In a DM that's looked up as a channel's members are,
 * but a DM keeps no notes of its own. With no space, from a schedule or a web channel, nobody is there and its reply goes nowhere.
 */
export function roomOf(
  principal: Principal,
  conversation: Conversation | undefined,
  options: RoomOptions = {},
): Room | undefined {
  const space = conversation?.space;
  const app = principal.kind === "app";
  if (space) {
    if (space.type === "direct" && app)
      return {
        kind: "scheduled",
        owner: principal,
        destination: { kind: "channel", id: space.id, visibility: "private" },
      };
    if (space.type === "direct") return { kind: "dm", principal };
    if (space.type === "shared")
      return {
        kind: "channel",
        id: space.id,
        visibility: space.visibility === "public" ? "public" : "private",
      };
    return undefined;
  }
  const web = options.webChannels ?? ["channel:eve"];
  if (app && conversation && ["schedule", ...web].includes(conversation.channel.kind))
    return { kind: "scheduled", owner: principal };
  if (conversation && web.includes(conversation.channel.kind)) return { kind: "web", principal };
  return undefined;
}

/**
 * The conversation a note written here cites: the room, and in a Slack thread the thread itself, so
 * the note links back to where it was decided.
 */
export function conversationSource(room: Room, caller: Caller | null | undefined): string {
  const key = roomKey(room);
  const thread = room.kind === "channel" ? str(caller?.attributes.thread_ts) : undefined;
  return thread && /^[0-9]+\.[0-9]+$/.test(thread) ? `conversation:${key}/${thread}` : `conversation:${key}`;
}

/** The Slack channel id in a space id such as `slack:T0123:C0456`, or undefined for another platform. */
export function slackChannelId(spaceId: string): string | undefined {
  const m = /^slack:[A-Z0-9]+:([CDG][A-Z0-9]+)$/.exec(spaceId);
  return m?.[1];
}
