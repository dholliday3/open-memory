import type { AudienceToken, Note, Principal, Room, RoomMember, Scope, SourceInput } from "./types.js";

export type LogAction =
  "write" | "propose" | "decide" | "edit" | "archive" | "forget" | "lint" | "refusal" | "hook" | "import";

/** One line of the append-only log. Holds ids and actions, never note bodies. */
export interface LogEntry {
  at: string;
  /** Who acted: `user:<email>`, `agent:<id>`, `app:<id>`, or `system:<what>`. */
  principal: string;
  action: LogAction;
  noteId?: string;
  /** Short reasons and ids only. */
  detail?: Record<string, string | number | boolean>;
}

export interface Proposal {
  id: string;
  noteId: string;
  targetScope: Scope;
  /** Who acted, as the log names them: `user:<email>`, or `agent:<id>` for an agent acting for someone. */
  proposedBy: string;
  /** The person it was proposed for, `user:<email>`, who may withdraw it. Missing on older proposals. */
  proposedFor?: string;
  proposedAt: string;
  /** The note's version when it was proposed. An edit after that makes the proposal stale. */
  noteVersion?: number;
  decision?: "approve" | "reject";
  decidedBy?: string;
  decidedAt?: string;
  reason?: string;
}

export interface SearchQuery {
  text: string;
  /** Who is asking, for a search service that filters by person (Quarry). `readers` still applies. */
  principal?: Principal;
  /**
   * Who must be able to read a hit: each entry is one reader's tokens, and a hit must share a token with every
   * entry. Implementations may filter with it; the library re-checks every hit either way.
   */
  readers: AudienceToken[][];
  limit: number;
}

export interface SearchHit {
  id: string;
  /** Higher is more relevant. Only the order matters. */
  score: number;
}

export interface Search {
  search(query: SearchQuery): Promise<SearchHit[]>;
}

/** An idempotency key and the result to answer a repeat with. */
export interface Operation {
  key: string;
  result: string;
}

/** Keeps notes, their versions, proposals, the log and idempotency keys. */
export interface Storage {
  get(id: string): Promise<Note | undefined>;
  list(): Promise<Note[]>;
  /**
   * Adds a note. Throws if the id is taken. With `operation`, records that idempotency key in the same step, so
   * a retry that overlaps the first try can't add a second note: if the key is already recorded it adds
   * nothing and returns false. Otherwise returns true.
   */
  create(note: Note, operation?: Operation): Promise<boolean>;
  /** Replaces a note only if its stored version is still `expectedVersion`. Returns false otherwise. */
  update(note: Note, expectedVersion: number): Promise<boolean>;
  delete(id: string): Promise<void>;
  /** Earlier versions of a note, oldest first. */
  versions(id: string): Promise<Note[]>;
  createProposal(proposal: Proposal): Promise<void>;
  getProposal(id: string): Promise<Proposal | undefined>;
  listProposals(): Promise<Proposal[]>;
  updateProposal(proposal: Proposal): Promise<void>;
  appendLog(entry: LogEntry): Promise<void>;
  readLog(): Promise<LogEntry[]>;
  /**
   * The result recorded for an idempotency key, if any. A key starting `open-memory:cache:` holds a copy of
   * something looked up elsewhere, such as Slack profiles: it may be dropped, and never belongs in a history.
   */
  getOperation(key: string): Promise<string | undefined>;
  putOperation(key: string, result: string): Promise<void>;
  /** The storage's own search, used when no `search` option is given. */
  search?: Search["search"];
}

export interface AudienceContext {
  principal: Principal;
  room: Room;
  /** Who could read what was said in this room, as open-memory worked it out. */
  roomAudience: AudienceToken[] | "unknown";
}

/**
 * A resolver's answer for one source: who may read it, and its version as the resolver read it. The version
 * becomes the note's `seen` for that source, so the `changes` feed and lint can tell later versions apart
 * by comparing versions rather than times.
 */
export interface AudienceAnswer {
  audience: AudienceToken[] | "unknown";
  version?: string;
}

/** Who may read each source. `"unknown"` makes the note personal. */
export interface AudienceResolver {
  audienceOf(
    sources: SourceInput[],
    context: AudienceContext,
  ): Promise<Array<AudienceToken[] | "unknown" | AudienceAnswer>>;
}

