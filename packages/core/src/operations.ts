import { createHash, randomBytes } from "node:crypto";
import { Access, actorOf, atomsOf, canRead, holds, roomKey, simplify, userToken } from "./access.js";
import { fromRoom } from "./audience.js";
import { OpenMemoryError, Refusal } from "./errors.js";
import type {
  AudienceAnswer,
  LogEntry,
  Operation,
  PreviousNote,
  Proposal,
  RankCandidate,
  SearchHit,
} from "./interfaces.js";
import { type LintInput, type LintResult, runFeed, runLint } from "./lint.js";
import { channelScope, departmentOf, isChannelScope, isIsoDate, isScope } from "./note.js";
import { DEFAULTS, LINT_CHECKS, type ResolvedOptions } from "./options.js";
import { defaultFormat, weightedRanker } from "./rank.js";
import { keywordSearch, terms } from "./search.js";
import { findSecrets, removeSecrets } from "./secrets.js";
import type { AudienceToken, Note, Principal, Room, Scope, SourceInput, SourceRef } from "./types.js";

export interface WriteInput {
  principal: Principal;
  room: Room;
  title: string;
  body: string;
  /** What the note is based on. What was said in `room` always counts too. */
  sources?: SourceInput[];
  /** The scope asked for. Default personal. The audience is worked out, never taken from here. */
  scope?: Scope;
  entity?: string;
  tags?: string[];
  pinned?: boolean;
  /**
   * The owner lets the agent use this personal note in channels, when they are the one asking. Ask them first:
   * what it says can then show in any channel of company members they talk to the agent in.
   */
  inChannels?: boolean;
  /** An idempotency key, such as eve's `operationId`. A repeat returns the first result. */
  operationId?: string;
  /** Write even when a note with the same entity or title exists. */
  duplicateOk?: boolean;
}

export type WriteResult =
  | {
      written: true;
      note: Note;
      narrowedFrom?: Scope;
      /** The kinds of secret taken out before it was saved (`write.secrets: "redact"`). */
      redacted?: string[];
      replayed?: boolean;
    }
  /** Similar notes the writer can read: update one with `edit` instead, or write again with `duplicateOk`. */
  | { written: false; duplicates: Note[] };

export interface EditInput {
  principal: Principal;
  room: Room;
  noteId: string;
  title?: string;
  body?: string;
  /** New evidence. What was said in `room` always counts too. */
  sources?: SourceInput[];
  entity?: string;
  tags?: string[];
  pinned?: boolean;
  /** Turns the owner's permission to use a personal note in channels on or off; see `WriteInput.inChannels`. */
  inChannels?: boolean;
  /**
   * `"fix"` (default) corrects the note in place as a new version. `"fact"` records that the fact changed:
   * a new note replaces it, and the old one keeps `invalid_at` and `superseded_by`.
   */
  change?: "fix" | "fact";
  /** Refuse with `stale_version` if the note has moved on since this version. */
  expectedVersion?: number;
  operationId?: string;
}

export interface EditResult {
  note: Note;
  /** For a `"fact"` change, the note it replaced. */
  superseded?: Note;
  narrowedFrom?: Scope;
  /** The kinds of secret taken out before it was saved (`write.secrets: "redact"`). */
  redacted?: string[];
  replayed?: boolean;
}

export interface ProposeInput {
  principal: Principal;
  /** Where the proposal is made. Default: a DM with the principal. */
  room?: Room;
  noteId: string;
  /** A department or `company`: where the note should be read. */
  scope: Scope;
}

export interface DecideInput {
  principal: Principal;
  /** Where the decision is made. Default: a DM with the principal. */
  room?: Room;
  proposalId: string;
  decision: "approve" | "reject";
  reason?: string;
  /**
   * The note version the decider was shown. An approval is refused with `stale_version` when the note is at
   * another version, so a card or screen showing older text can't approve newer text.
   */
  noteVersion?: number;
}

export interface DecideResult {
  proposal: Proposal;
  /** The note's id, scope and version after the decision. The body isn't returned. */
  note: Pick<Note, "id" | "scope" | "version">;
}

export interface PendingProposal {
  proposal: Proposal;
  note: Note;
}

export interface RecallInput {
  principal: Principal;
  room: Room;
  query?: string;
  limit?: number;
}

export interface RecalledNote {
  note: Note;
  /** The note as the model reads it (`recall.format`). */
  text: string;
  stale: boolean;
  untrusted: boolean;
  /** The asker's own personal note, used here because they allowed it in channels. Nobody else here may read it. */
  own?: true;
  /** What the note said before the fact changed, when `text` shows it (`recall.previous: "always"`). */
  previous?: PreviousNote;
  /** Set when `text` holds only the start of the note, which was too long for `recall.budget`. */
  cut?: true;
}

export interface RecallResult {
  /** Pinned notes first, then the most relevant, within `recall.budget`. */
  notes: RecalledNote[];
  /** The always-loaded layer: titles of notes the room may read, within `recall.alwaysLoaded`. */
  index: string;
  /** Notes that matched but didn't fit the budget. */
  omitted: number;
  /** Set when the channel's members couldn't be listed: only the channel's own notes were recalled. */
  reason?: "members_unknown";
}

export interface SearchInput {
  principal: Principal;
  room: Room;
  query: string;
  limit?: number;
}

export interface SearchResult {
  note: Note;
  score: number;
  /** What the note said before the fact changed, if everyone here could read that too (`recall.previous`). */
  previous?: PreviousNote;
}

export interface IndexEntry {
  id: string;
  title: string;
  entity?: string;
  tags: string[];
  pinned: boolean;
  stale: boolean;
}

export interface IndexResult {
  scopes: Array<{ scope: Scope; entries: IndexEntry[] }>;
  text: string;
}

type Emit = (
  event: "write" | "change" | "recall" | "refusal" | "lint",
  payload: Record<string, unknown>,
) => void;

const SCOPE_RANK = (s: Scope) => (s === "personal" ? 0 : isChannelScope(s) ? 1 : s === "company" ? 3 : 2);

/** The parts of a call that end up stored as text. */
interface Texts {
  title: string | undefined;
  body: string | undefined;
  entity: string | undefined;
  tags: string[] | undefined;
  sources: SourceInput[];
  reason: string | undefined;
}

const NO_PERSONAL_NOTES =
  "This run has no person behind it, so it can't keep a personal note. Write it for the company, a department or the channel it posts in.";

export class Operations {
  constructor(
    private readonly config: ResolvedOptions,
    private readonly emit: Emit,
  ) {}

  private now(): string {
    return this.config.clock().toISOString();
  }

  private async log(entry: Omit<LogEntry, "at">): Promise<void> {
    await this.config.storage.appendLog({ at: this.now(), ...entry });
  }

  /** Runs an operation in a span, and logs and reports any refusal. */
  private async run<T>(op: string, principal: Principal, fn: () => Promise<T>): Promise<T> {
    const span = this.config.tracer?.startSpan(`open_memory.${op}`, { attributes: { "open_memory.op": op } });
    try {
      return await fn();
    } catch (error) {
      if (error instanceof Refusal) {
        await this.log({
          principal: actorOf(principal),
          action: "refusal",
          detail: { ...error.detail, op, code: error.code },
        });
        this.emit("refusal", { op, code: error.code, principal: actorOf(principal) });
      }
      if (error instanceof Error) span?.recordException(error);
      throw error;
    } finally {
      span?.end();
    }
  }

  private async holds(principal: Principal, access: Access, capability: string): Promise<boolean> {
    const app = this.config.appOf(principal);
    if (app) return app.can.includes(capability);
    const allowed = this.config.grants[capability];
    if (!allowed || allowed.length === 0) return false;
    const groups = await access.groupsOf(principal);
    return allowed.some((g) => groups.includes(g));
  }

  /** Whether the principal holds a grant to write notes in a scope. */
  private async holdsWriteGrant(principal: Principal, access: Access, scope: Scope): Promise<boolean> {
    const dept = departmentOf(scope);
    const capabilities =
      dept !== undefined
        ? [`notes.approve:dept:${dept}`, `notes.edit:dept:${dept}`]
        : scope === "company"
          ? ["notes.edit:company", "notes.write:company"]
          : isChannelScope(scope)
            ? ["notes.write:channel"]
            : ["notes.write:personal"];
    for (const c of capabilities) if (await this.holds(principal, access, c)) return true;
    return false;
  }

  /** Whether the principal may write straight into a scope: company and department must be in `write.directScopes` too. */
  private async mayWriteDirect(principal: Principal, access: Access, scope: Scope): Promise<boolean> {
    const kind = scope === "company" ? "company" : "department";
    if (scope !== "personal" && !isChannelScope(scope) && !this.config.write.directScopes.includes(kind))
      return false;
    return this.holdsWriteGrant(principal, access, scope);
  }

  private async requireGrant(principal: Principal, access: Access, scope: Scope): Promise<void> {
    if (!(await this.mayWriteDirect(principal, access, scope)))
      throw new Refusal(
        "not_granted",
        scope === "personal" || isChannelScope(scope)
          ? `You don't have a grant to write notes here (notes.write:${scope === "personal" ? scope : "channel"}).`
          : `You can't write ${scope} notes directly. Write it as a personal note and propose it for ${scope}, or ask someone with the grant.`,
      );
  }

  /** Whether the principal may edit, archive or forget an existing note. */
  private async mayChange(principal: Principal, access: Access, note: Note): Promise<boolean> {
    if (note.scope === "personal") return note.owner === userToken(principal.email);
    if (note.scope === "company") return this.holds(principal, access, "notes.edit:company");
    if (isChannelScope(note.scope)) return this.holds(principal, access, "notes.edit:channel");
    const dept = departmentOf(note.scope) as string;
    return (
      (await this.holds(principal, access, `notes.edit:dept:${dept}`)) ||
      this.holds(principal, access, `notes.approve:dept:${dept}`)
    );
  }

  private checkText(title: string | undefined, body: string | undefined): void {
    const bad: string[] = [];
    if (title !== undefined && (typeof title !== "string" || title.trim().length === 0)) bad.push("title");
    if (body !== undefined && typeof body !== "string") bad.push("body");
    if (bad.length > 0)
      throw new OpenMemoryError("bad_request", `A note needs a non-empty title and a text body.`, bad);
    if ([title, body].some((t) => typeof t === "string" && t.includes("\u0000")))
      throw new OpenMemoryError("bad_request", "Text can't contain the NUL character.", ["body"]);
    if (body !== undefined && body.length > this.config.write.maxNoteChars)
      throw new OpenMemoryError(
        "bad_request",
        `This note is ${body.length} characters; the limit is ${this.config.write.maxNoteChars}. Split it into notes by topic.`,
        ["body"],
      );
  }

