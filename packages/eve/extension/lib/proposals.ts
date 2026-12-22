import { createHmac, timingSafeEqual } from "node:crypto";
import {
  isRefusal,
  type Note,
  type OpenMemory,
  OpenMemoryError,
  type Person,
  type Principal,
  type Proposal,
  type Scope,
} from "@dholliday3/open-memory";
import { escapeText, SlackApi } from "./slack.js";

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
  /** The Slack workspace id (`T…`). A button pressed from any other workspace, or from none, is refused. */
  teamId: string;
  /** How to name each scope on a card. Default `department:sales` → "sales", `company` → "the whole company". */
  scopeName?: (scope: Scope) => string;
  /** For tests: Slack's API root and a fetch. */
  apiUrl?: string;
  fetch?: typeof fetch;
}

export interface SlackProposals {
  /**
   * Brings a proposal's cards up to date: a card for each decider, the note's current text, the outcome once
   * decided or closed. Runs on every proposal and decision in this process; call it again (from a schedule,
   * say) for proposals made where this didn't run. Safe to repeat.
   */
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
  /**
   * Catches up every proposal in storage: cards for proposals made where this didn't run, the current text
   * on every card, and the outcome on cards for proposals decided elsewhere. Run it on a schedule (every few
   * minutes) whenever more than one process can propose or decide.
   */
  sync(): Promise<void>;
  /** Waits for cards already queued by proposals, decisions and presses; never for a sync. */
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
  /** The note version the card shows. */
  version?: number;
  /** The card shows the outcome. */
  settled?: boolean;
  /** The card was cleared because its person may no longer decide. */
  revoked?: boolean;
  /** Failed updates in a row. */
  tries?: number;
}

