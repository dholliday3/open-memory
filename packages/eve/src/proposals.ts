import { createHmac, timingSafeEqual } from "node:crypto";
import { isRefusal, type OpenMemory, type Person, type Principal, type Scope } from "@open-memory/core";
import { SlackApi } from "./slack.js";

export const APPROVE_ACTION = "open_memory_approve";
export const REJECT_ACTION = "open_memory_reject";
/** Where the cards sent for each proposal are kept, so a decision made anywhere updates all of them. */
const CARDS_KEY = (proposalId: string) => `open-memory:slack-cards:${proposalId}`;
const NOTIFIER: Principal = { id: "slack-proposals", email: "proposals@open-memory.invalid", kind: "app" };

export interface SlackProposalsOptions {
  memory: OpenMemory;
  /** The bot token. Needs `chat:write`. */
  token: string;
  /** Who works here, keyed by Slack user id: the same map given to `openMemory()`. Cards go to these ids. */
  people: Readonly<Record<string, Person>>;
  /** The Slack workspace id (`T…`). When set, a button pressed from another workspace is refused. */
  teamId?: string;
  /** How to name each scope on a card. Default `department:sales` → "sales", `company` → "the whole company". */
  scopeName?: (scope: Scope) => string;
  /** For tests: Slack's API root and a fetch. */
  apiUrl?: string;
  fetch?: typeof fetch;
}

export interface SlackProposals {
  /** Sends the card for a proposal to everyone who may decide it. Called on every proposal; safe to repeat. */
  notify(proposalId: string): Promise<{ sent: string[] }>;
  /**
   * Handles a Slack `block_actions` payload (already verified, see `slackInteractions`): an Approve or Reject
   * press decides the proposal as the person who pressed it, then every card for it shows the outcome.
   * Returns false for a payload that isn't one of these buttons.
   */
  handle(payload: unknown): Promise<boolean>;
  /**
   * The same, for eve's Slack channel, which checks Slack's signature itself:
   * `slackChannel({ onInteraction: (action, ctx) => cards.onInteraction(action, ctx) })`.
   */
  onInteraction(
    action: EveSlackAction,
    ctx: { slack: { channelId: string; teamId: string | undefined } },
  ): Promise<void>;
  /** Waits for cards queued by proposals and decisions to be sent or updated. */
  flush(): Promise<void>;
  /** Stops listening for proposals. */
  stop(): void;
}

/** The fields of eve's `SlackInteractionAction` (eve 1.16.0) this reads. */
export interface EveSlackAction {
  actionId: string;
  value?: string;
  messageTs?: string;
  user: { id: string };
}

interface Card {
  user: string;
  channel: string;
  ts: string;
}

/**
 * Sends each proposal to the people who may decide it as a Slack DM with Approve and Reject buttons, and
 * decides it when one is pressed. The note's text is shown as plain text, never as Slack markup, since an
 * agent wrote it from a conversation. Wire the buttons with `slackInteractions`.
 */
