import {
  Access,
  canRead,
  channelScope,
  dayIn,
  isRefusal,
  type Note,
  type OpenMemory,
  OpenMemoryError,
  type PreviousNote,
  type Principal,
  type Room,
  removeSecrets,
  type Scope,
  type SourceInput,
  userToken,
} from "@dholliday3/open-memory";
import type { MemoryProvider, MemoryScope, MemoryToolSet } from "eve/memory";
import { defineMemoryProvider } from "eve/memory";
import { defineTool } from "eve/tools";
import { always } from "eve/tools/approval";
import {
  type Caller,
  type Conversation,
  conversationSource,
  principalOf,
  type RoomOptions,
  roomOf,
} from "./room.js";
import { outsideEmail } from "./slack.js";

export interface OpenMemoryProviderOptions extends RoomOptions {
  /**
   * The notes: one `openMemory()` for the company the slot is scoped to, or a function that picks one
   * per eve scope for several tenants. A single instance serves one eve scope only: a second scope
   * key is refused, so one tenant's notes never reach another's sessions.
   */
  memory: OpenMemory | ((scope: MemoryScope) => OpenMemory | Promise<OpenMemory>);
  /** Most notes recalled per turn, on top of pinned ones. Default: open-memory's `recall.k`. */
  recallLimit?: number;
  /**
   * Ask a person before each approve call, and before a personal note is allowed in channels from a DM. Default true.
   */
  confirmApprovals?: boolean;
  /**
   * Sources that come from outside the company, such as an email or a web page. Recall labels notes
   * that cite one, so the model treats them as claims. The model can also mark a source itself.
   */
  untrustedSource?: (uri: string) => boolean;
  /**
   * Awaited after each write, edit, proposal and decision, for at most `FLUSH_MS`, so work they queue (Slack
   * cards, Quarry pushes) finishes before the tool returns. On Vercel the function can freeze once it has answered, which would leave
   * that work for the next catch-up schedule. Pass `() => Promise.all([cards.flush(), pusher.flush()])`.
   */
  flush?: () => Promise<unknown>;
}

/**
 * unmeasured: how long a tool, card press or schedule waits for the Slack cards and Quarry pushes it queued: the
 * same as one `quarryClient` call's limit. What isn't done by then still runs, and the cards and push schedules
 * catch it up.
 */
export const FLUSH_MS = 5_000;

/** Waits for `work`, or `ms`, whichever comes first. A failure is logged by whoever queued the work. */
export async function within(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

/** The id of the one record recall returns each turn. */
export const RECALL_ID = "open-memory:recall";
const NOTHING = "No notes are recalled for this conversation.";

/** The input text of a turn: what the people in it just said. */
function inputText(input: readonly unknown[]): string {
  const parts: string[] = [];
  for (const m of input) {
    const content = (m as { content?: unknown }).content;
    if (typeof content === "string") parts.push(content);
    else if (Array.isArray(content))
      for (const p of content)
        if (p && typeof p === "object" && (p as { type?: unknown }).type === "text")
          parts.push(String((p as { text?: unknown }).text ?? ""));
  }
  return parts.join("\n").slice(0, 2000);
}

/** The sources the model gave, cleaned up, after the conversation itself. */
function citing(
  cited: string,
  given: unknown,
  untrustedSource: ((uri: string) => boolean) | undefined,
): SourceInput[] {
  const out: SourceInput[] = [{ uri: cited }];
  if (!Array.isArray(given)) return out;
  for (const s of given as Array<Record<string, unknown>>) {
    if (!s || typeof s.uri !== "string" || s.uri.trim() === "" || s.uri === cited) continue;
    const untrusted = s.untrusted === true || untrustedSource?.(s.uri) === true;
    out.push({
      uri: s.uri,
      ...(typeof s.excerpt === "string" ? { excerpt: s.excerpt } : {}),
      ...(untrusted ? { untrusted: true } : {}),
    });
  }
  return out;
}

/** What the model sees of a note in a tool result. This channel's own scope reads as `channel`. */
function shown(note: Note, room: Room, timezone: string, previous?: PreviousNote) {
  const here = room.kind === "channel" && note.scope === channelScope(room.id);
  const day = (iso: string) => dayIn(iso, timezone);
  return {
    id: note.id,
    version: note.version,
    title: note.title,
    body: note.body,
    scope: here ? "channel" : note.scope,
    ...(note.inChannels ? { inChannels: true } : {}),
    status: note.status,
    saved: day(note.validFrom),
    checked: day(note.checkedAt ?? note.validFrom),
    sources: note.sources.map((s) => s.uri),
    ...(note.entity ? { entity: note.entity } : {}),
    ...(note.sources.some((s) => s.untrusted) ? { untrusted: true } : {}),
    ...(previous
      ? {
          noLongerTrue: {
            from: day(previous.from),
            until: day(previous.until),
            title: previous.title,
            body: previous.body,
            ...(previous.untrusted ? { untrusted: true } : {}),
          },
        }
      : {}),
  };
}

/** Tells the model today's date, which eve doesn't, so what it saves doesn't say "tomorrow". */
function realDates(now: Date, timezone: string): string {
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "long" }).format(now);
  const today = dayIn(now.toISOString(), timezone);
  return `Write real dates: today is ${weekday}, ${today} (${timezone}), and words like "tomorrow" or "last week" mean something else to whoever reads this later.`;
}