/** Cuts to at most `max` UTF-16 units (how Slack counts), never inside an emoji. */
const cut = (t: string, max: number) => {
  if (t.length <= max) return t;
  let out = "";
  for (const ch of t) {
    if (out.length + ch.length > max - 1) break;
    out += ch;
  }
  return `${out}…`;
};
/** The whole text in pieces of at most `max`, broken after a line where there is one, never inside an emoji. */
const pieces = (t: string, max: number): string[] => {
  const out: string[] = [];
  let rest = t;
  while (rest.length > max) {
    let end = rest.lastIndexOf("\n", max - 1) + 1;
    if (end === 0) end = /[\uD800-\uDBFF]/.test(rest[max - 1] ?? "") ? max - 1 : max;
    out.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return [...out, rest].filter((piece) => piece.trim() !== "");
};
/** A conversation's address means nothing to a reader and isn't for them. */
const hideConversations = (t: string) => t.replace(/conversation:\S+/g, "a conversation");
/** How many times a card that won't update is tried before it's left as it is. */
const MAX_TRIES = 5;
const TITLE_MAX = 200;
/** Slack refuses a section over 3000 characters, so a long note takes several. */
const SECTION_MAX = 2900;

/**
 * Sends each proposal to the people who may decide it as a Slack DM with Approve and Reject buttons, and
 * decides it when one is pressed. The note's text is shown as plain text, never as Slack markup, since an
 * agent wrote it from a conversation. Wire the buttons with eve's `onInteraction` or `slackInteractions`.
 */
export function slackProposals(options: SlackProposalsOptions): SlackProposals {
  const { memory } = options;
  if (typeof options.teamId !== "string" || options.teamId.trim() === "")
    throw new OpenMemoryError(
      "config_error",
      "slackProposals needs teamId, the Slack workspace id (T…), so a card pressed from another workspace is refused.",
      ["teamId"],
    );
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
  const warn = (what: string, error: unknown) => logger.warn?.(what, { error: String(error) });
  // One queue per proposal, so a press waits only for its own proposal's cards, never for a whole sync.
  const queues = new Map<string, Promise<unknown>>();
  /** Jobs for proposals and decisions, which `flush()` waits for; a sync's jobs aren't among them. */
  const tracked = new Set<Promise<unknown>>();
  const enqueue = <T>(proposalId: string, job: () => Promise<T>, track = true): Promise<T> => {
    const run = (queues.get(proposalId) ?? Promise.resolve()).then(job);
    const tail = run.then(
      () => undefined,
      (error) => warn("slack proposal card failed", error),
    );
    queues.set(proposalId, tail);
    if (track) tracked.add(tail);
    void tail.then(() => {
      tracked.delete(tail);
      if (queues.get(proposalId) === tail) queues.delete(proposalId);
    });
    return run;
  };
  const flush = async () => {
    await Promise.all([...tracked]);
  };

  const readCards = async (proposalId: string): Promise<Card[]> =>
    JSON.parse((await storage.getOperation(CARDS_KEY(proposalId))) ?? "[]") as Card[];
  /**
   * Saves cards merged with what's stored now, so cards another process sent meanwhile aren't dropped.
   * Two processes can still each send someone a card at once; both are kept, so both get the outcome.
   */
  const saveCards = async (proposalId: string, cards: Card[]) => {
    const stored = await readCards(proposalId);
    const mine = new Map(cards.map((c) => [`${c.channel}:${c.ts}`, c]));
    const merged = [...cards, ...stored.filter((c) => !mine.has(`${c.channel}:${c.ts}`))];
    await storage.putOperation(CARDS_KEY(proposalId), JSON.stringify(merged));
  };
  const plain = (text: string) => [{ type: "section", text: { type: "plain_text", text } }];

  function render(proposal: Proposal, note: Note) {
    const scope = scopeName(proposal.targetScope);
    const title = cut(note.title, TITLE_MAX);
    const sources = note.sources
      .map((s) => cut(s.uri, 200))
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
      ...pieces(`${note.title}\n\n${note.body}`, SECTION_MAX).flatMap(plain),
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
            value: `${proposal.id}@${note.version}`,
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
            value: `${proposal.id}@${note.version}`,
          },
        ],
      },
    ];
    return {
      text: escapeText(`${nameOf(proposal.proposedBy)} asks to share "${title}" with ${scope}.`),
      mrkdwn: "false",
      blocks: JSON.stringify(blocks),
    };
  }

  /**
   * Brings a proposal's cards up to date: a new card for each decider without one, the current text on
   * each card that shows an older version of the note, and the outcome once it's decided or closed.
   */
  async function notify(proposalId: string): Promise<{ sent: string[] }> {
    const pending = await memory.deciders({ principal: NOTIFIER, proposalId });
    if (!pending) {
      await settle(proposalId);
      return { sent: [] };
    }
    const { proposal, note, deciders } = pending;
    // Edited since it was proposed: it can't be approved until its owner proposes it again, which updates
    // the cards then. Until that, cards keep what was proposed.
    if (proposal.noteVersion !== undefined && proposal.noteVersion !== note.version) return { sent: [] };
    const cards = await readCards(proposalId);
    const message = render(proposal, note);
    const ids = new Set(deciders.map((d) => d.id));
    const sent: string[] = [];
    for (const card of cards) {
      const decider = ids.has(card.user);
      // Up to date when it shows this version, with buttons for a decider and without for anyone else.
      if (card.version === note.version && (card.revoked ?? false) === !decider) continue;
      if ((card.tries ?? 0) >= MAX_TRIES) continue;
      try {
        if (decider) await api.call("chat.update", { channel: card.channel, ts: card.ts, ...message });
        else {
          const text = "This proposal changed, and it isn't yours to decide any more.";
          await api.call("chat.update", {
            channel: card.channel,
            ts: card.ts,
            text,
            blocks: JSON.stringify(plain(text)),
          });
        }
        card.version = note.version;
        card.revoked = !decider;
        card.tries = 0;
      } catch (error) {
        card.tries = (card.tries ?? 0) + 1;
        warn("slack proposal card update failed", error);
      }
      await saveCards(proposalId, cards);
    }
    for (const who of deciders) {
      if (cards.some((c) => c.user === who.id)) continue;
      try {
        const r = await api.call<{ channel?: string; ts?: string }>("chat.postMessage", {
          channel: who.id,
          ...message,
          unfurl_links: "false",
          unfurl_media: "false",
        });
        if (r.channel && r.ts)
          cards.push({ user: who.id, channel: r.channel, ts: r.ts, version: note.version, revoked: false });
        sent.push(who.id);
        await saveCards(proposalId, cards);
      } catch (error) {
        warn("slack proposal card failed", error);
      }
    }
    return { sent };
  }

  /** Every card for a decided or closed proposal shows the outcome, with the note's text and buttons gone. */
  async function settle(proposalId: string) {
    const proposal = await storage.getProposal(proposalId);
    if (!proposal?.decision) return;
    const scope = scopeName(proposal.targetScope);
    const by = proposal.decidedBy ?? "";
    // Closed, not decided: the note was archived, forgotten or replaced by its owner, or lint closed it.
    const closed = proposal.reason !== undefined && (by === proposal.proposedBy || !by.startsWith("user:"));
    const why = proposal.reason ? ` ${cut(hideConversations(proposal.reason), 300)}` : "";
    const outcome = closed
      ? `Closed without sharing with ${scope}.${why}`
      : `${proposal.decision === "approve" ? "Shared with" : "Not shared with"} ${scope}, decided by ${nameOf(by)}.${why}`;
    const cards = await readCards(proposalId);
    let changed = false;
    for (const c of cards) {
      if (c.settled || (c.tries ?? 0) >= MAX_TRIES) continue;
      changed = true;
      try {
        await api.call("chat.update", {
          channel: c.channel,
          ts: c.ts,
          text: escapeText(outcome),
          blocks: JSON.stringify(plain(outcome)),
        });
        c.settled = true;
        c.tries = 0;
      } catch (error) {
        c.tries = (c.tries ?? 0) + 1;
        warn("slack proposal card update failed", error);
      }
    }
    if (changed) await saveCards(proposalId, cards);
  }

  /** Catches up every proposal: missing or out-of-date cards, and outcomes decided in another process. */
  async function sync(): Promise<void> {
    for (const p of await storage.listProposals())
      await enqueue(
        p.id,
        async () => {
          if (p.decision === undefined) await notify(p.id);
          else if ((await readCards(p.id)).some((c) => !c.settled && (c.tries ?? 0) < MAX_TRIES))
            await settle(p.id);
        },
        false,
      ).catch(() => undefined);
  }

  const off = memory.on("change", (p) => {
    if (typeof p.proposalId !== "string") return;
    const id = p.proposalId;
    if (p.action === "propose") void enqueue(id, () => notify(id)).catch(() => undefined);
    else if (p.action === "decide" || p.action === "close")
      void enqueue(id, () => settle(id)).catch(() => undefined);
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
    // The button carries the note version the card showed: "<proposalId>@<version>".
    const at = action.value.lastIndexOf("@");
    const proposalId = at > 0 ? action.value.slice(0, at) : action.value;
    const shown = at > 0 ? Number(action.value.slice(at + 1)) : undefined;
    const noteVersion = shown !== undefined && Number.isInteger(shown) && shown > 0 ? shown : undefined;
    // A refusal is a reply under the card; the card itself keeps its buttons for someone who may press them.
    const reply = async (text: string) => {
      if (!p.channel?.id || !p.message?.ts) return;
      try {
        await api.call("chat.postMessage", {
          channel: p.channel.id,
          thread_ts: p.message.ts,
          text: escapeText(text),
          mrkdwn: "false",
        });
      } catch (error) {
        warn("slack proposal reply failed", error);
      }
    };
    const userId = p.user?.id ?? "";
    const person = Object.hasOwn(options.people, userId) ? options.people[userId] : undefined;
    if (!person || p.team?.id !== options.teamId) {
      await reply("Only people in the access config can decide proposals.");
      return true;
    }
    const principal: Principal = { id: userId, email: person.email, kind: "user" };
    if (action.action_id === APPROVE_ACTION && noteVersion === undefined) {
      await reply("This card doesn't say which version of the note it showed, so it can't approve it.");
      await enqueue(proposalId, () => notify(proposalId)).catch(() => undefined);
      return true;
    }
    try {
      await memory.decide({
        principal,
        proposalId,
        decision: action.action_id === APPROVE_ACTION ? "approve" : "reject",
        ...(noteVersion !== undefined ? { noteVersion } : {}),
      });
    } catch (error) {
      if (isRefusal(error) || error instanceof OpenMemoryError) await reply(error.message);
      else {
        warn("slack proposal decision failed", error);
        await reply("That didn't go through. Try again in a moment.");
      }
    }
    // Whatever happened, the card should now show where the proposal stands: decided, closed or current.
    await enqueue(proposalId, () => notify(proposalId)).catch(() => undefined);
    return true;
  }

  return {
    notify: (id) => enqueue(id, () => notify(id)),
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
    sync,
    flush,
    stop: () => off(),
  };
}

/** Slack's interaction payloads are small; anything bigger isn't one. */
const MAX_BODY = 1_000_000;

/** Reads a request body, giving up past `max` bytes whatever Content-Length says. */
async function readLimited(request: Request, max: number): Promise<string | undefined> {
  if (Number(request.headers.get("content-length") ?? 0) > max) return undefined;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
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
  if (typeof options.signingSecret !== "string" || options.signingSecret.length === 0)
    throw new Error("slackInteractions needs the Slack app's signing secret.");
  const now = options.now ?? Date.now;
  return async (request) => {
    const raw = await readLimited(request, MAX_BODY);
    if (raw === undefined) return new Response("too large", { status: 413 });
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
    try {
      await options.onPayload(payload);
    } catch {
      return new Response("failed", { status: 500 });
    }
    return new Response("", { status: 200 });
  };
}