  private checkSources(sources: SourceInput[] | undefined): SourceInput[] {
    if (sources === undefined) return [];
    if (!Array.isArray(sources) || sources.some((s) => typeof s?.uri !== "string" || s.uri.length === 0))
      throw new OpenMemoryError("bad_request", "Each source needs a uri.", ["sources"]);
    if (
      sources.some(
        (s) => s.uri.includes("\u0000") || (typeof s.excerpt === "string" && s.excerpt.includes("\u0000")),
      )
    )
      throw new OpenMemoryError("bad_request", "Text can't contain the NUL character.", ["sources"]);
    if (sources.some((s) => s.citedAt !== undefined && !isIsoDate(s.citedAt)))
      throw new OpenMemoryError("bad_request", "A source's citedAt must be an ISO date.", ["sources"]);
    return sources;
  }

  /** Refuses a call whose principal or room isn't well formed, before anything reads them. */
  private checkCall(principal: unknown, room?: unknown): void {
    const p = principal as Principal | undefined;
    if (
      !p ||
      typeof p !== "object" ||
      typeof p.email !== "string" ||
      p.email.length === 0 ||
      typeof p.id !== "string" ||
      !["user", "agent", "app"].includes(p.kind)
    )
      throw new OpenMemoryError("bad_request", "principal needs an id, an email and a kind.", ["principal"]);
    if (room !== undefined && !validRoom(room))
      throw new OpenMemoryError("bad_request", "room isn't a dm, web, channel or scheduled room.", ["room"]);
  }

  private checkTags(tags: unknown): void {
    if (
      tags !== undefined &&
      (!Array.isArray(tags) || tags.some((t) => typeof t !== "string" || t.includes("\u0000")))
    )
      throw new OpenMemoryError("bad_request", "tags must be a list of strings.", ["tags"]);
  }

  /**
   * What a caller or a hook gave, checked for secrets (`write.secrets`): refused, or each one taken out and its
   * kind added to `found`. Never says what the secret was.
   */
  private screened<T extends Partial<Texts>>(given: T, found: Set<string>): T {
    const { secrets, secretPatterns: patterns } = this.config.write;
    if (secrets === "off") return given;
    const clean = <V>(field: string, text: V): V => {
      if (typeof text !== "string") return text;
      const kinds = findSecrets(text, patterns);
      if (kinds.length === 0) return text;
      if (secrets === "refuse")
        throw new Refusal(
          "holds_secret",
          `The ${field} holds what looks like a secret (${kinds.join(", ")}), so nothing was saved. Notes are read again and shared. Save where the secret is kept instead, and leave the secret itself out.`,
          { secret: kinds.join(", "), field },
        );
      for (const k of kinds) found.add(k);
      return removeSecrets(text, patterns) as V;
    };
    const out: Partial<Texts> = { ...given };
    for (const field of ["title", "entity", "reason"] as const)
      if (given[field] !== undefined) out[field] = clean(field, given[field]);
    if (given.body !== undefined) {
      // A title such as "Stripe API token" says what the body is.
      const lead = out.title === undefined ? "" : `${out.title}: `;
      const whole = clean("body", `${lead}${given.body}`);
      out.body = whole.startsWith(lead) ? whole.slice(lead.length) : clean("body", given.body);
    }
    // A kind's name is longer than some secrets.
    if (found.size > 0) this.checkText(out.title, out.body);
    if (given.tags) out.tags = given.tags.map((t) => clean("tags", t));
    if (given.sources)
      out.sources = given.sources.map((s) => ({
        ...s,
        uri: clean("source uri", s.uri),
        ...(s.excerpt !== undefined ? { excerpt: clean("source excerpt", s.excerpt) } : {}),
        ...(s.version !== undefined ? { version: clean("source version", s.version) } : {}),
      }));
    return out as T;
  }

  /** Whether a saved note holds a secret, which may be why it was replaced. */
  private heldSecret(note: Note): boolean {
    const { secrets, secretPatterns } = this.config.write;
    return secrets !== "off" && findSecrets(`${note.title}\n${note.body}`, secretPatterns).length > 0;
  }

  private requireSources(scope: Scope, sources: readonly unknown[]): void {
    const rule = this.config.write.requireSources;
    const needed = rule === true || (rule === "shared" && scope !== "personal");
    if (needed && sources.length === 0)
      throw new Refusal(
        "source_unknown",
        `A ${scope} note needs a source: cite the thread, document or issue it's based on.`,
      );
  }

  /** The resolver's answer for each source. A resolver that can't answer makes every source unknown, never wider. */
  private async answers(
    principal: Principal,
    room: Room,
    roomAudience: AudienceToken[] | "unknown",
    sources: SourceInput[],
  ): Promise<AudienceAnswer[]> {
    if (sources.length === 0) return [];
    const resolver = this.config.audience ?? fromRoom();
    // A source system knows people, not runs: it's asked as the person who answers for the run. Whether the run
    // itself may read what it cites is checked against its own tokens.
    const app = this.config.appOf(principal);
    const asker: Principal = app
      ? { id: this.config.personIdByEmail(app.owner) ?? app.owner, email: app.owner, kind: "agent" }
      : principal;
    try {
      const got = await resolver.audienceOf(sources, { principal: asker, room, roomAudience });
      return sources.map((_, i) => answerOf(got[i]));
    } catch (error) {
      this.config.logger.warn?.("audience resolver failed", { error: String(error) });
      return sources.map(() => ({ audience: "unknown" }));
    }
  }

  /**
   * Who may read a note built from these sources and what was said in the room.
   * Unknown anywhere means unknown: the caller then keeps the note personal.
   */
  private async sourceAudience(
    access: Access,
    principal: Principal,
    room: Room,
    sources: SourceInput[],
  ): Promise<{
    audience: AudienceToken[] | "unknown";
    /** Who may read everything whose readers are known (the room and known sources), if any is known. */
    known?: AudienceToken[];
    refs: SourceRef[];
    roomAudience: AudienceToken[] | "unknown";
  }> {
    const roomAudience = await access.roomAudience(room, principal);
    const each = await this.answers(principal, room, roomAudience, sources);
    const now = this.now();
    const refs: SourceRef[] = sources.map((s, i) => {
      const a = each[i]?.audience;
      const ref: SourceRef = { uri: s.uri, citedAt: s.citedAt ?? now };
      if (s.excerpt !== undefined) ref.excerpt = s.excerpt;
      if (s.untrusted !== undefined) ref.untrusted = s.untrusted;
      ref.audience = Array.isArray(a) && a.length > 0 ? [...a] : "unknown";
      // The version the note is based on: the caller's, else the one read as it was cited. The feed and lint
      // compare later versions against it, which a change's time can't do reliably.
      const seen = s.version ?? each[i]?.version;
      if (typeof seen === "string" && seen.length > 0 && !s.uri.startsWith("conversation:")) ref.seen = seen;
      return ref;
    });
    let known: AudienceToken[] | undefined = roomAudience === "unknown" ? undefined : roomAudience;
    let anyUnknown = roomAudience === "unknown";
    for (const r of refs) {
      const a = r.audience;
      if (a === "unknown" || a === undefined) anyUnknown = true;
      else known = known === undefined ? a : await access.meet(known, a);
    }
    const audience: AudienceToken[] | "unknown" = anyUnknown ? "unknown" : (known ?? []);
    return { audience, ...(known !== undefined ? { known } : {}), refs, roomAudience };
  }

  /**
   * The scope and audience a note gets: the requested scope if its sources allow all of it; otherwise the
   * channel it's written in, if everyone there could read them; otherwise personal, read by those of the scope's
   * readers who could read every source, and the writer.
   */
  private async place(
    access: Access,
    principal: Principal,
    room: Room,
    requested: Scope,
    sourceAudience: AudienceToken[] | "unknown",
    known?: AudienceToken[],
  ): Promise<{ scope: Scope; audience: AudienceToken[]; narrowedFrom?: Scope }> {
    const writer = userToken(principal.email);
    const app = this.config.appOf(principal) !== undefined;
    if (app && requested === "personal") throw new Refusal("not_granted", NO_PERSONAL_NOTES);
    const checked = sourceAudience === "unknown" ? known : sourceAudience;
    if (
      checked !== undefined &&
      !(app ? canRead(checked, [await access.tokensOf(principal)]) : await access.readsNow(checked, writer))
    )
      throw new Refusal(
        "audience_too_wide",
        "You cited a source you can't read yourself, so the note can't be written for you. Cite sources you can open.",
      );
    const narrowed = (scope: Scope, audience: AudienceToken[]) =>
      scope === requested ? { scope, audience } : { scope, audience, narrowedFrom: requested };
    if (sourceAudience !== "unknown") {
      if (requested !== "personal" && !isChannelScope(requested)) {
        const wanted = access.scopeAudience(requested, principal);
        let all = true;
        for (const t of wanted) if (!(await access.covers(sourceAudience, t))) all = false;
        if (all) return { scope: requested, audience: wanted };
      }
      if (requested !== "personal" && room.kind === "channel") {
        const scope = channelScope(room.id);
        // The channel's note is for the channel: a document only named people can open doesn't make one.
        const audience = (await access.meet(sourceAudience, [scope])).filter(
          (t) => !atomsOf(t).some((x) => x.startsWith("user:")),
        );
        if (
          (scope === requested || (await this.holds(principal, access, "notes.write:channel"))) &&
          canRead(audience, await access.readersOf(room, principal))
        )
          return narrowed(scope, audience);
      }
    }
    if (app)
      throw new Refusal(
        "audience_too_wide",
        `Not everyone in ${requested} could read what this note is based on, and a run with no person behind it has no personal notes to keep it in. Cite sources they can all open.`,
      );
    // An unknown source can't widen it: only the writer, and through the groups the known sources need.
    if (sourceAudience === "unknown")
      return narrowed("personal", await this.writerAudience(access, principal, known));
    if (requested === "personal" && (await access.covers(sourceAudience, writer)))
      return { scope: "personal", audience: [writer] };
    // The writer reads it too, but through the same groups as everyone else: leaving one takes it away.
    const audience = await access.meet(sourceAudience, [
      ...access.scopeAudience(requested, principal),
      writer,
    ]);
    // A public channel isn't a list of people who share a private document, so there it's the writer's alone.
    const mine =
      room.kind === "channel" && room.visibility === "public"
        ? audience.filter((t) => t.includes(writer) || !t.includes(channelScope(room.id)))
        : audience;
    return narrowed("personal", mine.length > 0 ? mine : [writer]);
  }

  /** The writer alone, held to whatever groups `known` needs (all of it when nothing is known: unknown). */
  private async writerAudience(
    access: Access,
    principal: Principal,
    known: AudienceToken[] | undefined,
  ): Promise<AudienceToken[]> {
    const writer = userToken(principal.email);
    if (known === undefined) return [writer];
    const audience = simplify(await access.meet(known, [writer]));
    if (audience.length === 0)
      throw new Refusal(
        "audience_too_wide",
        "You cited a source you can't read yourself, so the note can't be written for you. Cite sources you can open.",
      );
    return audience;
  }