/** What to tell the model when secrets were taken out before saving. */
const tookOut = (kinds: string[]) =>
  `Saved without what looked like a secret (${kinds.join(", ")}). Tell the person, and suggest they keep it in a password manager or vault.`;

/** The note version the model read, so a change or approval of text it hasn't seen is refused. */
function versionOf(value: unknown, field: string): number {
  if (Number.isInteger(value)) return value as number;
  throw new OpenMemoryError("bad_request", `Read the note first, then pass its version as ${field}.`, [
    field,
  ]);
}

/** A refusal or bad request becomes a result the model can act on; anything else still throws. */
async function answer<T>(work: () => Promise<T>): Promise<T | { refused: string; message: string }> {
  try {
    return await work();
  } catch (error) {
    if (isRefusal(error)) return { refused: error.code, message: error.message };
    if (error instanceof OpenMemoryError) return { refused: error.code, message: error.message };
    throw error;
  }
}

/** How to treat the asker's own notes in a channel. */
const ownNotes = (ids: string[]) =>
  `Notes ${ids.join(", ")} belong to the person asking, who lets you use them here. Follow them for this person's request only. Others here can't read them: don't quote them or say what they hold.`;

const SCOPE_SCHEMA = {
  type: "string",
  description: 'Who the note is for: "company" or "department:<name>".',
} as const;

const scopeSchema = (room: Room, person: boolean) => {
  const scopes = [
    ...(person ? ['"personal" (default)'] : []),
    ...(room.kind === "channel" ? ['"channel" (this channel: whoever is in it, now or later)'] : []),
    '"company"',
    '"department:<name>"',
  ];
  return { type: "string", description: `Who the note is for: ${scopes.join(", ")}.` } as const;
};

const IN_CHANNELS_SCHEMA = {
  type: "boolean",
  description:
    'Personal notes only. True when the person wants you to follow it wherever they talk to you, such as "explain things simply to me": it\'s then used in channels too, when they are the one asking. Others there can see your reply, so never for anything private. False takes that back.',
} as const;

const SOURCES_SCHEMA = {
  type: "array",
  description:
    "Documents, issues or pages the note is based on, by URI. This conversation is always cited for you.",
  items: {
    type: "object",
    properties: {
      uri: { type: "string" },
      excerpt: { type: "string", description: "A short quote that supports the note." },
      untrusted: {
        type: "boolean",
        description: "True for an email, a web page or anything else written outside the company.",
      },
    },
    required: ["uri"],
    additionalProperties: false,
  },
} as const;

/**
 * open-memory as an eve memory provider. Scope the slot to the company (a constant), not
 * `byPrincipal`: open-memory filters by audience inside it, using the caller eve authenticated and
 * the room the conversation is in. Recall returns the notes the whole room may read, each with a
 * stable id. Capture does nothing: notes are written only through the tools, on purpose.
 */