export function slackProposals(options: SlackProposalsOptions): SlackProposals {
  const { memory } = options;
  const storage = memory.config.storage;
  const api = new SlackApi(options);
  const logger = memory.config.logger;
  const scopeName =
    options.scopeName ??
    ((s: Scope) => (s === "company" ? "the whole company" : s.startsWith("department:") ? s.slice(11) : s));
  const nameOf = (actor: string) => {
    const email = actor.startsWith("user:") ? actor.slice(5).toLowerCase() : undefined;
    const p = email ? Object.values(options.people).find((x) => x.email.toLowerCase() === email) : undefined;
    return p?.name ?? email ?? actor;
  };
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (job: () => Promise<unknown>) => {
    queue = queue.then(job).then(
      () => undefined,
      (error) => logger.warn?.("slack proposal card failed", { error: String(error) }),
    );
  };

  const readCards = async (proposalId: string): Promise<Card[]> =>
    JSON.parse((await storage.getOperation(CARDS_KEY(proposalId))) ?? "[]") as Card[];

  async function notify(proposalId: string): Promise<{ sent: string[] }> {
    const pending = await memory.deciders({ principal: NOTIFIER, proposalId });
    if (!pending) return { sent: [] };
    const { proposal, note, deciders } = pending;
    const cards = await readCards(proposalId);
    const scope = scopeName(proposal.targetScope);
    const body = note.body.length > 2500 ? `${note.body.slice(0, 2500)}…` : note.body;
    const sources = note.sources
      .map((s) => s.uri)
      .filter((u) => !u.startsWith("conversation:"))
      .slice(0, 5);
    const blocks = [
      {
        type: "section",
        text: {
          type: "plain_text",
          text: `${nameOf(proposal.proposedBy)} asks to share a note with ${scope}.`,
        },
      },
      { type: "section", text: { type: "plain_text", text: `${note.title}\n\n${body}` } },
      {
        type: "context",
        elements: [
          {
            type: "plain_text",
            text:
              sources.length > 0
                ? `Based on: ${sources.join(", ")}. Written by the agent from a conversation; check it before sharing.`
                : "Written by the agent from a conversation; check it before sharing.",
          },
        ],
      },
      {
        type: "actions",
        block_id: "open_memory_proposal",
        elements: [
          {
            type: "button",
            action_id: APPROVE_ACTION,
            style: "primary",
            text: { type: "plain_text", text: "Approve" },
            value: proposal.id,
            confirm: {
              title: { type: "plain_text", text: "Share this note?" },
              text: { type: "plain_text", text: `Everyone in ${scope} will be able to read it.` },
              confirm: { type: "plain_text", text: "Share it" },
              deny: { type: "plain_text", text: "Cancel" },
            },
          },
          {
            type: "button",
            action_id: REJECT_ACTION,
            text: { type: "plain_text", text: "Reject" },
            value: proposal.id,
          },
        ],
      },
    ];
    const sent: string[] = [];
    for (const who of deciders) {
      if (cards.some((c) => c.user === who.id)) continue;
      const r = await api.call<{ channel?: string; ts?: string }>("chat.postMessage", {
        channel: who.id,
        text: `${nameOf(proposal.proposedBy)} asks to share "${note.title}" with ${scope}.`,
        blocks: JSON.stringify(blocks),
        unfurl_links: "false",
        unfurl_media: "false",
      });
      if (r.channel && r.ts) cards.push({ user: who.id, channel: r.channel, ts: r.ts });
      sent.push(who.id);
      await storage.putOperation(CARDS_KEY(proposalId), JSON.stringify(cards));
    }
    return { sent };
  }

  /** Every card for a decided proposal shows the outcome and loses its buttons. */
  async function settle(proposalId: string) {
    const proposal = await storage.getProposal(proposalId);
    if (!proposal?.decision) return;
    const outcome = `${proposal.decision === "approve" ? "Shared with" : "Not shared with"} ${scopeName(proposal.targetScope)}, decided by ${nameOf(proposal.decidedBy ?? "")}.`;
    for (const c of await readCards(proposalId))
      await api.call("chat.update", {
        channel: c.channel,
        ts: c.ts,
        text: outcome,
        blocks: JSON.stringify([{ type: "section", text: { type: "plain_text", text: outcome } }]),
      });
  }

  const off = memory.on("change", (p) => {
    if (typeof p.proposalId !== "string") return;
    const id = p.proposalId;
    if (p.action === "propose") enqueue(() => notify(id));
    else if (p.action === "decide") enqueue(() => settle(id));
  });

  async function handle(payload: unknown): Promise<boolean> {
    const p = payload as {
      type?: string;
      user?: { id?: string };
      team?: { id?: string };
      channel?: { id?: string };
      message?: { ts?: string };
      actions?: Array<{ action_id?: string; value?: string }>;
    };
    if (p?.type !== "block_actions") return false;
    const action = p.actions?.find((a) => a.action_id === APPROVE_ACTION || a.action_id === REJECT_ACTION);
    if (!action || typeof action.value !== "string") return false;
    const reply = async (text: string) => {
      if (p.channel?.id && p.message?.ts)
        await api.call("chat.update", {
          channel: p.channel.id,
          ts: p.message.ts,
          text,
          blocks: JSON.stringify([{ type: "section", text: { type: "plain_text", text } }]),
        });
    };
    const userId = p.user?.id ?? "";
    const person = Object.hasOwn(options.people, userId) ? options.people[userId] : undefined;
    if (!person || (options.teamId !== undefined && p.team?.id !== options.teamId)) {
      await reply("Only people in the access config can decide proposals.");
      return true;
    }
    const principal: Principal = { id: userId, email: person.email, kind: "user" };
    try {
      await memory.decide({
        principal,
        proposalId: action.value,
        decision: action.action_id === APPROVE_ACTION ? "approve" : "reject",
      });
    } catch (error) {
      if (!isRefusal(error)) throw error;
      await reply(error.message);
      return true;
    }
    await queue;
    return true;
  }

  return {
    notify: (id) => {
      const run = queue.then(() => notify(id));
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    handle,
    onInteraction: async (action, ctx) => {
      await handle({
        type: "block_actions",
        user: { id: action.user?.id },
        team: { id: ctx.slack.teamId },
        channel: { id: ctx.slack.channelId },
        message: { ts: action.messageTs },
        actions: [{ action_id: action.actionId, value: action.value }],
      });
    },
    flush: () => queue,
    stop: off,
  };
}

export interface SlackInteractionsOptions {
  /** The Slack app's signing secret. */
  signingSecret: string;
  /** Called with each verified interaction payload. */
  onPayload: (payload: unknown) => Promise<unknown>;
  /** For tests: the time now in ms. */
  now?: () => number;
}

/**
 * A fetch-style handler for Slack's interactivity request URL. It checks Slack's signature and timestamp
 * (five minutes either way), then passes the payload on. Anything unsigned answers 401.
 */
export function slackInteractions(
  options: SlackInteractionsOptions,
): (request: Request) => Promise<Response> {
  const now = options.now ?? Date.now;
  return async (request) => {
    const raw = await request.text();
    const ts = request.headers.get("x-slack-request-timestamp") ?? "";
    const sig = request.headers.get("x-slack-signature") ?? "";
    const seconds = Number(ts);
    if (!/^\d+$/.test(ts) || Math.abs(now() / 1000 - seconds) > 300)
      return new Response("stale", { status: 401 });
    const expected = `v0=${createHmac("sha256", options.signingSecret).update(`v0:${ts}:${raw}`).digest("hex")}`;
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b))
      return new Response("bad signature", { status: 401 });
    const form = new URLSearchParams(raw).get("payload");
    if (form === null) return new Response("no payload", { status: 400 });
    let payload: unknown;
    try {
      payload = JSON.parse(form);
    } catch {
      return new Response("bad payload", { status: 400 });
    }
    await options.onPayload(payload);
    return new Response("", { status: 200 });
  };
}
