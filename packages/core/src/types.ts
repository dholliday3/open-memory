/** Where a note lives and who governs it. Who reads it is its `audience`. A channel is named by its room id. */
export type Scope = "personal" | "company" | `department:${string}` | `channel:${string}`;

export type NoteStatus = "draft" | "proposed" | "approved" | "stale" | "archived";

/**
 * A token that may read a note: `user:<email>`, `group:memory:<group>`, `group:<source>:<id>`,
 * `channel:<room id>` (whoever is in that channel now) or `public`.
 * A reader holding any one of a note's tokens may read it.
 */
export type AudienceToken = string;

/** One thing a note was based on. */
export interface SourceRef {
  /** A Slack thread, a document, an issue, or `conversation:<room>/<message>` for something said. */
  uri: string;
  /** ISO time the source was cited. */
  citedAt: string;
  /** A short quote of the evidence. */
  excerpt?: string;
  /** Came from an outside sender, another app or a web page; labelled on recall. */
  untrusted?: boolean;
  /** Who could read the source when it was cited; `"unknown"` when that couldn't be determined. */
  audience?: AudienceToken[] | "unknown";
  /** The source's version when last read (lint compares against it). */
  seen?: string;
}

export interface Note {
  id: string;
  title: string;
  scope: Scope;
  audience: AudienceToken[];
  /** Who answers for the note: `user:<email>` or `group:memory:<group>`. */
  owner: string;
  sources: SourceRef[];
  entity?: string;
  tags: string[];
  validFrom: string;
  invalidAt?: string;
  supersededBy?: string;
  status: NoteStatus;
  pinned: boolean;
  checkedAt?: string;
  createdBy: string;
  version: number;
  body: string;
  /**
   * Who could read the conversation the note was written in, at the time. What was said there is one of
   * the note's sources, so a promotion can't go past it. Missing on notes made by hand or before it existed;
   * such notes can't be promoted.
   */
  origin?: AudienceToken[] | "unknown";
  /**
   * The owner of this personal note lets the agent use it in channels too, when they are the one asking.
   * It still isn't readable by anyone else; see "Personal notes in channels" in docs/design.md.
   */
  inChannels?: true;
}

export interface Principal {
  id: string;
  /** Required: Quarry and audiences name people by email. */
  email: string;
  kind: "user" | "agent" | "app";
}

export type MemberKind = "member" | "guest" | "outside";

export interface RoomMember {
  principal: Principal;
  /** Guests and outside (Slack Connect) users hold only their `user:` token. */
  kind: MemberKind;
}

export type Room =
  | { kind: "dm"; principal: Principal }
  | { kind: "web"; principal: Principal }
  | { kind: "channel"; id: string; visibility: "public" | "private"; members?: RoomMember[] }
  /** A run nobody is in. Without a `destination`, what it says goes nowhere. */
  | { kind: "scheduled"; owner: Principal; destination?: Room };

/** A source as given to a write: just its URI and evidence; the library stamps the time and audience. */
export interface SourceInput {
  uri: string;
  /** Defaults to now. */
  citedAt?: string;
  excerpt?: string;
  untrusted?: boolean;
  /** The version of the source the note was based on, when the caller knows it. Otherwise the audience
   * resolver's version, read when the note cites it, is used. */
  version?: string;
}