  /**
   * The key a repeated operation is found by: who acts, for whom, which operation, and the caller's id.
   * An agent acting for two people never shares a key between them.
   */
  private operationKey(principal: Principal, op: string, operationId: string): string {
    return `${actorOf(principal)}|${userToken(principal.email)}|${op}|${operationId}`;
  }

  /**
   * The stored result of an earlier call with the same key, or undefined. A key reused with different input
   * is refused. The note it names must still exist and be readable in this room, or it's `not_found`.
   */
  private async replay(
    principal: Principal,
    room: Room,
    op: string,
    operationId: string | undefined,
    input: unknown,
  ): Promise<{ result: Record<string, unknown>; notes: Note[] } | undefined> {
    if (operationId === undefined) return undefined;
    if (typeof operationId !== "string" || operationId.length === 0)
      throw new OpenMemoryError("bad_request", "operationId must be a non-empty string.", ["operationId"]);
    const prior = await this.config.storage.getOperation(this.operationKey(principal, op, operationId));
    if (!prior) return undefined;
    const { fingerprint, result } = JSON.parse(prior) as {
      fingerprint: string;
      result: Record<string, unknown>;
    };
    if (fingerprint !== fingerprintOf(input))
      throw new OpenMemoryError(
        "bad_request",
        "This operationId was already used for a different request. Use a new one.",
        ["operationId"],
      );
    const access = new Access(this.config);
    const readers = await this.readers(access, principal, room);
    const notes: Note[] = [];
    for (const key of ["noteId", "supersededId"]) {
      const id = result[key];
      if (typeof id !== "string") continue;
      const note = await this.config.storage.get(id);
      if (!note || !(await this.shownHere(access, principal, room, note, readers)))
        throw new Refusal("not_found", "The note this request made is gone, or isn't readable here.");
      notes.push(note);
    }
    return { result, notes };
  }

  /** What to store for a caller's operation id, so `replay` can answer a repeat. */
  private operation(
    principal: Principal,
    op: string,
    operationId: string | undefined,
    input: unknown,
    result: Record<string, unknown>,
  ): Operation | undefined {
    if (operationId === undefined) return undefined;
    return {
      key: this.operationKey(principal, op, operationId),
      result: JSON.stringify({ fingerprint: fingerprintOf(input), result }),
    };
  }

  private async record(...args: Parameters<Operations["operation"]>): Promise<void> {
    const done = this.operation(...args);
    if (done) await this.config.storage.putOperation(done.key, done.result);
  }

  private async newId(title: string): Promise<string> {
    for (let i = 0; i < 5; i++) {
      const id = this.config.ids(title);
      if (!(await this.config.storage.get(id))) return id;
    }
    throw new OpenMemoryError("bad_request", "Couldn't find a free note id; check the ids option.", ["ids"]);
  }

  /** Runs `write.beforeWrite`. It may change the text and narrow the note, never widen it. */
  private async hook(
    note: Note,
    principal: Principal,
    room: Room,
    access: Access,
    found: Set<string>,
    kind: "write" | "edit" = "write",
    known?: AudienceToken[],
  ): Promise<Note> {
    const hook = this.config.write.beforeWrite;
    if (!hook) return note;
    const out = await hook(structuredClone(note), { principal, room });
    if (out instanceof Error) throw out;
    const result = structuredClone(note);
    if (typeof out?.title === "string" && out.title.trim()) result.title = oneLine(out.title);
    if (typeof out?.body === "string") result.body = out.body;
    if (Array.isArray(out?.tags)) result.tags = out.tags.filter((t) => typeof t === "string");
    if (typeof out?.entity === "string") result.entity = out.entity;
    // Only what the hook brought in: an edit of something else mustn't be refused over text already saved.
    const { secretPatterns } = this.config.write;
    const brought = (before: string, after: string) => {
      const had = findSecrets(before, secretPatterns);
      return findSecrets(after, secretPatterns).some((k) => !had.includes(k));
    };
    Object.assign(
      result,
      this.screened(
        {
          ...(brought(note.title, result.title) ? { title: result.title } : {}),
          ...(brought(note.body, result.body) ? { body: result.body } : {}),
          ...(brought(note.entity ?? "", result.entity ?? "") ? { entity: result.entity } : {}),
          ...(brought(note.tags.join("\n"), result.tags.join("\n")) ? { tags: result.tags } : {}),
        },
        found,
      ),
    );
    if (isScope(out?.scope) && out.scope !== note.scope) {
      // An edit keeps the note's scope and owner; moving it would strand it from its owner or readers.
      if (kind === "edit") await this.hookOverride(principal, note.id, "changed scope on an edit");
      else if (
        SCOPE_RANK(out.scope) < SCOPE_RANK(note.scope) &&
        !(isChannelScope(out.scope) && !(room.kind === "channel" && channelScope(room.id) === out.scope)) &&
        !(out.scope === "personal" && this.config.appOf(principal))
      ) {
        result.scope = out.scope;
        result.audience = await access.meet(result.audience, access.scopeAudience(out.scope, principal));
        if (result.audience.length === 0)
          result.audience = await this.writerAudience(access, principal, known);
      } else await this.hookOverride(principal, note.id, "widened scope");
    }
    if (out?.inChannels !== true) delete result.inChannels;
    if (Array.isArray(out?.audience) && kind === "edit") {
      const same =
        out.audience.length === note.audience.length && out.audience.every((t) => note.audience.includes(t));
      if (!same) await this.hookOverride(principal, note.id, "changed audience on an edit");
    } else if (Array.isArray(out?.audience)) {
      const kept: AudienceToken[] = [];
      for (const t of out.audience) if (await access.covers(result.audience, t)) kept.push(t);
      if (kept.length < out.audience.length) await this.hookOverride(principal, note.id, "widened audience");
      if (kept.length > 0) result.audience = [...new Set(kept)];
    }
    this.checkText(result.title, result.body);
    return result;
  }

  /** Logs a hook or plug-in that tried to widen something; the attempt itself was ignored. */
  private async hookOverride(
    principal: Principal,
    noteId: string | undefined,
    what: string,
    count?: number,
    hook: "beforeWrite" | "search" | "rank" = "beforeWrite",
  ): Promise<void> {
    this.config.logger.warn?.(`${hook} ${what}; ignored`, { noteId, count });
    await this.log({
      principal: actorOf(principal),
      action: "hook",
      ...(noteId ? { noteId } : {}),
      detail: { ignored: what, ...(count !== undefined ? { count } : {}) },
    });
  }

  /** Live notes like this one that everyone in the room may read. Unknown members: none are shown. */
  private async duplicates(
    access: Access,
    principal: Principal,
    room: Room,
    title: string,
    entity?: string,
  ): Promise<Note[]> {
    if (this.config.write.dedupe === "off") return [];
    const stored = await this.config.storage.list();
    const readers = await this.readers(access, principal, room, stored);
    const own = await this.ownHere(access, principal, room, stored, readers);
    const want = terms(title);
    const norm = want.join(" ");
    const threshold = this.config.write.dedupeThreshold;
    const filter = this.config.recall.filter;
    return stored.filter((n) => {
      if (!live(n, this.config.clock()) || !(own.has(n.id) || canRead(n.audience, readers))) return false;
      if (n.status !== "approved" && n.status !== "stale" && n.status !== "proposed") return false;
      if (filter && !safeFilter(filter, n, room)) return false;
      if (entity !== undefined && n.entity === entity) return true;
      const have = terms(n.title);
      if (have.join(" ") === norm) return true;
      if (threshold === undefined) return false;
      const overlap = want.filter((w) => have.includes(w)).length;
      const union = new Set([...want, ...have]).size;
      return union > 0 && overlap / union >= threshold;
    });
  }

  /**
   * The readers of a room, as `Access.readersOf`. Someone alone with the agent also holds the tokens of the
   * channels they're in now, looked up only when one of `notes` needs them (or when `notes` isn't given).
   */
  private async readers(
    access: Access,
    principal: Principal,
    room: Room,
    notes?: readonly Note[],
  ): Promise<Set<AudienceToken>[]> {
    let last: Room | undefined = room;
    const people = [principal];
    while (last?.kind === "scheduled") {
      people.push(last.owner);
      last = last.destination;
    }
    if (
      last?.kind !== "channel" &&
      (!notes || notes.some((n) => n.audience.some((t) => t.includes("channel:"))))
    ) {
      if (last) people.push(last.principal);
      for (const p of people) await access.joinChannels(p);
    }
    return access.readersOf(room, principal);
  }

  /**
   * The asker's own personal notes that may be used in this channel though nobody else here can read them. All of
   * these must hold: the owner allowed it (`inChannels`); the owner is the one asking; everyone here is a
   * company member; and everyone here could read what the note rests on, the owner's own words in their DM aside.
   */
  private async ownHere(
    access: Access,
    principal: Principal,
    room: Room,
    notes: readonly Note[],
    readers: readonly Set<AudienceToken>[],
  ): Promise<Set<string>> {
    const own = new Set<string>();
    if (room.kind !== "channel" || principal.kind === "app" || !canRead(["public"], readers)) return own;
    for (const n of notes) {
      if (!n.inChannels || n.scope !== "personal" || n.owner !== userToken(principal.email)) continue;
      if (!canRead(n.audience, [await access.tokensOf(principal)])) continue;
      // Whatever else its own readers must hold, such as a group, everyone here must hold too.
      const besidesOwner = n.audience.map((t) => atomsOf(t).filter((x) => x.toLowerCase() !== n.owner));
      if (!besidesOwner.some((need) => readers.every((r) => need.every((x) => holds(r, x))))) continue;
      const ceiling = await this.ceiling(access, principal, room, n);
      if (ceiling === null || (ceiling !== "unknown" && canRead(ceiling, readers))) own.add(n.id);
    }
    return own;
  }

  /** Whether a note may be shown in a room: everyone there may read it, or it's the asker's own (`ownHere`). */
  private async shownHere(
    access: Access,
    principal: Principal,
    room: Room,
    note: Note,
    readers: readonly Set<AudienceToken>[],
  ): Promise<boolean> {
    return (
      canRead(note.audience, readers) ||
      (await this.ownHere(access, principal, room, [note], readers)).has(note.id)
    );
  }

  private checkInChannels(value: unknown, scope: Scope): void {
    if (value !== undefined && typeof value !== "boolean")
      throw new OpenMemoryError("bad_request", "inChannels must be true or false.", ["inChannels"]);
    if (value === true && scope !== "personal")
      throw new OpenMemoryError(
        "bad_request",
        "inChannels is for personal notes; a shared note is already used wherever its readers are.",
        ["inChannels"],
      );
  }

