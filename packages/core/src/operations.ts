import { Access, actorOf, canRead, roomKey, userToken } from "./access.js";
import { fromRoom } from "./audience.js";
import { OpenMemoryError, Refusal } from "./errors.js";
import type { LogEntry, RankCandidate, SearchHit } from "./interfaces.js";
import { departmentOf, isScope } from "./note.js";
import type { ResolvedOptions } from "./options.js";
import { defaultFormat, weightedRanker } from "./rank.js";
import { keywordSearch, terms } from "./search.js";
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
  /** An idempotency key, such as eve's `operationId`. A repeat returns the first result. */
  operationId?: string;
  /** Write even when a note with the same entity or title exists. */
  duplicateOk?: boolean;
}

export type WriteResult =
  | { written: true; note: Note; narrowedFrom?: Scope; replayed?: boolean }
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
  replayed?: boolean;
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
}

export interface RecallResult {
  /** Pinned notes first, then the most relevant, within `recall.budget`. */
  notes: RecalledNote[];
  /** The always-loaded layer: titles of notes the room may read, within `recall.alwaysLoaded`. */
  index: string;
  /** Notes that matched but didn't fit the budget. */
  omitted: number;
  /** Set when nothing could be recalled because the room's members are unknown. */
  reason?: "members_unknown";
}