export interface SourceChange {
  uri: string;
  /**
   * The source's version as the feed reads it now (Quarry reports each uri's current state, however old the
   * change). open-memory compares it with the version a note was based on, so a replayed change to the
   * version the note already holds is no change.
   */
  version?: string;
  /** ISO time of the change. Lets a note cited before any version was recorded tell an older change apart. */
  at?: string;
  removed?: boolean;
}

/**
 * Changed sources since a cursor, oldest first. `pollChanges` (and lint's `stale` check) mark notes citing
 * them stale. Return the same cursor when nothing changed; `more` asks to be called again at once.
 *
 * When the feed can no longer read everything after a cursor (its log was trimmed or restored), throw an
 * error whose `code` is `"cursor_expired"`. open-memory then starts again without a cursor and, when a
 * `sources` reader is configured, re-reads every cited source, since changes in the gap are lost.
 */
export interface ChangeFeed {
  changes(cursor: string | undefined): Promise<{ changes: SourceChange[]; cursor: string; more?: boolean }>;
}

/** `missing` counts as gone only for a source that was found before: when the note cited it, or by an earlier read. */
export type SourceReading = { version: string } | { missing: true };

/** Re-reads a cited source for lint. Returns undefined for URIs it doesn't handle. */
export interface SourceReader {
  read(uri: string, context: { runAs: Principal }): Promise<SourceReading | undefined>;
}

export type MembersResolver = (
  room: Extract<Room, { kind: "channel" }>,
) => Promise<RoomMember[] | undefined> | RoomMember[] | undefined;

/** The ids of the channels a person is in now. See the `channelsOf` option. */
export type ChannelsResolver = (principal: Principal) => Promise<string[] | undefined> | string[] | undefined;

export type GroupsResolver = (principal: Principal) => Promise<string[]> | string[];

/** Extra audience tokens a person holds in a source system, such as Quarry. See the `tokens` option. */
export type TokensResolver = (principal: Principal) => Promise<AudienceToken[]> | AudienceToken[];

/** A model call, kept behind an interface so core needs no AI SDK. Wrap your own model client in it. */
export interface Assistant {
  complete(request: { system: string; prompt: string; abortSignal?: AbortSignal }): Promise<string>;
}

export interface Contradiction {
  ids: [string, string];
  why: string;
}

export type ContradictionChecker = (notes: Note[]) => Promise<Contradiction[]>;

export interface RankCandidate {
  note: Note;
  /** Search relevance; 0 when the note came from the index or pins. */
  score: number;
}

export type Ranker = (candidates: RankCandidate[], context: { now: Date; room: Room }) => RankCandidate[];

/** What a note said until the fact changed, for people who could read the note it was in. */
export interface PreviousNote {
  id: string;
  title: string;
  body: string;
  /** ISO times it held from and until. */
  from: string;
  until: string;
  /** It rested on a source from outside the company. */
  untrusted?: true;
}

export interface FormatContext {
  /** The `timezone` option: dates are shown in it. */
  timezone: string;
  /** What the note said before, when `recall.previous` is `"always"`. */
  previous?: PreviousNote;
}

export type Formatter = (note: Note, context: FormatContext) => string;

export interface Logger {
  debug?(message: string, fields?: Record<string, unknown>): void;
  info?(message: string, fields?: Record<string, unknown>): void;
  warn?(message: string, fields?: Record<string, unknown>): void;
  error?(message: string, fields?: Record<string, unknown>): void;
}

/** The few OpenTelemetry tracer methods open-memory calls. Pass `trace.getTracer(...)`. */
export interface Tracer {
  startSpan(
    name: string,
    options?: { attributes?: Record<string, string | number | boolean> },
  ): {
    setAttribute(key: string, value: string | number | boolean): unknown;
    recordException(error: Error): unknown;
    end(): void;
  };
}

export type LintCheck = "stale" | "contradictions" | "duplicates" | "orphans" | "oversize" | "entity-split";

/** Something lint found. It goes to the note's owner; lint never deletes or rewrites on its own. */
export interface Finding {
  check: LintCheck;
  noteIds: string[];
  /** The owner of the first note, who gets the finding. */
  owner: string;
  message: string;
  sourceUri?: string;
}