  async write(input: WriteInput): Promise<WriteResult> {
    this.checkCall(input?.principal, input?.room);
    const { principal, room } = input;
    return this.run("write", principal, async () => {
      const replayInput = writeFingerprint(input);
      const replayed = async (): Promise<WriteResult | undefined> => {
        const prior = await this.replay(principal, room, "write", input.operationId, replayInput);
        if (!prior) return undefined;
        const narrowedFrom = prior.result.narrowedFrom as Scope | undefined;
        const redacted = prior.result.redacted as string[] | undefined;
        return {
          written: true,
          note: prior.notes[0] as Note,
          ...(narrowedFrom ? { narrowedFrom } : {}),
          ...(redacted ? { redacted } : {}),
          replayed: true,
        };
      };
      const prior = await replayed();
      if (prior) return prior;
      this.checkText(input.title, input.body);
      this.checkTags(input.tags);
      const requested = input.scope ?? "personal";
      if (!isScope(requested))
        throw new OpenMemoryError(
          "bad_request",
          "scope must be personal, company, department:<name> or channel:<id>.",
          ["scope"],
        );
      if (isChannelScope(requested) && !(room.kind === "channel" && channelScope(room.id) === requested))
        throw new OpenMemoryError("bad_request", "A channel's note is written in that channel.", ["scope"]);
      this.checkInChannels(input.inChannels, requested);
      const dept = departmentOf(requested);
      if (dept !== undefined && !this.config.departments.includes(dept))
        throw new OpenMemoryError("bad_request", `There's no department "${dept}".`, ["scope"]);
      const found = new Set<string>();
      const { title, body, entity, tags, sources } = this.screened(
        {
          title: oneLine(input.title),
          body: input.body,
          entity: input.entity,
          tags: input.tags ?? [],
          sources: this.checkSources(input.sources),
        },
        found,
      );
      this.requireSources(requested, sources);
      const access = new Access(this.config);

      if (!input.duplicateOk) {
        // Two notes with a secret for an entity aren't about the same thing.
        const about = entity === input.entity ? entity : undefined;
        const dupes = await this.duplicates(access, principal, room, title, about);
        // The similar note may be this very request's, written by an overlapping try since the check above.
        if (dupes.length > 0) return (await replayed()) ?? { written: false, duplicates: dupes };
      }

      const {
        audience: fromSources,
        known,
        refs,
        roomAudience,
      } = await this.sourceAudience(access, principal, room, sources);
      const placed = await this.place(access, principal, room, requested, fromSources, known);
      await this.requireGrant(principal, access, placed.scope);
      const now = this.now();
      let note: Note = {
        id: await this.newId(title),
        title,
        scope: placed.scope,
        audience: placed.audience,
        // Someone answers for every note, a run's too.
        owner: userToken(this.config.appOf(principal)?.owner ?? principal.email),
        sources: refs,
        tags: [...tags],
        validFrom: now,
        status: "approved",
        pinned: input.pinned === true,
        checkedAt: now,
        createdBy: actorOf(principal),
        version: 1,
        body,
        origin: roomAudience === "unknown" ? "unknown" : [...roomAudience],
      };
      if (entity !== undefined) note.entity = entity;
      if (input.inChannels) note.inChannels = true;
      note = await this.hook(note, principal, room, access, found, "write", known);
      if (note.scope !== placed.scope) await this.requireGrant(principal, access, note.scope);
      const narrowedFrom = placed.narrowedFrom;
      const redacted = found.size > 0 ? [...found] : undefined;
      const done = {
        noteId: note.id,
        ...(narrowedFrom ? { narrowedFrom } : {}),
        ...(redacted ? { redacted } : {}),
      };
      const operation = this.operation(principal, "write", input.operationId, replayInput, done);
      // An overlapping try of the same request got there first: answer with its note.
      if (!(await this.config.storage.create(note, operation))) return (await replayed()) as WriteResult;
      await this.log({
        principal: actorOf(principal),
        action: "write",
        noteId: note.id,
        detail: {
          scope: note.scope,
          room: roomKey(room),
          ...(narrowedFrom ? { narrowedFrom } : {}),
          ...(redacted ? { redacted: redacted.join(", ") } : {}),
        },
      });
      this.emit("write", { noteId: note.id, scope: note.scope, narrowedFrom, principal: actorOf(principal) });
      return {
        written: true,
        note,
        ...(narrowedFrom ? { narrowedFrom } : {}),
        ...(redacted ? { redacted } : {}),
      };
    });
  }

  /**
   * Loads a note the principal may read and change, or refuses. With a room, everyone in the room must be
   * able to read it too, because the result goes back into that conversation.
   */
  private async changeable(
    access: Access,
    principal: Principal,
    noteId: string,
    room?: Room,
    ownerWithoutReading = false,
  ): Promise<Note> {
    if (typeof noteId !== "string" || noteId.length === 0)
      throw new OpenMemoryError("bad_request", "noteId must be a note's id.", ["noteId"]);
    const note = await this.config.storage.get(noteId);
    const where: Room = room ?? { kind: "dm", principal };
    const readers = await this.readers(access, principal, where, note ? [note] : []);
    // Forgetting returns nothing, so the writer of a personal note may forget it even after leaving the
    // group it was read through.
    const ownNote =
      ownerWithoutReading && note?.scope === "personal" && note.owner === userToken(principal.email);
    if (!note || !(ownNote || (await this.shownHere(access, principal, where, note, readers))))
      throw new Refusal("not_found", `There's no note "${noteId}" you can read here.`);
    if (!(await this.mayChange(principal, access, note)))
      throw new Refusal(
        note.scope === "personal" ? "not_owner" : "not_granted",
        note.scope === "personal"
          ? "Only the person who wrote this personal note can change it."
          : `Changing ${note.scope} notes needs a grant (${note.scope === "company" ? "notes.edit:company" : isChannelScope(note.scope) ? "notes.edit:channel" : `notes.edit:dept:${departmentOf(note.scope)}`}).`,
      );
    return note;
  }

  async edit(input: EditInput): Promise<EditResult> {
    this.checkCall(input?.principal, input?.room);
    const { principal, room } = input;
    return this.run("edit", principal, async () => {
      const replayInput = editFingerprint(input);
      const prior = await this.replay(principal, room, "edit", input.operationId, replayInput);
      if (prior) {
        const [note, superseded] = prior.notes as [Note, Note | undefined];
        const redacted = prior.result.redacted as string[] | undefined;
        return {
          note,
          ...(superseded ? { superseded } : {}),
          ...(redacted ? { redacted } : {}),
          replayed: true,
        };
      }
      this.checkText(input.title, input.body);
      this.checkTags(input.tags);
      if (input.change !== undefined && input.change !== "fix" && input.change !== "fact")
        throw new OpenMemoryError("bad_request", 'change must be "fix" or "fact".', ["change"]);
      const found = new Set<string>();
      const given = this.screened(
        {
          title: input.title === undefined ? undefined : oneLine(input.title),
          body: input.body,
          entity: input.entity,
          tags: input.tags,
          sources: this.checkSources(input.sources),
        },
        found,
      );
      const { entity, tags, sources } = given;
      const access = new Access(this.config);
      const old = await this.changeable(access, principal, input.noteId, room);
      this.checkInChannels(input.inChannels, old.scope);
      const title = oneLine(given.title ?? old.title);
      const body = given.body ?? old.body;
      const sameText =
        title === old.title &&
        body === old.body &&
        (entity === undefined || entity === old.entity) &&
        (tags === undefined || tags.join("\n") === old.tags.join("\n"));
      if (input.inChannels === true && !(old.inChannels && sameText) && lastRoom(room).kind === "channel")
        throw new OpenMemoryError(
          "bad_request",
          "Only the note's owner, alone with the agent, can allow an existing note, or its new text, in channels. Ask them to do it in a direct message.",
          ["inChannels"],
        );
      // The permission was for the text its owner saw. New text needs it given again.
      const inChannels = input.inChannels ?? (old.inChannels === true && sameText);
      if (input.expectedVersion !== undefined && input.expectedVersion !== old.version)
        throw new Refusal(
          "stale_version",
          `The note is at version ${old.version}, not ${input.expectedVersion}. Read it again and redo the change.`,
        );
      if (old.status === "archived" || old.supersededBy)
        throw new Refusal(
          "not_found",
          `Note "${old.id}" is archived or replaced; edit the current note instead.`,
        );
      const {
        audience: fromSources,
        refs: cited,
        roomAudience,
      } = await this.sourceAudience(access, principal, room, sources);
      // A source once marked untrusted stays so, however it's cited again.
      const untrusted = new Set(old.sources.filter((s) => s.untrusted).map((s) => s.uri));
      const refs = cited.map((r) => (untrusted.has(r.uri) ? { ...r, untrusted: true } : r));
      const origin = await this.joinOrigin(access, principal, old, roomAudience);
      const now = this.now();
      if (input.change === "fact") this.requireSources(old.scope, sources);
      // An edit, a fix or a changed fact, keeps the note's readers, so its evidence (and the room it was
      // made in) must allow every one of them. Otherwise some readers would lose the fact or see a source
      // they couldn't.
      if (fromSources === "unknown")
        throw new Refusal(
          "audience_too_wide",
          "This edit cites something whose readers can't be worked out, so it can't go into a note others read. Record it as a new personal note instead.",
        );
      // What was said in a private channel was heard by the people in it now, so a note read by some of them by
      // name can still be corrected there.
      const heard =
        room.kind === "channel" && fromSources.includes(channelScope(room.id))
          ? [...fromSources, ...(await access.heardBy(room))]
          : fromSources;
      for (const t of old.audience)
        if (!(await access.covers(heard, t)))
          throw new Refusal(
            "audience_too_wide",
            `Not everyone who reads "${old.title}" could read where this edit came from. Make the edit somewhere they all can (a public channel for a company note), or write a personal note.`,
          );

      if (input.change === "fact") {
        const audience = [...old.audience];
        const scope = old.scope;
        let fresh: Note = {
          ...structuredClone(old),
          id: await this.newId(title),
          title,
          body,
          scope,
          audience,
          owner: scope === "personal" ? userToken(principal.email) : old.owner,
          // Text it keeps still rests on the old sources, from now on in the version they have now.
          sources:
            title === old.title || sameWords(body, old.body)
              ? [
                  ...refs,
                  ...old.sources
                    .filter((s) => !refs.some((r) => r.uri === s.uri))
                    .map(({ seen: _seen, ...s }) => ({ ...s, citedAt: now })),
                ]
              : refs,
          tags: tags ?? old.tags,
          pinned: input.pinned ?? old.pinned,
          validFrom: now,
          checkedAt: now,
          status: "approved",
          createdBy: actorOf(principal),
          version: 1,
        };
        if (origin === undefined) delete fresh.origin;
        else fresh.origin = origin;
        delete fresh.invalidAt;
        delete fresh.supersededBy;
        if (entity !== undefined) fresh.entity = entity;
        if (inChannels) fresh.inChannels = true;
        else delete fresh.inChannels;
        fresh = await this.hook(fresh, principal, room, access, found, "edit");
        const redacted = found.size > 0 ? [...found] : undefined;
        if (fresh.scope !== old.scope) await this.requireGrant(principal, access, fresh.scope);
        await this.config.storage.create(fresh);
        const retired: Note = { ...old, invalidAt: now, supersededBy: fresh.id, version: old.version + 1 };
        if (!(await this.config.storage.update(retired, old.version))) {
          await this.config.storage.delete(fresh.id);
          throw new Refusal(
            "stale_version",
            "The note changed while you were editing it. Read it again and redo the change.",
          );
        }
        await this.closeProposals(old.id, principal, "The note was replaced by a newer one.");
        await this.log({
          principal: actorOf(principal),
          action: "edit",
          noteId: old.id,
          detail: {
            change: "fact",
            supersededBy: fresh.id,
            ...(redacted ? { redacted: redacted.join(", ") } : {}),
          },
        });
        await this.record(principal, "edit", input.operationId, replayInput, {
          noteId: fresh.id,
          supersededId: old.id,
          ...(redacted ? { redacted } : {}),
        });
        this.emit("write", {
          noteId: fresh.id,
          supersedes: old.id,
          scope: fresh.scope,
          principal: actorOf(principal),
        });
        return { note: fresh, superseded: retired, ...(redacted ? { redacted } : {}) };
      }

      // A document cited again takes the new citation: its version, excerpt and time.
      const again = new Map(
        refs.filter((r) => !r.uri.startsWith("conversation:")).map((r) => [r.uri, r] as const),
      );
      let next: Note = {
        ...structuredClone(old),
        title,
        body,
        sources: [
          ...old.sources.map((s) => citedAgain(s, again.get(s.uri))),
          ...refs.filter((r) => !old.sources.some((s) => s.uri === r.uri)),
        ],
        tags: tags ?? old.tags,
        pinned: input.pinned ?? old.pinned,
        checkedAt: now,
        version: old.version + 1,
      };
      if (old.status === "stale") {
        // The owner checked the note against its sources: it's current again, and lint takes the sources'
        // present versions as the new baseline.
        next.status = "approved";
        const current = await this.answers(
          principal,
          room,
          roomAudience,
          next.sources.map((s) => ({ uri: s.uri, citedAt: s.citedAt })),
        );
        next.sources = next.sources.map((s, i) => {
          if (again.has(s.uri)) return s;
          const { seen: _seen, ...rest } = s;
          const v = current[i]?.version;
          return typeof v === "string" && v.length > 0 && !rest.uri.startsWith("conversation:")
            ? { ...rest, seen: v }
            : rest;
        });
      }
      if (origin === undefined) delete next.origin;
      else next.origin = origin;
      if (entity !== undefined) next.entity = entity;
      if (inChannels) next.inChannels = true;
      else delete next.inChannels;
      next = await this.hook(next, principal, room, access, found, "edit");
      const redacted = found.size > 0 ? [...found] : undefined;
      if (next.scope !== old.scope) await this.requireGrant(principal, access, next.scope);
      if (!(await this.config.storage.update(next, old.version)))
        throw new Refusal(
          "stale_version",
          "The note changed while you were editing it. Read it again and redo the change.",
        );
      await this.log({
        principal: actorOf(principal),
        action: "edit",
        noteId: next.id,
        detail: {
          change: "fix",
          version: next.version,
          ...(redacted ? { redacted: redacted.join(", ") } : {}),
        },
      });
      await this.record(principal, "edit", input.operationId, replayInput, {
        noteId: next.id,
        ...(redacted ? { redacted } : {}),
      });
      this.emit("write", { noteId: next.id, version: next.version, principal: actorOf(principal) });
      return { note: next, ...(redacted ? { redacted } : {}) };
    });
  }