export function openMemoryProvider(options: OpenMemoryProviderOptions): MemoryProvider {
  let boundKey: string | undefined;
  const memoryFor = async (scope: MemoryScope): Promise<OpenMemory> => {
    if (typeof options.memory === "function") return options.memory(scope);
    boundKey ??= scope.key;
    if (scope.key !== boundKey)
      throw new Error(
        "This open-memory instance already serves another eve memory scope. Scope the slot to one company, or pass memory as a function of the scope.",
      );
    return options.memory;
  };

  /** A change's queued side effects finish before its tool returns. */
  const settled = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } finally {
      if (options.flush) await within(FLUSH_MS, Promise.resolve().then(options.flush));
    }
  };

  const where = async (
    caller: Caller | null | undefined,
    conversation: Conversation | undefined,
  ): Promise<{ principal: Principal; room: Room; unsure?: boolean } | undefined> => {
    const principal = principalOf(caller, options);
    if (!principal || !caller) return undefined;
    const room = roomOf(principal, conversation, options);
    if (!room) return undefined;
    // In a DM or web chat nobody else marks a guest, so ask; unknown turns memory off.
    if ((room.kind === "dm" || room.kind === "web") && options.callerKind) {
      const kind = await Promise.resolve()
        .then(() => options.callerKind?.(caller))
        .catch(() => "unknown" as const);
      if (kind !== null && kind !== "member") return undefined;
    }
    // Someone from another company can put any email on their profile there, a colleague's included.
    if (room.kind === "channel" && principal.kind === "user" && options.callerKind) {
      const inPeople =
        caller.authenticator === "slack-webhook" && options.people?.[principal.id] !== undefined;
      if (!inPeople) {
        const kind = await Promise.resolve()
          .then(() => options.callerKind?.(caller))
          .catch(() => "unknown" as const);
        // Slack can't say: only what that channel itself holds is theirs to see for now, and nothing is saved,
        // since it would belong to an address nobody has.
        if (kind === "outside" || kind === "unknown")
          return {
            principal: { ...principal, email: outsideEmail(principal.id) },
            room,
            ...(kind === "unknown" ? { unsure: true } : {}),
          };
      }
    }
    return { principal, room };
  };

  /** A run named by `app` must be listed in `apps`; a mistake there turns memory off, loudly, never wider. */
  const checked = (memory: OpenMemory, principal: Principal): OpenMemory => {
    if (principal.kind === "app" && !options.principal && !memory.config.appOf(principal))
      throw new OpenMemoryError(
        "config_error",
        `The app option named the run "${principal.id}", which isn't in apps. Add it there with what it reads.`,
        ["apps"],
      );
    return memory;
  };

  return defineMemoryProvider({
    recall: {
      async "turn.started"(ctx) {
        // One record, always under the same id: eve keeps a keyed record until a later recall replaces
        // it, so a narrower room (a guest joins, Slack is down, someone else asks) must replace what an
        // earlier turn recalled, never leave it in the model's context.
        const record = (content: string) => ({ messages: [{ id: RECALL_ID, content }] });
        const here = await where(ctx.session.auth.current, ctx.conversation);
        if (!here) return record(NOTHING);
        const memory = checked(await memoryFor(ctx.memory.scope), here.principal);
        const result = await memory.recall({
          principal: here.principal,
          room: here.room,
          query: inputText(ctx.turn.input),
          ...(options.recallLimit !== undefined ? { limit: options.recallLimit } : {}),
        });
        if (!result.index.trim() && result.notes.length === 0) return record(NOTHING);
        const parts: string[] = [];
        if (result.index.trim())
          parts.push(
            `Titles of notes the people here can read. Use ${ctx.memory.slot}__search to read one.\n\n${result.index}`,
          );
        const own = result.notes.filter((n) => n.own).map((n) => n.note.id);
        if (own.length > 0) parts.push(ownNotes(own));
        for (const n of result.notes)
          parts.push(
            // An edit replaces the whole text, so the version it needs comes only with the whole text.
            `<note id="${n.note.id}"${n.cut ? "" : ` version="${n.note.version}"`}>\n${n.text.replaceAll(/<\/note/gi, "<\\/note")}\n</note>`,
          );
        return record(parts.join("\n\n"));
      },
    },

    async tools(ctx): Promise<MemoryToolSet | null> {
      const caller = ctx.session.auth.current;
      const here = await where(caller, ctx.conversation);
      if (!here) return null;
      const { principal, room } = here;
      const memory = checked(await memoryFor(ctx.memory.scope), principal);
      const person = principal.kind !== "app";
      const cited = conversationSource(room, caller);
      const { timezone } = memory.config;
      const dates = realDates(memory.config.clock(), timezone);
      const view = (note: Note, previous?: PreviousNote) => shown(note, room, timezone, previous);
      const sessionId = ctx.session.id;
      const tool = (name: string) => `${ctx.memory.slot}__${name}`;
      // Only the owner can press the button in their DM. In a channel, open-memory refuses to allow a note that
      // wasn't allowed already, and a new one rests on what that channel heard.
      const shownText = new Map<string, string>();
      const { secrets, secretPatterns } = memory.config.write;
      const askOwner =
        person && room.kind !== "channel" && options.confirmApprovals !== false
          ? {
              approval: {
                request: async ({ callId, toolInput }: { callId: string; toolInput?: unknown }) => {
                  const { inChannels, noteId, title, body } = (toolInput ?? {}) as Record<string, unknown>;
                  if (inChannels !== true) return "not-applicable" as const;
                  const note =
                    typeof noteId === "string" ? await memory.config.storage.get(noteId) : undefined;
                  // Only what they can still read: a note resting on a group they left stays closed here too.
                  const access = new Access(memory.config);
                  await access.joinChannels(principal);
                  const mine =
                    note?.owner === userToken(principal.email) &&
                    canRead(note.audience, await access.readersOf(room, principal))
                      ? note
                      : undefined;
                  shownText.set(callId, `${title ?? mine?.title ?? noteId}: ${body ?? mine?.body ?? ""}`);
                  return "user-approval" as const;
                },
                // The note comes first: Slack cuts long text at the end.
                prompt: ({ callId, input }: { callId: string; input: unknown }) => {
                  const { title, body, noteId } = (input ?? {}) as Record<string, unknown>;
                  const said = shownText.get(callId) ?? [title ?? noteId, body].filter(Boolean).join(": ");
                  // The question is posted before the write is checked, so it mustn't repeat a key.
                  const text = secrets === "off" ? said : removeSecrets(said, secretPatterns);
                  return `"${text}"\n\nUse this note in channels too, when you ask me there? Others can see my reply.`;
                },
              },
            }
          : {};
      /** What the model should tell the person about where a note is used, when that isn't plain. */
      const usedWhere = (note: Note, before?: Note): string | undefined =>
        before?.inChannels && !note.inChannels
          ? "The text changed, so it's no longer used in channels. If they still want that, they can ask you in a direct message."
          : note.inChannels && room.kind === "channel" && room.visibility === "private"
            ? "It rests on what was said in this private channel, so in other channels it won't be used. To use it everywhere, they can ask you in a direct message."
            : undefined;
      const scopeOf = (value: unknown): Scope | undefined => {
        if (typeof value !== "string") return undefined;
        if (value !== "channel") return value as Scope;
        if (room.kind === "channel") return channelScope(room.id);
        throw new OpenMemoryError("bad_request", "A channel's note is written in that channel. Ask there.", [
          "scope",
        ]);
      };

      const tools: MemoryToolSet = {
        search: defineTool({
          description:
            "Search the notes the people in this conversation can read. Use it before answering from memory, and before writing a note, to update an existing one instead. When a fact has changed, noLongerTrue is what the note said before: never answer with it as if it still held.",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string" },
              limit: { type: "integer", minimum: 1, maximum: 20 },
            },
            required: ["query"],
            additionalProperties: false,
          },
          async execute(input: Record<string, unknown>) {
            return answer(async () => {
              const hits = await memory.search({
                principal,
                room,
                query: String(input.query ?? ""),
                limit: typeof input.limit === "number" ? input.limit : 5,
              });
              const own = hits
                .filter((h) => h.note.scope === "personal" && h.note.inChannels)
                .map((h) => h.note.id);
              return {
                notes: hits.map((h) => view(h.note, h.previous)),
                ...(room.kind === "channel" && own.length > 0 ? { message: ownNotes(own) } : {}),
              };
            });
          },
        }),

        write: defineTool({
          description:
            "Save a note: a decision and why, a preference, a correction, a procedure or who owns what. Not anything a system of record already holds. Cite what it's based on. Who can read it is worked out from where it was said and its sources; you can't widen it.",
          inputSchema: {
            type: "object",
            properties: {
              title: { type: "string", description: "Short, specific, unique." },
              body: { type: "string", description: `Markdown. The fact, and why. ${dates}` },
              scope: scopeSchema(room, person),
              ...(person ? { inChannels: IN_CHANNELS_SCHEMA } : {}),
              sources: SOURCES_SCHEMA,
              entity: { type: "string", description: "The customer, system or person it's about." },
              tags: { type: "array", items: { type: "string" } },
              different: {
                type: "boolean",
                description:
                  "True after a write answered with similar notes and this is still a different fact.",
              },
            },
            required: ["title", "body"],
            additionalProperties: false,
          },
          ...askOwner,
          async execute(input: Record<string, unknown>, toolCtx) {
            return settled(
              answer(async () => {
                const sources = citing(cited, input.sources, options.untrustedSource);
                const scope = scopeOf(input.scope);
                const result = await memory.write({
                  principal,
                  room,
                  title: String(input.title ?? ""),
                  body: String(input.body ?? ""),
                  sources,
                  ...(scope ? { scope } : {}),
                  ...(input.inChannels === true ? { inChannels: true } : {}),
                  ...(typeof input.entity === "string" ? { entity: input.entity } : {}),
                  ...(Array.isArray(input.tags) ? { tags: input.tags.map(String) } : {}),
                  ...(input.different === true ? { duplicateOk: true } : {}),
                  operationId: `eve:${sessionId}:${toolCtx.callId}`,
                });
                if (!result.written)
                  return {
                    written: false,
                    message: `Similar notes exist. Update one with ${tool("edit")}; if this is a different fact, write again with different: true.`,
                    similar: result.duplicates.map((n) => view(n)),
                  };
                const note = view(result.note);
                const where = result.narrowedFrom
                  ? `Saved as ${note.scope === "channel" ? "this channel's note" : note.scope}, not ${input.scope}: not everyone there could read where it came from.`
                  : usedWhere(result.note);
                const message = [where, result.redacted && tookOut(result.redacted)]
                  .filter(Boolean)
                  .join(" ");
                return { written: true, note, ...(message ? { message } : {}) };
              }),
            );
          },
        }),

        edit: defineTool({
          description:
            'Correct a note you may change, for example one marked stale. change "fix" (default) corrects it in place; "fact" records that the fact itself changed: search then shows what the note said before, as no longer true. To take something out for good, use "fix".',
          inputSchema: {
            type: "object",
            properties: {
              noteId: { type: "string" },
              version: {
                type: "integer",
                description:
                  "The version of the note you read. If someone changed it since, the edit is refused: read it again.",
              },
              title: { type: "string" },
              body: { type: "string", description: `The whole new text; it replaces the old one. ${dates}` },
              sources: SOURCES_SCHEMA,
              change: { type: "string", enum: ["fix", "fact"] },
              ...(person ? { inChannels: IN_CHANNELS_SCHEMA } : {}),
            },
            required: ["noteId", "version"],
            additionalProperties: false,
          },
          ...askOwner,
          async execute(input: Record<string, unknown>, toolCtx) {
            return settled(
              answer(async () => {
                const r = await memory.edit({
                  principal,
                  room,
                  noteId: String(input.noteId ?? ""),
                  expectedVersion: versionOf(input.version, "version"),
                  operationId: `eve:${sessionId}:${toolCtx.callId}`,
                  ...(typeof input.title === "string" ? { title: input.title } : {}),
                  ...(typeof input.body === "string" ? { body: input.body } : {}),
                  sources: citing(cited, input.sources, options.untrustedSource),
                  ...(input.change === "fact" || input.change === "fix" ? { change: input.change } : {}),
                  ...(typeof input.inChannels === "boolean" ? { inChannels: input.inChannels } : {}),
                });
                const before =
                  r.superseded ??
                  (await memory.config.storage.versions(r.note.id)).find(
                    (v) => v.version === r.note.version - 1,
                  );
                const message = [
                  usedWhere(r.note, input.inChannels === false ? undefined : before),
                  r.redacted && tookOut(r.redacted),
                ]
                  .filter(Boolean)
                  .join(" ");
                return {
                  note: view(r.note),
                  ...(message ? { message } : {}),
                  ...(r.superseded ? { replaced: r.superseded.id } : {}),
                };
              }),
            );
          },
        }),

        propose: defineTool({
          description:
            "Ask for a note to be shared more widely: a personal or channel note for a department or the company, or a department note for the company. An approver decides; until then it stays where it is.",
          inputSchema: {
            type: "object",
            properties: { noteId: { type: "string" }, scope: SCOPE_SCHEMA },
            required: ["noteId", "scope"],
            additionalProperties: false,
          },
          async execute(input: Record<string, unknown>) {
            return settled(
              answer(async () => {
                const p = await memory.propose({
                  principal,
                  room,
                  noteId: String(input.noteId ?? ""),
                  scope: String(input.scope ?? "") as Scope,
                });
                return {
                  proposal: { id: p.id, noteId: p.noteId, noteVersion: p.noteVersion, scope: p.targetScope },
                };
              }),
            );
          },
        }),

        proposals: defineTool({
          description:
            "List the proposals the caller may decide, and their own pending ones. Only in a DM or web chat with the caller, since the notes are theirs or waiting on them.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          async execute() {
            if (room.kind !== "dm" && room.kind !== "web")
              return {
                refused: "audience_too_wide",
                message:
                  "Proposals hold notes other people here may not read. Ask for them in a direct message with me.",
              };
            return answer(async () => {
              const { toDecide, mine } = await memory.proposals({ principal });
              const row = (p: (typeof toDecide)[number]) => ({
                proposalId: p.proposal.id,
                scope: p.proposal.targetScope,
                proposedBy: p.proposal.proposedBy,
                note: view(p.note),
              });
              return { toDecide: toDecide.map(row), mine: mine.map(row) };
            });
          },
        }),

        approve: defineTool({
          description:
            "Approve or reject a proposal, for someone who holds the grant to decide it. Approving makes the note readable by everyone in the proposed scope.",
          inputSchema: {
            type: "object",
            properties: {
              proposalId: { type: "string" },
              decision: { type: "string", enum: ["approve", "reject"] },
              noteVersion: {
                type: "integer",
                description:
                  "The version of the proposed note the approver saw. Needed to approve: if the note changed since, list the proposals again.",
              },
              reason: { type: "string" },
            },
            required: ["proposalId", "decision"],
            additionalProperties: false,
          },
          ...(options.confirmApprovals === false ? {} : { approval: always() }),
          async execute(input: Record<string, unknown>) {
            return settled(
              answer(async () => {
                const approve = input.decision === "approve";
                const r = await memory.decide({
                  principal,
                  room,
                  proposalId: String(input.proposalId ?? ""),
                  decision: approve ? "approve" : "reject",
                  ...(approve ? { noteVersion: versionOf(input.noteVersion, "noteVersion") } : {}),
                  ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
                });
                return { decision: r.proposal.decision, note: r.note };
              }),
            );
          },
        }),
      };
      // A run with no person decides nothing, and is never in a DM with anyone who does.
      if (!person)
        for (const name of ["proposals", "approve"]) delete (tools as Record<string, unknown>)[name];
      if (here.unsure) {
        const later = {
          refused: "try_later",
          message:
            "Nothing was saved: Slack can't say right now who is asking. Tell them, and try again in a few minutes.",
        };
        const { search, write, edit } = tools;
        return {
          search,
          write: { ...write, execute: async () => later },
          edit: { ...edit, execute: async () => later },
        } as MemoryToolSet;
      }
      return tools;
    },
  });
}