export interface SearchInput {
  principal: Principal;
  room: Room;
  query: string;
  limit?: number;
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

type Emit = (event: "write" | "recall" | "refusal" | "lint", payload: Record<string, unknown>) => void;

const SCOPE_RANK = (s: Scope) => (s === "personal" ? 0 : s === "company" ? 2 : 1);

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
          detail: { op, code: error.code },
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
    const allowed = this.config.grants[capability];
    if (!allowed || allowed.length === 0) return false;
    const groups = await access.groupsOf(principal);
    return allowed.some((g) => groups.includes(g));
  }

  /** Whether the principal may write straight into a scope, without a proposal. */
  private async mayWriteDirect(principal: Principal, access: Access, scope: Scope): Promise<boolean> {
    if (scope === "personal") return this.holds(principal, access, "notes.write:personal");
    if (scope === "company") {
      if (await this.holds(principal, access, "notes.edit:company")) return true;
      return (
        this.config.write.directScopes.includes("company") &&
        this.holds(principal, access, "notes.write:company")
      );
    }
    const dept = departmentOf(scope) as string;
    return (
      (await this.holds(principal, access, `notes.approve:dept:${dept}`)) ||
      this.holds(principal, access, `notes.edit:dept:${dept}`)
    );
  }

  /** Whether the principal may edit, archive or forget an existing note. */
  private async mayChange(principal: Principal, access: Access, note: Note): Promise<boolean> {
    if (note.scope === "personal") return note.owner === userToken(principal.email);
    if (note.scope === "company") return this.holds(principal, access, "notes.edit:company");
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
    return sources;
  }

  private requireSources(scope: Scope, sources: SourceInput[]): void {
    const rule = this.config.write.requireSources;
    const needed = rule === true || (rule === "shared" && scope !== "personal");
    if (needed && sources.length === 0)
      throw new Refusal(
        "source_unknown",
        `A ${scope} note needs a source: cite the thread, document or issue it's based on.`,
      );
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
  ): Promise<{ audience: AudienceToken[] | "unknown"; refs: SourceRef[] }> {
    const roomAudience = await access.roomAudience(room);
    const resolver = this.config.audience ?? fromRoom();
    let each: Array<AudienceToken[] | "unknown">;
    try {
      each =
        sources.length === 0 ? [] : await resolver.audienceOf(sources, { principal, room, roomAudience });
    } catch (error) {
      // A resolver that can't answer makes every source unknown, never wider.
      this.config.logger.warn?.("audience resolver failed", { error: String(error) });
      each = sources.map(() => "unknown");
    }
    const now = this.now();
    const refs: SourceRef[] = sources.map((s, i) => {
      const a = each[i];
      const ref: SourceRef = { uri: s.uri, citedAt: s.citedAt ?? now };
      if (s.excerpt !== undefined) ref.excerpt = s.excerpt;
      if (s.untrusted !== undefined) ref.untrusted = s.untrusted;
      ref.audience = Array.isArray(a) && a.length > 0 ? [...a] : "unknown";
      return ref;
    });
    let audience: AudienceToken[] | "unknown" = roomAudience;
    for (const r of refs) {
      if (audience === "unknown" || r.audience === "unknown") {
        audience = "unknown";
        break;
      }
      audience = await access.meet(audience, r.audience as AudienceToken[]);
    }
    return { audience, refs };
  }

  /**
   * The scope and audience a note gets: the requested scope if its sources allow all of it, otherwise
   * personal, read by those of the scope's readers who could read every source, and the writer.
   */
  private async place(
    access: Access,
    principal: Principal,
    requested: Scope,
    sourceAudience: AudienceToken[] | "unknown",
  ): Promise<{ scope: Scope; audience: AudienceToken[]; narrowedFrom?: Scope }> {
    const writer = userToken(principal.email);
    if (sourceAudience === "unknown") {
      return requested === "personal"
        ? { scope: "personal", audience: [writer] }
        : { scope: "personal", audience: [writer], narrowedFrom: requested };
    }
    if (!(await access.covers(sourceAudience, writer)))
      throw new Refusal(
        "audience_too_wide",
        "You cited a source you can't read yourself, so the note can't be written for you. Cite sources you can open.",
      );
    const wanted = access.scopeAudience(requested, principal);
    let all = true;
    for (const t of wanted) if (!(await access.covers(sourceAudience, t))) all = false;
    if (all) return { scope: requested, audience: wanted };
    const narrowed = await access.meet(sourceAudience, wanted);
    if (!narrowed.includes(writer)) narrowed.push(writer);
    return { scope: "personal", audience: narrowed, narrowedFrom: requested };
  }

  private async replay(principal: Principal, operationId: string | undefined): Promise<string | undefined> {
    if (operationId === undefined) return undefined;
    return this.config.storage.getOperation(`${actorOf(principal)}:${operationId}`);
  }

  private async record(
    principal: Principal,
    operationId: string | undefined,
    result: unknown,
  ): Promise<void> {
    if (operationId === undefined) return;
    await this.config.storage.putOperation(`${actorOf(principal)}:${operationId}`, JSON.stringify(result));
  }

  private async newId(title: string): Promise<string> {
    for (let i = 0; i < 5; i++) {
      const id = this.config.ids(title);
      if (!(await this.config.storage.get(id))) return id;
    }
    throw new OpenMemoryError("bad_request", "Couldn't find a free note id; check the ids option.", ["ids"]);
  }

  /** Runs `write.beforeWrite`. It may change the text and narrow the note, never widen it. */
  private async hook(note: Note, principal: Principal, room: Room, access: Access): Promise<Note> {
    const hook = this.config.write.beforeWrite;
    if (!hook) return note;
    const out = await hook(structuredClone(note), { principal, room });
    if (out instanceof Error) throw out;
    const result = structuredClone(note);
    if (typeof out?.title === "string" && out.title.trim()) result.title = out.title;
    if (typeof out?.body === "string") result.body = out.body;
    if (Array.isArray(out?.tags)) result.tags = out.tags.filter((t) => typeof t === "string");
    if (typeof out?.entity === "string") result.entity = out.entity;
    if (isScope(out?.scope) && out.scope !== note.scope) {
      if (SCOPE_RANK(out.scope) < SCOPE_RANK(note.scope)) {
        result.scope = out.scope;
        result.audience = await access.meet(result.audience, access.scopeAudience(out.scope, principal));
        if (result.audience.length === 0) result.audience = [userToken(principal.email)];
      } else await this.hookOverride(principal, note.id, "widened scope");
    }
    if (Array.isArray(out?.audience)) {
      const kept: AudienceToken[] = [];
      for (const t of out.audience) if (await access.covers(result.audience, t)) kept.push(t);
      if (kept.length < out.audience.length) await this.hookOverride(principal, note.id, "widened audience");
      if (kept.length > 0) result.audience = [...new Set(kept)];
    }
    this.checkText(result.title, result.body);
    return result;
  }

  private async hookOverride(principal: Principal, noteId: string, what: string): Promise<void> {
    this.config.logger.warn?.(`beforeWrite ${what}; ignored`, { noteId });
    await this.log({ principal: actorOf(principal), action: "hook", noteId, detail: { ignored: what } });
  }

  private async duplicates(
    access: Access,
    principal: Principal,
    title: string,
    entity?: string,
  ): Promise<Note[]> {
    if (this.config.write.dedupe === "off") return [];
    const readers = [await access.tokensOf(principal)];
    const want = terms(title);
    const norm = want.join(" ");
    const threshold = this.config.write.dedupeThreshold;
    return (await this.config.storage.list()).filter((n) => {
      if (!live(n, this.config.clock()) || !canRead(n.audience, readers)) return false;
      if (entity !== undefined && n.entity === entity) return true;
      const have = terms(n.title);
      if (have.join(" ") === norm) return true;
      if (threshold === undefined) return false;
      const overlap = want.filter((w) => have.includes(w)).length;
      const union = new Set([...want, ...have]).size;
      return union > 0 && overlap / union >= threshold;
    });
  }

  async write(input: WriteInput): Promise<WriteResult> {
    const { principal, room } = input;
    return this.run("write", principal, async () => {
      const prior = await this.replay(principal, input.operationId);
      if (prior) {
        const { noteId, narrowedFrom } = JSON.parse(prior) as { noteId: string; narrowedFrom?: Scope };
        const note = await this.config.storage.get(noteId);
        if (note) return { written: true, note, ...(narrowedFrom ? { narrowedFrom } : {}), replayed: true };
      }
      this.checkText(input.title, input.body);
      const requested = input.scope ?? "personal";
      if (!isScope(requested))
        throw new OpenMemoryError("bad_request", "scope must be personal, company or department:<name>.", [
          "scope",
        ]);
      const dept = departmentOf(requested);
      if (dept !== undefined && !this.config.departments.includes(dept))
        throw new OpenMemoryError("bad_request", `There's no department "${dept}".`, ["scope"]);
      const sources = this.checkSources(input.sources);
      this.requireSources(requested, sources);
      const access = new Access(this.config);

      if (!input.duplicateOk) {
        const dupes = await this.duplicates(access, principal, input.title, input.entity);
        if (dupes.length > 0) return { written: false, duplicates: dupes };
      }

      const { audience: fromSources, refs } = await this.sourceAudience(access, principal, room, sources);
      const placed = await this.place(access, principal, requested, fromSources);
      if (!(await this.mayWriteDirect(principal, access, placed.scope)))
        throw new Refusal(
          "not_granted",
          placed.scope === "personal"
            ? "You don't have a grant to write notes (notes.write:personal)."
            : `You can't write ${placed.scope} notes directly. Write it as a personal note, or ask someone with the grant.`,
        );
      const now = this.now();
      let note: Note = {
        id: await this.newId(input.title),
        title: input.title.trim(),
        scope: placed.scope,
        audience: placed.audience,
        owner: userToken(principal.email),
        sources: refs,
        tags: [...(input.tags ?? [])],
        validFrom: now,
        status: "approved",
        pinned: input.pinned === true,
        checkedAt: now,
        createdBy: actorOf(principal),
        version: 1,
        body: input.body,
      };
      if (input.entity !== undefined) note.entity = input.entity;
      note = await this.hook(note, principal, room, access);
      await this.config.storage.create(note);
      const narrowedFrom = placed.narrowedFrom;
      await this.log({
        principal: actorOf(principal),
        action: "write",
        noteId: note.id,
        detail: { scope: note.scope, room: roomKey(room), ...(narrowedFrom ? { narrowedFrom } : {}) },
      });
      await this.record(principal, input.operationId, { noteId: note.id, narrowedFrom });
      this.emit("write", { noteId: note.id, scope: note.scope, narrowedFrom, principal: actorOf(principal) });
      return { written: true, note, ...(narrowedFrom ? { narrowedFrom } : {}) };
    });
  }

  /** Loads a note the principal may read and change, or refuses. */
  private async changeable(access: Access, principal: Principal, noteId: string): Promise<Note> {
    const note = await this.config.storage.get(noteId);
    if (!note || !canRead(note.audience, [await access.tokensOf(principal)]))
      throw new Refusal("not_found", `There's no note "${noteId}" you can read.`);
    if (!(await this.mayChange(principal, access, note)))
      throw new Refusal(
        note.scope === "personal" ? "not_owner" : "not_granted",
        note.scope === "personal"
          ? "Only the person who wrote this personal note can change it."
          : `Changing ${note.scope} notes needs a grant (${note.scope === "company" ? "notes.edit:company" : `notes.edit:dept:${departmentOf(note.scope)}`}).`,
      );
    return note;
  }

  async edit(input: EditInput): Promise<EditResult> {
    const { principal, room } = input;
    return this.run("edit", principal, async () => {
      const prior = await this.replay(principal, input.operationId);
      if (prior) {
        const r = JSON.parse(prior) as { noteId: string; supersededId?: string; narrowedFrom?: Scope };
        const note = await this.config.storage.get(r.noteId);
        if (note) {
          const superseded = r.supersededId ? await this.config.storage.get(r.supersededId) : undefined;
          return {
            note,
            ...(superseded ? { superseded } : {}),
            ...(r.narrowedFrom ? { narrowedFrom: r.narrowedFrom } : {}),
            replayed: true,
          };
        }
      }
      this.checkText(input.title, input.body);
      const sources = this.checkSources(input.sources);
      const access = new Access(this.config);
      const old = await this.changeable(access, principal, input.noteId);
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
      const { audience: fromSources, refs } = await this.sourceAudience(access, principal, room, sources);
      const now = this.now();

      if (input.change === "fact") {
        this.requireSources(old.scope, sources);
        const placed = await this.place(access, principal, old.scope, fromSources);
        // The replacement can't be read more widely than the note it replaces.
        let audience = await access.meet(placed.audience, old.audience);
        if (audience.length === 0) audience = [userToken(principal.email)];
        const scope = SCOPE_RANK(placed.scope) <= SCOPE_RANK(old.scope) ? placed.scope : old.scope;
        let fresh: Note = {
          ...structuredClone(old),
          id: await this.newId(input.title ?? old.title),
          title: (input.title ?? old.title).trim(),
          body: input.body ?? old.body,
          scope,
          audience,
          owner: scope === "personal" ? userToken(principal.email) : old.owner,
          sources: refs,
          tags: input.tags ?? old.tags,
          pinned: input.pinned ?? old.pinned,
          validFrom: now,
          checkedAt: now,
          status: "approved",
          createdBy: actorOf(principal),
          version: 1,
        };
        delete fresh.invalidAt;
        delete fresh.supersededBy;
        if (input.entity !== undefined) fresh.entity = input.entity;
        fresh = await this.hook(fresh, principal, room, access);
        await this.config.storage.create(fresh);
        const retired: Note = { ...old, invalidAt: now, supersededBy: fresh.id, version: old.version + 1 };
        if (!(await this.config.storage.update(retired, old.version))) {
          await this.config.storage.delete(fresh.id);
          throw new Refusal(
            "stale_version",
            "The note changed while you were editing it. Read it again and redo the change.",
          );
        }
        const narrowedFrom = scope !== old.scope ? old.scope : undefined;
        await this.log({
          principal: actorOf(principal),
          action: "edit",
          noteId: old.id,
          detail: { change: "fact", supersededBy: fresh.id, ...(narrowedFrom ? { narrowedFrom } : {}) },
        });
        await this.record(principal, input.operationId, {
          noteId: fresh.id,
          supersededId: old.id,
          narrowedFrom,
        });
        this.emit("write", { noteId: fresh.id, supersedes: old.id, scope, principal: actorOf(principal) });
        return { note: fresh, superseded: retired, ...(narrowedFrom ? { narrowedFrom } : {}) };
      }

      // A fix keeps the note where it is, so its new evidence must allow everyone who reads it now.
      if (fromSources === "unknown")
        throw new Refusal(
          "audience_too_wide",
          "This edit cites something whose readers can't be worked out, so it can't go into a note others read. Record it as a new personal note instead.",
        );
      for (const t of old.audience)
        if (!(await access.covers(fromSources, t)))
          throw new Refusal(
            "audience_too_wide",
            `Not everyone who reads "${old.title}" could read where this edit came from. Make the edit somewhere they all can (a public channel for a company note), or write a personal note.`,
          );
      let next: Note = {
        ...structuredClone(old),
        title: (input.title ?? old.title).trim(),
        body: input.body ?? old.body,
        sources: [...old.sources, ...refs.filter((r) => !old.sources.some((s) => s.uri === r.uri))],
        tags: input.tags ?? old.tags,
        pinned: input.pinned ?? old.pinned,
        checkedAt: now,
        version: old.version + 1,
      };
      if (input.entity !== undefined) next.entity = input.entity;
      next = await this.hook(next, principal, room, access);
      if (!(await this.config.storage.update(next, old.version)))
        throw new Refusal(
          "stale_version",
          "The note changed while you were editing it. Read it again and redo the change.",
        );
      await this.log({
        principal: actorOf(principal),
        action: "edit",
        noteId: next.id,
        detail: { change: "fix", version: next.version },
      });
      await this.record(principal, input.operationId, { noteId: next.id });
      this.emit("write", { noteId: next.id, version: next.version, principal: actorOf(principal) });
      return { note: next };
    });
  }

  async archive(input: { principal: Principal; noteId: string }): Promise<Note> {
    const { principal } = input;
    return this.run("archive", principal, async () => {
      const access = new Access(this.config);
      const old = await this.changeable(access, principal, input.noteId);
      if (old.status === "archived") return old;
      const next: Note = { ...old, status: "archived", version: old.version + 1 };
      if (!(await this.config.storage.update(next, old.version)))
        throw new Refusal("stale_version", "The note changed meanwhile. Try again.");
      await this.log({ principal: actorOf(principal), action: "archive", noteId: old.id });
      return next;
    });
  }

  /** Deletes a note and its history. Personal notes: their writer only. Others: the edit grant. */
  async forget(input: { principal: Principal; noteId: string }): Promise<void> {
    const { principal } = input;
    return this.run("forget", principal, async () => {
      const access = new Access(this.config);
      const note = await this.changeable(access, principal, input.noteId);
      await this.config.storage.delete(note.id);
      await this.log({
        principal: actorOf(principal),
        action: "forget",
        noteId: note.id,
        detail: { scope: note.scope },
      });
    });
  }

  /** Notes the room may read now, ranked; `query` empty means every such note. */
  private async candidates(
    principal: Principal,
    room: Room,
    query: string,
    limit: number,
  ): Promise<{ readers: Set<AudienceToken>[]; visible: Note[]; hits: RankCandidate[] } | undefined> {
    const access = new Access(this.config);
    const readers = await access.readersOf(room, principal);
    if (!readers) return undefined;
    const now = this.config.clock();
    const include = this.config.recall.includeStale;
    const visible = (await this.config.storage.list()).filter(
      (n) =>
        live(n, now) &&
        (n.status === "approved" || (n.status === "stale" && include !== "exclude")) &&
        canRead(n.audience, readers),
    );
    const byId = new Map(visible.map((n) => [n.id, n]));
    let hits: SearchHit[];
    if (query.trim() === "") hits = visible.map((n) => ({ id: n.id, score: 0 }));
    else {
      const search = this.config.search?.search.bind(this.config.search) ?? this.config.storage.search;
      const request = { text: query, readers: readers.map((r) => [...r]), limit };
      try {
        hits = search
          ? await search(request)
          : keywordSearch(
              await Promise.all(visible.map(async (note) => ({ note, keys: await this.keys(note) }))),
              query,
              limit,
            );
      } catch (error) {
        this.config.logger.warn?.("search failed", { error: String(error) });
        hits = [];
      }
    }
    // Every hit is checked again here, whatever the search plug-in filtered.
    const out: RankCandidate[] = [];
    for (const h of hits) {
      const note = byId.get(h.id);
      if (note) out.push({ note, score: h.score });
    }
    return { readers, visible, hits: out };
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

  async search(input: SearchInput): Promise<Array<{ note: Note; score: number }>> {
    return this.run("search", input.principal, async () => {
      const limit = input.limit ?? this.config.recall.k;
      const c = await this.candidates(input.principal, input.room, input.query, limit);
      if (!c) return [];
      return c.hits.slice(0, limit).map((h) => ({ note: h.note, score: h.score }));
    });
  }

  async recall(input: RecallInput): Promise<RecallResult> {
    const { principal, room } = input;
    return this.run("recall", principal, async () => {
      const k = input.limit ?? this.config.recall.k;
      const c = await this.candidates(principal, room, input.query ?? "", k);
      if (!c) {
        this.emit("recall", {
          principal: actorOf(principal),
          room: roomKey(room),
          notes: 0,
          reason: "members_unknown",
        });
        return { notes: [], index: "", omitted: 0, reason: "members_unknown" };
      }
      const now = this.config.clock();
      const pinned = c.visible.filter((n) => n.pinned);
      const seen = new Set<string>();
      const pool: RankCandidate[] = [];
      for (const cand of [...c.hits.slice(0, k), ...pinned.map((note) => ({ note, score: 0 }))])
        if (!seen.has(cand.note.id)) {
          seen.add(cand.note.id);
          pool.push(cand);
        }
      const rank = this.config.recall.rank;
      let ranked =
        typeof rank === "function"
          ? rank(pool, { now, room })
          : weightedRanker(rank.weights)(pool, { now, room });
      // A ranker may reorder; anything it adds that wasn't a candidate is dropped.
      ranked = ranked.filter((r) => r && seen.has(r.note?.id));
      ranked = [...ranked.filter((r) => r.note.pinned), ...ranked.filter((r) => !r.note.pinned)];
      const filter = this.config.recall.filter;
      const format = this.config.recall.format ?? defaultFormat;
      const notes: RecalledNote[] = [];
      let used = 0;
      let omitted = 0;
      for (const { note } of ranked) {
        const original = c.visible.find((n) => n.id === note.id) as Note;
        if (filter && !safeFilter(filter, original, room)) continue;
        const text = format(structuredClone(original));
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
        });
      }
      const index = renderIndex(buildIndex(c.visible), this.config.recall.alwaysLoaded);
      this.emit("recall", {
        principal: actorOf(principal),
        room: roomKey(room),
        notes: notes.length,
        omitted,
      });
      return { notes, index, omitted };
    });
  }

  async index(input: { principal: Principal; room: Room }): Promise<IndexResult> {
    return this.run("index", input.principal, async () => {
      const c = await this.candidates(input.principal, input.room, "", 0);
      const scopes = buildIndex(c?.visible ?? []);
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
      if (!push(`- ${e.title} (${e.id}${marks ? `; ${marks}` : ""})`)) {
        full = true;
        break;
      }
    }
    if (full) break;
  }
  return lines.join("\n");
}