  /**
   * The conversations a note has been worked on in: who could read all of them. An edit made where only the
   * editor reads (their own DM) adds no limit, because it's the editor's own words. Taking the meet there would
   * turn any note into one that looks written in its owner's DM, which the own-words rule would then share.
   * The other way round, an owner's own words edited in a channel now rest on that channel.
   */
  private async joinOrigin(
    access: Access,
    principal: Principal,
    note: Note,
    room: AudienceToken[] | "unknown",
  ): Promise<Note["origin"]> {
    const old = note.origin;
    if (old === undefined) return undefined;
    if (old === "unknown" || room === "unknown") return "unknown";
    if (room.length === 1 && room[0]?.toLowerCase() === userToken(principal.email)) return [...old];
    // What everyone heard doesn't limit the owner's own words either.
    if (ownWords(note)) return room.includes("public") ? [...old] : [...room];
    const met = await access.meet(old, room);
    // Down to the owner alone, it would pass for something they said in their own DM.
    return met.length === 1 && met[0]?.toLowerCase() === note.owner.toLowerCase() ? "unknown" : met;
  }

  /** Closes the pending proposals of a note that was replaced, archived or forgotten. */
  private async closeProposals(noteId: string, principal: Principal, reason: string): Promise<void> {
    for (const p of await this.config.storage.listProposals())
      if (p.noteId === noteId && p.decision === undefined) {
        await this.config.storage.updateProposal({
          ...p,
          decision: "reject",
          decidedBy: actorOf(principal),
          decidedAt: this.now(),
          reason,
        });
        this.emit("change", { noteId, action: "close", proposalId: p.id });
      }
  }

  /** Whether the principal may propose notes for a scope. */
  private async mayPropose(principal: Principal, access: Access, scope: Scope): Promise<boolean> {
    if (await this.holdsWriteGrant(principal, access, scope)) return true;
    if (scope === "company") return this.holds(principal, access, "notes.propose:company");
    const dept = departmentOf(scope) as string;
    if (await this.holds(principal, access, `notes.propose:dept:${dept}`)) return true;
    // notes.propose:dept: into your own departments only.
    return (
      (await this.holds(principal, access, "notes.propose:dept")) &&
      (await access.groupsOf(principal)).includes(`dept-${dept}`)
    );
  }

  /** Whether the principal may approve or reject proposals for a scope. */
  private async mayDecide(principal: Principal, access: Access, scope: Scope): Promise<boolean> {
    // Review means a person looked: a run with no person behind it never decides, whatever it may edit.
    if (this.config.appOf(principal)) return false;
    if (scope === "company") return this.holds(principal, access, "notes.edit:company");
    return this.holds(principal, access, `notes.approve:dept:${departmentOf(scope) as string}`);
  }

  /**
   * Who a note could be promoted to: everyone who could read every source it cites (looked up again now)
   * and the conversation it was written in. `null` means nothing limits it. A personal note written where
   * only its owner could read the conversation (their own DM) counts the conversation as the owner's own
   * words, which the owner may share by proposing.
   */
  private async ceiling(
    access: Access,
    principal: Principal,
    room: Room,
    note: Note,
  ): Promise<AudienceToken[] | "unknown" | null> {
    const origin = note.origin;
    if (origin === undefined || origin === "unknown") return "unknown";
    const own = ownWords(note);
    // Allowing a note in channels releases the owner's own words the same way, wherever it was edited since.
    const released = own || note.inChannels === true;
    let ceiling: AudienceToken[] | null = own ? null : [...origin];
    if (note.sources.length > 0) {
      const roomAudience = await access.roomAudience(room, principal);
      const each = await this.answers(
        principal,
        room,
        roomAudience,
        note.sources.map((s) => ({ uri: s.uri, citedAt: s.citedAt })),
      );
      for (const [i, ref] of note.sources.entries()) {
        let a: AudienceToken[] | "unknown" | undefined = each[i]?.audience;
        // A conversation elsewhere can't be looked up from here; who could read it then still holds.
        if ((!Array.isArray(a) || a.length === 0) && ref.uri.startsWith("conversation:")) a = ref.audience;
        if (!Array.isArray(a) || a.length === 0) return "unknown";
        // The owner's own DM: their own words again.
        if (
          released &&
          ref.uri.startsWith("conversation:") &&
          a.length === 1 &&
          a[0]?.toLowerCase() === note.owner.toLowerCase()
        )
          continue;
        ceiling = ceiling === null ? [...a] : await access.meet(ceiling, a);
      }
    }
    return ceiling;
  }

  /**
   * Whether everyone in `audience` could read up to `ceiling`, whatever groups they leave later. With
   * `now`, through the groups they're in today: for "can this person open the sources", not for sharing.
   */
  private async within(
    access: Access,
    ceiling: AudienceToken[] | null,
    audience: readonly AudienceToken[],
    now = false,
  ): Promise<boolean> {
    if (ceiling === null) return true;
    for (const t of audience)
      if (!(await (now ? access.readsNow(ceiling, t) : access.covers(ceiling, t)))) return false;
    return true;
  }

  /**
   * Asks for a note to be read more widely: a personal note in a department or the company, or a
   * department note in the company. Someone with the grant then approves or rejects it. Proposing again
   * for the same scope while one is pending returns that proposal.
   */
  async propose(input: ProposeInput): Promise<Proposal> {
    this.checkCall(input?.principal, input?.room);
    const { principal } = input;
    const room: Room = input.room ?? { kind: "dm", principal };
    return this.run("propose", principal, async () => {
      const target = input.scope;
      if (!isScope(target) || target === "personal" || isChannelScope(target))
        throw new OpenMemoryError("bad_request", "scope must be company or department:<name>.", ["scope"]);
      const dept = departmentOf(target);
      if (dept !== undefined && !this.config.departments.includes(dept))
        throw new OpenMemoryError("bad_request", `There's no department "${dept}".`, ["scope"]);
      const access = new Access(this.config);
      const note = await this.changeable(access, principal, input.noteId, room);
      if (note.status === "archived" || note.supersededBy)
        throw new Refusal(
          "not_found",
          `Note "${note.id}" is archived or replaced; propose the current note.`,
        );
      if (note.status === "stale")
        throw new OpenMemoryError(
          "bad_request",
          `"${note.title}" is marked stale because a source it cites changed. Check it and edit it first.`,
          ["noteId"],
        );
      if (note.scope === target)
        throw new OpenMemoryError("bad_request", `"${note.title}" is already a ${target} note.`, ["scope"]);
      if (note.scope === "company")
        throw new OpenMemoryError("bad_request", "A company note is already read by everyone.", ["scope"]);
      if (departmentOf(note.scope) !== undefined && target !== "company")
        throw new OpenMemoryError(
          "bad_request",
          "A department note can only be proposed for the company; to move it to another department, write a new note there.",
          ["scope"],
        );
      let pending = (await this.config.storage.listProposals()).filter(
        (p) => p.noteId === note.id && p.decision === undefined,
      );
      // A decision that was saved on the note but not on its proposal (a crash between the two) leaves a
      // proposal pending for a note that isn't proposed. Close it rather than let it block.
      if (note.status !== "proposed" && pending.length > 0) {
        await this.closeProposals(note.id, principal, "Left pending after the note was decided.");
        pending = [];
      }
      const same = pending.find((p) => p.targetScope === target && proposedBy(p, principal));
      if (same && same.noteVersion === note.version) return same;
      if (pending.length > 0 && !same)
        throw new OpenMemoryError(
          "bad_request",
          `"${note.title}" already has a proposal waiting for a decision.`,
          ["noteId"],
        );
      if (!(await this.mayPropose(principal, access, target)))
        throw new Refusal(
          "not_granted",
          dept !== undefined
            ? `You can propose notes only for your own departments (notes.propose:dept), and you're not in ${dept}.`
            : "You don't have a grant to propose company notes (notes.propose:company).",
        );
      this.requireSources(target, note.sources);
      const ceiling = await this.ceiling(access, principal, room, note);
      if (
        ceiling === "unknown" ||
        !(await this.within(access, ceiling, access.scopeAudience(target, principal)))
      )
        throw new Refusal(
          "audience_too_wide",
          ceiling === "unknown"
            ? note.origin === undefined
              ? `"${note.title}" was written before notes recorded where they came from, so it can't be shared more widely. Write it again as a new note.`
              : `Who can read the sources of "${note.title}", or the conversation it came from, can't be worked out, so it can't be shared more widely. Cite documents the ${target} readers can open.`
            : `Not everyone in ${target} can read what "${note.title}" is based on (its sources or the conversation it came from), so it can't be shared there.`,
        );
      const now = this.now();
      const proposal: Proposal = same
        ? { ...same, noteVersion: note.version + (note.status === "proposed" ? 0 : 1), proposedAt: now }
        : {
            id: `prop-${randomBytes(6).toString("hex")}`,
            noteId: note.id,
            targetScope: target,
            proposedBy: actorOf(principal),
            proposedFor: userToken(principal.email),
            proposedAt: now,
            noteVersion: note.version + (note.status === "proposed" ? 0 : 1),
          };
      if (note.status !== "proposed") {
        const marked: Note = { ...note, status: "proposed", version: note.version + 1 };
        if (!(await this.config.storage.update(marked, note.version)))
          throw new Refusal(
            "stale_version",
            "The note changed just now. Read it again and propose it again.",
          );
      }
      if (same) {
        const current = await this.config.storage.getProposal(same.id);
        if (current?.decision !== undefined)
          throw new Refusal("stale_version", "This proposal was decided just now. Read it again.");
        await this.config.storage.updateProposal(proposal);
      } else await this.config.storage.createProposal(proposal);
      await this.log({
        principal: actorOf(principal),
        action: "propose",
        noteId: note.id,
        detail: { proposal: proposal.id, scope: target },
      });
      this.emit("change", { noteId: note.id, action: "propose", proposalId: proposal.id });
      return proposal;
    });
  }

  /**
   * Approves or rejects a proposal. Approving needs `notes.approve:dept:<name>` (or `notes.edit:company`),
   * and is refused with `audience_too_wide` if the note's sources or conversation don't allow the scope,
   * checked again now. Rejecting keeps the note personal to its owner. The proposer may also reject (withdraw)
   * their own proposal. A repeat of the same decision by the same person returns it.
   */
  async decide(input: DecideInput): Promise<DecideResult> {
    this.checkCall(input?.principal, input?.room);
    const { principal } = input;
    const room: Room = input.room ?? { kind: "dm", principal };
    return this.run("decide", principal, async () => {
      if (input.decision !== "approve" && input.decision !== "reject")
        throw new OpenMemoryError("bad_request", 'decision must be "approve" or "reject".', ["decision"]);
      if (input.reason !== undefined && typeof input.reason !== "string")
        throw new OpenMemoryError("bad_request", "reason must be text.", ["reason"]);
      const { reason } = this.screened({ reason: input.reason }, new Set());
      const access = new Access(this.config);
      const proposal =
        typeof input.proposalId === "string"
          ? await this.config.storage.getProposal(input.proposalId)
          : undefined;
      const withdrawing =
        input.decision === "reject" && proposal !== undefined && proposedBy(proposal, principal);
      if (!proposal || !(withdrawing || (await this.mayDecide(principal, access, proposal.targetScope))))
        throw new Refusal(
          proposal ? "not_granted" : "not_found",
          proposal
            ? `Deciding ${proposal.targetScope} proposals needs a grant (${proposal.targetScope === "company" ? "notes.edit:company" : `notes.approve:dept:${departmentOf(proposal.targetScope)}`}).`
            : `There's no proposal "${input.proposalId}".`,
        );
      const note = await this.config.storage.get(proposal.noteId);
      if (proposal.decision !== undefined) {
        if (proposal.decision === input.decision && proposal.decidedBy === actorOf(principal) && note)
          return { proposal, note: { id: note.id, scope: note.scope, version: note.version } };
        throw new OpenMemoryError(
          "bad_request",
          `This proposal was already ${proposal.decision === "approve" ? "approved" : "rejected"}.`,
          ["proposalId"],
        );
      }
      if (!note || note.status === "archived" || note.supersededBy)
        throw new Refusal(
          "not_found",
          "The proposed note is gone or replaced; the proposal can't be decided.",
        );
      if (input.noteVersion !== undefined && !Number.isInteger(input.noteVersion))
        throw new OpenMemoryError("bad_request", "noteVersion must be a whole number.", ["noteVersion"]);
      // An approval that stopped after saving the note: it's shared, and only the record of it is missing.
      const shared =
        input.decision === "approve" && note.status !== "proposed" && note.scope === proposal.targetScope;
      if (
        !shared &&
        input.decision === "approve" &&
        input.noteVersion !== undefined &&
        note.version !== input.noteVersion
      )
        throw new Refusal(
          "stale_version",
          "The note changed since you saw it. Read the proposal again and decide again.",
        );
      if (
        !shared &&
        input.decision === "approve" &&
        proposal.noteVersion !== undefined &&
        note.version !== proposal.noteVersion
      )
        throw new Refusal(
          "stale_version",
          "The note changed after it was proposed. Ask its owner to propose it again so you decide on what's there now.",
        );
      const now = this.now();
      let next: Note;
      if (shared) next = note;
      else if (input.decision === "approve") {
        const ceiling = await this.ceiling(access, principal, room, note);
        if (
          ceiling === "unknown" ||
          !(await this.within(access, ceiling, [userToken(principal.email)], true))
        )
          throw new Refusal(
            "audience_too_wide",
            "You can't read everything this note is based on, so you can't approve sharing it. Ask someone who can.",
          );
        const audience = access.scopeAudience(proposal.targetScope, principal);
        if (!(await this.within(access, ceiling, audience)))
          throw new Refusal(
            "audience_too_wide",
            `Not everyone in ${proposal.targetScope} can read what this note is based on, so it can't be approved for them.`,
          );
        next = {
          ...note,
          scope: proposal.targetScope,
          audience,
          status: "approved",
          // What the note rests on allows these readers; a later promotion starts from there. Own words with
          // nothing else limiting them were shared with this audience only.
          origin: ceiling === null ? [...audience] : [...ceiling],
          version: note.version + 1,
        };
        delete next.inChannels;
      } else
        next = {
          ...note,
          status: note.status === "proposed" ? "approved" : note.status,
          version: note.version + 1,
        };
      if (!shared && !(await this.config.storage.update(next, note.version)))
        throw new Refusal(
          "stale_version",
          "The note changed just now. Read the proposal again and decide again.",
        );
      const decided: Proposal = {
        ...proposal,
        decision: input.decision,
        decidedBy: actorOf(principal),
        decidedAt: now,
        ...(reason !== undefined ? { reason } : {}),
      };
      await this.config.storage.updateProposal(decided);
      await this.log({
        principal: actorOf(principal),
        action: "decide",
        noteId: note.id,
        detail: { proposal: proposal.id, decision: input.decision, scope: next.scope },
      });
      this.emit("change", {
        noteId: next.id,
        action: "decide",
        proposalId: proposal.id,
        decision: input.decision,
      });
      return { proposal: decided, note: { id: next.id, scope: next.scope, version: next.version } };
    });
  }

  /**
   * Proposals waiting for a decision that the principal may decide and could read the sources of, each with
   * its note, plus the principal's own pending proposals. Proposing shows the note to the people who may
   * approve it, and to nobody else.
   */
  async proposals(input: { principal: Principal }): Promise<{
    toDecide: PendingProposal[];
    mine: PendingProposal[];
  }> {
    this.checkCall(input?.principal);
    const { principal } = input;
    return this.run("proposals", principal, async () => {
      const access = new Access(this.config);
      const room: Room = { kind: "dm", principal };
      const toDecide: PendingProposal[] = [];
      const mine: PendingProposal[] = [];
      for (const proposal of await this.config.storage.listProposals()) {
        if (proposal.decision !== undefined) continue;
        const note = await this.config.storage.get(proposal.noteId);
        if (note?.status !== "proposed" || note.supersededBy) continue;
        if (
          proposedBy(proposal, principal) &&
          canRead(note.audience, await this.readers(access, principal, room, [note]))
        )
          mine.push({ proposal, note });
        else if (await this.mayDecide(principal, access, proposal.targetScope)) {
          const ceiling = await this.ceiling(access, principal, room, note);
          if (
            ceiling !== "unknown" &&
            (await this.within(access, ceiling, [userToken(principal.email)], true))
          )
            toDecide.push({ proposal, note });
        }
      }
      return { toDecide, mine };
    });
  }

  /** Runs lint once; see `runLint`. Meant for a schedule, run by an app principal. */
  async lint(input: LintInput): Promise<LintResult> {
    this.checkCall(input?.principal);
    const { principal } = input;
    if (principal.kind !== "app")
      throw new Refusal(
        "not_granted",
        "Lint reads every note to check it, so only an app principal can run it (a schedule or the CLI).",
      );
    if (
      input.checks !== undefined &&
      !(Array.isArray(input.checks) && input.checks.every((c) => LINT_CHECKS.includes(c)))
    )
      throw new OpenMemoryError("bad_request", `checks must list checks from ${LINT_CHECKS.join(", ")}.`, [
        "checks",
      ]);
    return this.run("lint", principal, () =>
      runLint(
        {
          config: this.config,
          now: () => this.now(),
          log: (entry) => this.log(entry),
          emit: (payload) => this.emit("lint", payload),
          closeProposals: (noteId, reason) => this.closeProposals(noteId, principal, reason),
          live: (note) => live(note, this.config.clock()),
          readLog: () => this.config.storage.readLog(),
          changed: (noteId, action = "stale") => this.emit("change", { noteId, action }),
        },
        input,
      ),
    );
  }

  /**
   * Who in `people` may decide a pending proposal, as `proposals()` would list it for them: they hold the grant
   * for its scope and can read what the note is based on. The proposer is left out. For a notifier that runs as
   * the app (a Slack card to each decider); with a `groups` function nobody can be listed, so it's empty.
   * Returns undefined when the proposal is decided, gone, or its note is no longer waiting.
   */
  async deciders(input: {
    principal: Principal;
    proposalId: string;
  }): Promise<(PendingProposal & { deciders: Principal[] }) | undefined> {
    this.checkCall(input?.principal);
    const { principal } = input;
    if (principal.kind !== "app")
      throw new Refusal(
        "not_granted",
        "Listing who may decide a proposal is for an app principal (a notifier).",
      );
    if (typeof input.proposalId !== "string" || input.proposalId === "")
      throw new OpenMemoryError("bad_request", "proposalId must be a proposal id.", ["proposalId"]);
    return this.run("proposals", principal, async () => {
      const proposal = await this.config.storage.getProposal(input.proposalId);
      if (!proposal || proposal.decision !== undefined) return undefined;
      const note = await this.config.storage.get(proposal.noteId);
      if (note?.status !== "proposed" || note.supersededBy || !live(note, this.config.clock()))
        return undefined;
      const access = new Access(this.config);
      const deciders: Principal[] = [];
      for (const [id, person] of this.config.peopleList) {
        const who: Principal = { id, email: person.email, kind: "user" };
        if (proposedBy(proposal, who)) continue;
        if (!(await this.mayDecide(who, access, proposal.targetScope))) continue;
        const ceiling = await this.ceiling(access, who, { kind: "dm", principal: who }, note);
        if (ceiling !== "unknown" && (await this.within(access, ceiling, [userToken(who.email)], true)))
          deciders.push(who);
      }
      return { proposal, note, deciders };
    });
  }

  /**
   * Reads the `changes` feed since the last poll and marks notes citing a changed source stale; findings go
   * through `lint.onFinding`. Run it every few minutes; lint's `stale` check reads the feed too.
   */
  async pollChanges(input: { principal: Principal }): Promise<LintResult> {
    this.checkCall(input?.principal);
    const { principal } = input;
    if (principal.kind !== "app")
      throw new Refusal(
        "not_granted",
        "Polling changes reads every note, so only an app principal can run it (a schedule or the CLI).",
      );
    return this.run("lint", principal, () =>
      runFeed(
        {
          config: this.config,
          now: () => this.now(),
          log: (entry) => this.log(entry),
          emit: (payload) => this.emit("lint", payload),
          closeProposals: (noteId, reason) => this.closeProposals(noteId, principal, reason),
          live: (note) => live(note, this.config.clock()),
          readLog: () => this.config.storage.readLog(),
          changed: (noteId, action = "stale") => this.emit("change", { noteId, action }),
        },
        { principal },
      ),
    );
  }

  async archive(input: { principal: Principal; room: Room; noteId: string }): Promise<Note> {
    this.checkCall(input?.principal, input?.room);
    const { principal } = input;
    return this.run("archive", principal, async () => {
      const access = new Access(this.config);
      const old = await this.changeable(access, principal, input.noteId, input.room);
      if (old.status === "archived") return old;
      const next: Note = { ...old, status: "archived", version: old.version + 1 };
      if (!(await this.config.storage.update(next, old.version)))
        throw new Refusal("stale_version", "The note changed meanwhile. Try again.");
      await this.closeProposals(old.id, principal, "The note was archived.");
      await this.log({ principal: actorOf(principal), action: "archive", noteId: old.id });
      this.emit("change", { noteId: old.id, action: "archive" });
      return next;
    });
  }

  /**
   * Deletes a note and its history, and the notes it replaced that the caller may also change, so an old
   * version of a forgotten fact doesn't survive. Personal notes: their writer only. Others: the edit grant.
   * Pass the room to forget a channel's note from that channel; without it, the caller is alone with the agent.
   */
  async forget(input: { principal: Principal; noteId: string; room?: Room }): Promise<void> {
    this.checkCall(input?.principal, input?.room);
    const { principal } = input;
    return this.run("forget", principal, async () => {
      const access = new Access(this.config);
      const where: Room = input.room ?? { kind: "dm", principal };
      const note = await this.changeable(access, principal, input.noteId, where, true);
      const gone = [note];
      const all = await this.config.storage.list();
      for (let i = 0; i < gone.length; i++) {
        const id = (gone[i] as Note).id;
        for (const older of all)
          if (
            older.supersededBy === id &&
            !gone.some((g) => g.id === older.id) &&
            canRead(older.audience, await this.readers(access, principal, where, [older])) &&
            (await this.mayChange(principal, access, older))
          )
            gone.push(older);
      }
      // Oldest first: if it stops half way, the current note is still there to forget again.
      for (const n of gone.reverse()) {
        await this.closeProposals(n.id, principal, "The note was forgotten.");
        await this.config.storage.delete(n.id);
        await this.log({
          principal: actorOf(principal),
          action: "forget",
          noteId: n.id,
          detail: { scope: n.scope, ...(n.id !== note.id ? { with: note.id } : {}) },
        });
        this.emit("change", { noteId: n.id, action: "forget" });
      }
    });
  }

  /** Notes the room may read now, ranked; `query` empty means every such note. */
  private async candidates(
    principal: Principal,
    room: Room,
    query: string,
    limit: number,
  ): Promise<{
    readers: Set<AudienceToken>[];
    visible: Note[];
    hits: RankCandidate[];
    /** The asker's own notes used in this channel; see `ownHere`. */
    own: Set<string>;
    /** What a visible note said before its fact changed, if this room may read that note too. */
    previousOf(noteId: string): PreviousNote | undefined;
    membersUnknown: boolean;
  }> {
    const access = new Access(this.config);
    const stored = await this.config.storage.list();
    const readers = await this.readers(access, principal, room, stored);
    const own = await this.ownHere(access, principal, room, stored, readers);
    const membersUnknown = await access.membersUnknown(room);
    const now = this.config.clock();
    const include = this.config.recall.includeStale;
    const filter = this.config.recall.filter;
    const usable = (n: Note) =>
      // A proposed note is still read by its current audience until a decision widens it.
      (n.status === "approved" ||
        n.status === "proposed" ||
        (n.status === "stale" && include !== "exclude")) &&
      (!filter || safeFilter(filter, n, room));
    const visible = stored.filter(
      (n) => live(n, now) && (own.has(n.id) || canRead(n.audience, readers)) && usable(n),
    );
    const byId = new Map(visible.map((n) => [n.id, n]));
    const storedById = new Map(stored.map((n) => [n.id, n]));
    let hits: SearchHit[];
    if (query.trim() === "") hits = visible.map((n) => ({ id: n.id, score: 0 }));
    else {
      const search = this.config.search?.search.bind(this.config.search) ?? this.config.storage.search;
      // Ask for enough that notes the room can't use (archived, superseded, expired, unreadable) can't crowd
      // out the ones it can: each of those can take at most one slot.
      const request = {
        text: query,
        principal,
        readers: readers.map((r) => [...r]),
        limit: limit + (stored.length - visible.length),
      };
      try {
        hits = search
          ? await search(request)
          : keywordSearch(
              await Promise.all(
                visible
                  .filter((n) => !own.has(n.id))
                  .map(async (note) => ({ note, keys: await this.keys(note) })),
              ),
              query,
              limit,
            );
        // A search asks who may read a note, and only its owner may read one of these.
        if (own.size > 0)
          hits = [
            ...hits,
            ...keywordSearch(
              visible.filter((n) => own.has(n.id)).map((note) => ({ note })),
              query,
              limit,
            ),
          ];
      } catch (error) {
        this.config.logger.warn?.("search failed", { error: String(error) });
        hits = [];
      }
    }
    // Every hit is checked again here, whatever the search plug-in filtered.
    const out: RankCandidate[] = [];
    const seen = new Set<string>();
    let foreign = 0;
    for (const h of Array.isArray(hits) ? hits : []) {
      const note = byId.get(h?.id);
      if (note && !seen.has(note.id)) {
        seen.add(note.id);
        out.push({ note, score: typeof h.score === "number" ? h.score : 0 });
      } else if (!note && typeof h?.id === "string") {
        // A hit the room can't read is a plug-in trying to add to recall: drop it and log the attempt.
        // Counted against the list already read, so a plug-in can't drive extra storage reads.
        const other = storedById.get(h.id);
        if (other && !canRead(other.audience, readers)) foreign++;
      }
    }
    if (foreign > 0)
      await this.hookOverride(
        principal,
        undefined,
        "search added notes the room can't read",
        foreign,
        "search",
      );
    const previousOf = (noteId: string): PreviousNote | undefined => {
      const [last] = stored
        .filter((n) => n.supersededBy === noteId && n.invalidAt !== undefined)
        .sort((a, b) => Date.parse(b.invalidAt as string) - Date.parse(a.invalidAt as string));
      // Never by the owner's permission for channels: that was for text they have replaced since.
      if (!last || !canRead(last.audience, readers) || !usable(last) || this.heldSecret(last))
        return undefined;
      return {
        id: last.id,
        title: last.title,
        body: last.body,
        from: last.validFrom,
        until: last.invalidAt as string,
        ...(last.sources.some((s) => s.untrusted) ? { untrusted: true as const } : {}),
      };
    };
    return { readers, visible, hits: out, own, previousOf, membersUnknown };
  }

  private async keys(note: Note): Promise<string[]> {
    if (!this.config.index.keys) return [];
    try {
      const k = await this.config.index.keys(note);
      return Array.isArray(k) ? k.filter((x) => typeof x === "string") : [];
    } catch {
      return [];
    }
  }

  async search(input: SearchInput): Promise<SearchResult[]> {
    this.checkCall(input?.principal, input?.room);
    if (typeof input.query !== "string")
      throw new OpenMemoryError("bad_request", "query must be text.", ["query"]);
    checkLimit(input.limit);
    return this.run("search", input.principal, async () => {
      const limit = input.limit ?? this.config.recall.k;
      const c = await this.candidates(input.principal, input.room, input.query, limit);
      return c.hits.slice(0, limit).map((h) => {
        const previous = this.config.recall.previous === "off" ? undefined : c.previousOf(h.note.id);
        return { note: h.note, score: h.score, ...(previous ? { previous } : {}) };
      });
    });
  }

  async recall(input: RecallInput): Promise<RecallResult> {
    this.checkCall(input?.principal, input?.room);
    if (input.query !== undefined && typeof input.query !== "string")
      throw new OpenMemoryError("bad_request", "query must be text.", ["query"]);
    checkLimit(input.limit);
    const { principal, room } = input;
    return this.run("recall", principal, async () => {
      const k = input.limit ?? this.config.recall.k;
      const c = await this.candidates(principal, room, input.query ?? "", k);
      const now = this.config.clock();
      // What someone asked the agent to always do for them is loaded whatever the question, as a pinned note is.
      const mine = (n: Note) => n.inChannels === true && n.owner === userToken(principal.email);
      const loaded = (n: Note) => n.pinned || mine(n);
      const pinned = c.visible.filter(loaded);
      const seen = new Set<string>();
      const pool: RankCandidate[] = [];
      // With no words to search for, the hits are every note in no useful order: rank them all, then cut.
      const searched = (input.query ?? "").trim() !== "";
      const hits = searched ? c.hits.slice(0, k) : c.hits;
      for (const cand of [...hits, ...pinned.map((note) => ({ note, score: 0 }))])
        if (!seen.has(cand.note.id)) {
          seen.add(cand.note.id);
          pool.push(cand);
        }
      const rank = this.config.recall.rank;
      const fallback = weightedRanker(typeof rank === "function" ? DEFAULTS.weights : rank.weights);
      let ranked: RankCandidate[];
      try {
        ranked =
          typeof rank === "function"
            ? rank(
                pool.map((p) => ({ ...p })),
                { now, room },
              )
            : fallback(pool, { now, room });
        if (!Array.isArray(ranked)) throw new Error("ranker returned no list");
      } catch (error) {
        this.config.logger.warn?.("ranker failed; using the default order", { error: String(error) });
        ranked = fallback(pool, { now, room });
      }
      // A ranker may reorder; anything it adds that wasn't a candidate, or repeats, is dropped.
      const once = new Set<string>();
      let added = 0;
      ranked = ranked.filter((r) => {
        const id = r?.note?.id;
        if (typeof id === "string" && !seen.has(id)) added++;
        if (typeof id !== "string" || !seen.has(id) || once.has(id)) return false;
        once.add(id);
        return true;
      });
      if (added > 0) await this.hookOverride(principal, undefined, "ranker added notes", added, "rank");
      ranked = [
        ...ranked.filter((r) => loaded(r.note)),
        ...ranked.filter((r) => !loaded(r.note)).slice(0, k),
      ];
      const custom = this.config.recall.format ?? defaultFormat;
      const { timezone } = this.config;
      const format = (note: Note, previous?: PreviousNote) =>
        custom(note, { timezone, ...(previous ? { previous } : {}) });
      const notes: RecalledNote[] = [];
      let used = 0;
      let omitted = 0;
      for (const { note } of ranked) {
        const original = c.visible.find((n) => n.id === note.id) as Note;
        let text = format(structuredClone(original));
        // The first note is cut to fit rather than dropped: one near write.maxNoteChars never fits whole.
        const over = text.length - this.config.recall.budget;
        let cut = false;
        if (notes.length === 0 && over > 0) {
          const body = original.body.trim();
          const kept = body.length - over - CUT_SHORT.length;
          cut = kept > 0;
          if (cut) text = format({ ...structuredClone(original), body: cutTo(body, kept) });
        }
        if (used + text.length > this.config.recall.budget) {
          omitted++;
          continue;
        }
        used += text.length;
        notes.push({
          note: original,
          text,
          stale: original.status === "stale",
          untrusted: original.sources.some((s) => s.untrusted === true),
          ...(c.own.has(original.id) ? { own: true } : {}),
          ...(cut ? { cut } : {}),
        });
      }
      // What was true comes after everything that is: earlier texts get only the room that's left.
      if (this.config.recall.previous === "always")
        for (const n of notes) {
          const previous = n.cut ? undefined : c.previousOf(n.note.id);
          if (!previous) continue;
          const text = format(structuredClone(n.note), previous);
          if (used + text.length - n.text.length > this.config.recall.budget) continue;
          used += text.length - n.text.length;
          Object.assign(n, { text, previous, untrusted: n.untrusted || previous.untrusted === true });
        }
      const index = renderIndex(
        buildIndex(c.visible.filter(inIndex(room, c.own))),
        this.config.recall.alwaysLoaded,
      );
      this.emit("recall", {
        principal: actorOf(principal),
        room: roomKey(room),
        notes: notes.length,
        omitted,
        ...(c.membersUnknown ? { reason: "members_unknown" } : {}),
      });
      return { notes, index, omitted, ...(c.membersUnknown ? { reason: "members_unknown" } : {}) };
    });
  }

  async index(input: { principal: Principal; room: Room }): Promise<IndexResult> {
    this.checkCall(input?.principal, input?.room);
    return this.run("index", input.principal, async () => {
      const c = await this.candidates(input.principal, input.room, "", 0);
      const scopes = buildIndex(c.visible.filter(inIndex(input.room, c.own)));
      return {
        scopes,
        text: renderIndex(scopes, { lines: Number.MAX_SAFE_INTEGER, bytes: Number.MAX_SAFE_INTEGER }),
      };
    });
  }

  async readLog(): Promise<LogEntry[]> {
    return this.config.storage.readLog();
  }
}

/**
 * The new citation of a source, with the old quote when it brings none and the source isn't known to have
 * changed: the note keeps the evidence it rests on.
 */
function citedAgain(old: SourceRef, next: SourceRef | undefined): SourceRef {
  if (next === undefined) return old;
  const changed = old.seen !== undefined && next.seen !== undefined && old.seen !== next.seen;
  if (old.excerpt === undefined || next.excerpt !== undefined || changed) return next;
  return { ...next, excerpt: old.excerpt };
}

/** Whether a personal note was written where only its owner could read the conversation: their own words. */
const ownWords = (note: Note): boolean =>
  note.scope === "personal" &&
  Array.isArray(note.origin) &&
  note.origin.length === 1 &&
  note.origin[0]?.toLowerCase() === note.owner.toLowerCase();

/**
 * A channel's notes are listed in that channel only; elsewhere, search finds the ones the room may read. The
 * asker's own notes in a channel (`own`) aren't listed: the index is of notes the people here can read.
 */
const inIndex = (room: Room, own: ReadonlySet<string>) => {
  const here = room.kind === "scheduled" ? room.destination : room;
  return (n: Note) =>
    !own.has(n.id) &&
    (!isChannelScope(n.scope) || (here?.kind === "channel" && channelScope(here.id) === n.scope));
};

const CUT_SHORT = "\n\n(Cut to fit. Search for this note to read all of it.)";
/** The start of a body, never ending inside an emoji. */
const cutTo = (body: string, chars: number) =>
  body.slice(0, chars).replace(/[\uD800-\uDBFF]$/, "") + CUT_SHORT;

/** A line break in a title would add lines of its own to the index everyone's agent reads. */
/** Where a scheduled run's output ends up; any other room is itself. */
const lastRoom = (room: Room): Room =>
  room.kind === "scheduled" && room.destination ? lastRoom(room.destination) : room;

const oneLine = (title: string) => title.replace(/\s+/g, " ").trim();
const sameWords = (a: string, b: string) => oneLine(a) === oneLine(b);

/** Whether this person proposed it. An agent's name is the same for everyone it acts for, so it isn't enough. */
function proposedBy(p: Proposal, principal: Principal): boolean {
  return p.proposedFor !== undefined
    ? p.proposedFor === userToken(principal.email)
    : p.proposedBy === actorOf(principal);
}

function safeFilter(filter: (note: Note, room: Room) => boolean, note: Note, room: Room): boolean {
  try {
    return filter(structuredClone(note), room) === true;
  } catch {
    return false;
  }
}

/** Not archived, not replaced, and not past its `invalid_at`. */
export function live(note: Note, now: Date): boolean {
  if (note.status === "archived" || note.supersededBy) return false;
  return note.invalidAt === undefined || Date.parse(note.invalidAt) > now.getTime();
}

function buildIndex(notes: Note[]): IndexResult["scopes"] {
  const groups = new Map<Scope, IndexEntry[]>();
  for (const n of notes) {
    const list = groups.get(n.scope) ?? [];
    const entry: IndexEntry = {
      id: n.id,
      title: n.title,
      tags: n.tags,
      pinned: n.pinned,
      stale: n.status === "stale",
    };
    if (n.entity !== undefined) entry.entity = n.entity;
    list.push(entry);
    groups.set(n.scope, list);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => SCOPE_RANK(a) - SCOPE_RANK(b) || a.localeCompare(b))
    .map(([scope, entries]) => ({
      scope,
      entries: entries.sort((x, y) => Number(y.pinned) - Number(x.pinned) || x.title.localeCompare(y.title)),
    }));
}

function checkLimit(limit: unknown): void {
  if (limit !== undefined && !(Number.isInteger(limit) && (limit as number) > 0))
    throw new OpenMemoryError("bad_request", "limit must be a whole number above 0.", ["limit"]);
}

function renderIndex(scopes: IndexResult["scopes"], limit: { lines: number; bytes: number }): string {
  const lines: string[] = [];
  let bytes = 0;
  const push = (line: string): boolean => {
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (lines.length >= limit.lines || bytes + size > limit.bytes) return false;
    lines.push(line);
    bytes += size;
    return true;
  };
  for (const { scope, entries } of scopes) {
    if (!push(`# ${scope}`)) break;
    let full = false;
    for (const e of entries) {
      const marks = [e.pinned ? "pinned" : "", e.stale ? "stale" : ""].filter(Boolean).join(", ");
      if (!push(`- ${oneLine(e.title)} (${e.id}${marks ? `; ${marks}` : ""})`)) {
        full = true;
        break;
      }
    }
    if (full) break;
  }
  return lines.join("\n");
}

function validRoom(room: unknown, depth = 0): boolean {
  const r = room as Room | undefined;
  if (!r || typeof r !== "object" || depth > 3) return false;
  const principalOk = (p: unknown) =>
    !!p && typeof (p as Principal).email === "string" && (p as Principal).email.length > 0;
  switch (r.kind) {
    case "dm":
    case "web":
      return principalOk(r.principal);
    case "channel":
      return (
        typeof r.id === "string" &&
        r.id !== "" &&
        (r.visibility === "public" || r.visibility === "private") &&
        (r.members === undefined ||
          (Array.isArray(r.members) && r.members.every((m) => m && principalOk(m.principal))))
      );
    case "scheduled":
      return principalOk(r.owner) && (r.destination === undefined || validRoom(r.destination, depth + 1));
    default:
      return false;
  }
}

function fingerprintOf(input: unknown): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function writeFingerprint(i: WriteInput): unknown {
  const fields = [
    i.title,
    i.body,
    i.scope ?? "personal",
    i.sources ?? [],
    i.entity,
    i.tags ?? [],
    i.pinned === true,
  ];
  return i.inChannels ? [...fields, "inChannels"] : fields;
}

function editFingerprint(i: EditInput): unknown {
  const fields = [i.noteId, i.title, i.body, i.sources ?? [], i.entity, i.tags, i.pinned, i.change ?? "fix"];
  return i.inChannels === undefined ? fields : [...fields, i.inChannels];
}

/** One resolver answer, in either form, as who may read the source and its version. */
function answerOf(a: AudienceToken[] | "unknown" | AudienceAnswer | undefined): AudienceAnswer {
  if (Array.isArray(a) || a === "unknown") return { audience: a };
  if (a && typeof a === "object") {
    const audience = Array.isArray(a.audience) || a.audience === "unknown" ? a.audience : "unknown";
    return typeof a.version === "string" ? { audience, version: a.version } : { audience };
  }
  return { audience: "unknown" };
}
