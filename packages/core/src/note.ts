import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { OpenMemoryError } from "./errors.js";
import type { Note, NoteStatus, Scope, SourceRef } from "./types.js";

const STATUSES: readonly NoteStatus[] = ["draft", "proposed", "approved", "stale", "archived"];
const NAME = /^[a-z0-9][a-z0-9_-]*$/;
const CHANNEL = /^channel:\S+$/;

export function isScope(value: unknown): value is Scope {
  if (value === "personal" || value === "company") return true;
  if (typeof value === "string" && CHANNEL.test(value)) return true;
  return typeof value === "string" && value.startsWith("department:") && NAME.test(value.slice(11));
}

export function departmentOf(scope: Scope): string | undefined {
  return scope.startsWith("department:") ? scope.slice(11) : undefined;
}

/** The scope of a channel's own notes, which is also the token of whoever is in it now. */
export function channelScope(roomId: string): `channel:${string}` {
  return `channel:${roomId.replace(/[%\s]/g, encodeURIComponent)}`;
}

export const isChannelScope = (scope: string): scope is `channel:${string}` => scope.startsWith("channel:");

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

/** A strict ISO 8601 date (`2026-12-17`) or date-time with a zone (`2026-12-17T08:00:00Z`). */
export function isIsoDate(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = ISO.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return false;
  if (m[4] !== undefined && (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6] ?? 0) > 59)) return false;
  // A date-time needs a zone; a bare local time would compare differently on every machine.
  return m[4] === undefined || /(?:Z|[+-]\d{2}:\d{2})$/.test(v);
}
const isIso = isIsoDate;

/** `public`, `user:<email>`, `group:memory:<group>`, `group:<source>:<id>` or `channel:<room id>`. */
export function isAudienceToken(v: unknown): v is string {
  if (v === "public") return true;
  if (typeof v !== "string") return false;
  if (v.startsWith("all:")) {
    // An all-of token: a JSON list of two or more other tokens, all of which a reader must hold.
    let parts: unknown;
    try {
      parts = JSON.parse(v.slice(4));
    } catch {
      return false;
    }
    return (
      Array.isArray(parts) &&
      parts.length >= 2 &&
      parts.every((p) => typeof p === "string" && !p.startsWith("all:") && isAudienceToken(p))
    );
  }
  if (v.startsWith("channel:")) return CHANNEL.test(v);
  if (v.startsWith("user:")) return /^[^\s@]+@[^\s@]+$/.test(v.slice(5));
  const m = /^group:([a-z0-9][a-z0-9_-]*):(\S+)$/.exec(v);
  if (!m) return false;
  return m[1] === "memory" ? NAME.test(m[2] as string) : true;
}

/** A note's owner: `user:<email>` or `group:memory:<group>`. */
export function isOwner(v: unknown): v is string {
  return isAudienceToken(v) && (v.startsWith("user:") || v.startsWith("group:memory:"));
}

const KNOWN_KEYS = new Set([
  "id",
  "title",
  "scope",
  "audience",
  "owner",
  "sources",
  "entity",
  "tags",
  "valid_from",
  "invalid_at",
  "superseded_by",
  "status",
  "pinned",
  "checked_at",
  "created_by",
  "version",
  "origin",
  "in_channels",
]);
const SOURCE_KEYS = new Set(["uri", "cited_at", "excerpt", "untrusted", "audience", "seen"]);
const isTokenList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isAudienceToken);
const isStringList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0);

/** Checks a front-matter object and returns a note, or throws one error naming every bad field. */
export function noteFromFrontMatter(fm: Record<string, unknown>, body: string, where = "note"): Note {
  const bad: string[] = [];
  const req = (key: string, ok: boolean, what: string) => {
    if (!ok) bad.push(`${key} (${fm[key] === undefined ? "missing" : what})`);
  };
  req("id", typeof fm.id === "string" && fm.id.length > 0, "must be a non-empty string");
  req("title", typeof fm.title === "string" && fm.title.length > 0, "must be a non-empty string");
  req("scope", isScope(fm.scope), "must be personal, company, department:<name> or channel:<id>");
  for (const key of Object.keys(fm))
    if (!KNOWN_KEYS.has(key)) bad.push(`${key} (isn't a note field; check the spelling or remove it)`);
  req(
    "audience",
    isTokenList(fm.audience) && fm.audience.length > 0,
    "must be a non-empty list of tokens: public, user:<email>, group:memory:<group>, group:<source>:<id> or channel:<id>",
  );
  req("owner", isOwner(fm.owner), "must be user:<email> or group:memory:<group>");
  req("valid_from", isIso(fm.valid_from), "must be an ISO date");
  req("status", STATUSES.includes(fm.status as NoteStatus), `must be one of ${STATUSES.join(", ")}`);
  req(
    "created_by",
    typeof fm.created_by === "string" && fm.created_by.length > 0,
    "must be a non-empty string",
  );
  req(
    "version",
    Number.isSafeInteger(fm.version) && (fm.version as number) >= 1,
    "must be a whole number ≥ 1",
  );
  const opt = (key: string, ok: (v: unknown) => boolean, what: string) => {
    if (fm[key] !== undefined && !ok(fm[key])) bad.push(`${key} (${what})`);
  };
  opt("entity", (v) => typeof v === "string" && v.length > 0, "must be a non-empty string");
  opt("tags", isStringList, "must be a list of strings");
  opt("invalid_at", isIso, "must be an ISO date");
  opt("superseded_by", (v) => typeof v === "string" && v.length > 0, "must be a note id");
  opt("pinned", (v) => typeof v === "boolean", "must be true or false");
  opt(
    "in_channels",
    (v) => typeof v === "boolean" && (v === false || fm.scope === "personal"),
    "must be true or false, and true only on a personal note",
  );
  opt("checked_at", isIso, "must be an ISO date");
  opt(
    "origin",
    (v) => v === "unknown" || (isTokenList(v) && v.length > 0),
    'must be a list of tokens or "unknown"',
  );

  const sources: SourceRef[] = [];
  if (!Array.isArray(fm.sources)) {
    bad.push(`sources (${fm.sources === undefined ? "missing" : "must be a list"})`);
  } else {
    fm.sources.forEach((raw, i) => {
      const at = `sources[${i}]`;
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        bad.push(`${at} (must be { uri, cited_at })`);
        return;
      }
      const s = raw as Record<string, unknown>;
      for (const key of Object.keys(s))
        if (!SOURCE_KEYS.has(key))
          bad.push(`${at}.${key} (isn't a source field; check the spelling or remove it)`);
      if (typeof s.uri !== "string" || s.uri.length === 0) bad.push(`${at}.uri (must be a non-empty string)`);
      if (!isIso(s.cited_at)) bad.push(`${at}.cited_at (must be an ISO date)`);
      if (s.excerpt !== undefined && typeof s.excerpt !== "string")
        bad.push(`${at}.excerpt (must be a string)`);
      if (s.untrusted !== undefined && typeof s.untrusted !== "boolean")
        bad.push(`${at}.untrusted (must be true or false)`);
      if (s.audience !== undefined && s.audience !== "unknown" && !isTokenList(s.audience))
        bad.push(`${at}.audience (must be a list of tokens or "unknown")`);
      if (s.seen !== undefined && typeof s.seen !== "string") bad.push(`${at}.seen (must be a string)`);
      const ref: SourceRef = { uri: s.uri as string, citedAt: s.cited_at as string };
      if (s.excerpt !== undefined) ref.excerpt = s.excerpt as string;
      if (s.untrusted !== undefined) ref.untrusted = s.untrusted as boolean;
      if (s.audience !== undefined) ref.audience = s.audience as SourceRef["audience"] & {};
      if (s.seen !== undefined) ref.seen = s.seen as string;
      sources.push(ref);
    });
  }
  if (bad.length > 0) {
    throw new OpenMemoryError(
      "invalid_note",
      `${where} has invalid front matter: ${bad.join("; ")}. Fix these fields and save it again.`,
      bad.map((b) => b.split(" ")[0] as string),
    );
  }
  const note: Note = {
    id: fm.id as string,
    title: fm.title as string,
    scope: fm.scope as Scope,
    audience: fm.audience as string[],
    owner: fm.owner as string,
    sources,
    tags: (fm.tags as string[] | undefined) ?? [],
    validFrom: fm.valid_from as string,
    status: fm.status as NoteStatus,
    pinned: (fm.pinned as boolean | undefined) ?? false,
    createdBy: fm.created_by as string,
    version: fm.version as number,
    body,
  };
  if (fm.entity !== undefined) note.entity = fm.entity as string;
  if (fm.invalid_at !== undefined) note.invalidAt = fm.invalid_at as string;
  if (fm.superseded_by !== undefined) note.supersededBy = fm.superseded_by as string;
  if (fm.checked_at !== undefined) note.checkedAt = fm.checked_at as string;
  if (fm.in_channels === true) note.inChannels = true;
  if (fm.origin !== undefined) note.origin = fm.origin as Note["origin"] & {};
  return note;
}

/** The note's front matter as a plain object, in canonical key order. */
export function frontMatterOf(note: Note): Record<string, unknown> {
  const fm: Record<string, unknown> = {
    id: note.id,
    title: note.title,
    scope: note.scope,
    audience: note.audience,
    owner: note.owner,
    sources: note.sources.map((s) => {
      const o: Record<string, unknown> = { uri: s.uri, cited_at: s.citedAt };
      if (s.excerpt !== undefined) o.excerpt = s.excerpt;
      if (s.untrusted !== undefined) o.untrusted = s.untrusted;
      if (s.audience !== undefined) o.audience = s.audience;
      if (s.seen !== undefined) o.seen = s.seen;
      return o;
    }),
  };
  if (note.entity !== undefined) fm.entity = note.entity;
  fm.tags = note.tags;
  fm.valid_from = note.validFrom;
  if (note.invalidAt !== undefined) fm.invalid_at = note.invalidAt;
  if (note.supersededBy !== undefined) fm.superseded_by = note.supersededBy;
  fm.status = note.status;
  fm.pinned = note.pinned;
  if (note.inChannels) fm.in_channels = true;
  if (note.checkedAt !== undefined) fm.checked_at = note.checkedAt;
  fm.created_by = note.createdBy;
  fm.version = note.version;
  if (note.origin !== undefined) fm.origin = note.origin;
  return fm;
}

const FENCE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/** Parses a markdown note with YAML front matter. Throws `OpenMemoryError` naming every bad field. */
export function parseNote(input: string, where = "note"): Note {
  // Editors on Windows may add a byte-order mark; it isn't part of the note.
  const text = input.startsWith("\uFEFF") ? input.slice(1) : input;
  const match = FENCE.exec(text);
  if (!match) {
    throw new OpenMemoryError(
      "invalid_note",
      `${where} has no front matter. Start the file with a --- line, the YAML fields, and another --- line.`,
      ["front_matter"],
    );
  }
  let fm: unknown;
  try {
    fm = parseYaml(match[1] as string);
  } catch (error) {
    throw new OpenMemoryError(
      "invalid_note",
      `${where} has front matter that isn't valid YAML (${(error as Error).message.split("\n")[0]}). Fix the YAML and save it again.`,
      ["front_matter"],
    );
  }
  if (fm === null || typeof fm !== "object" || Array.isArray(fm)) {
    throw new OpenMemoryError("invalid_note", `${where} front matter must be a YAML mapping of fields.`, [
      "front_matter",
    ]);
  }
  return noteFromFrontMatter(fm as Record<string, unknown>, text.slice(match[0].length), where);
}

/** Writes a note as markdown with canonical front matter. `parseNote(serializeNote(n))` equals `n`. */
export function serializeNote(note: Note): string {
  const fm = frontMatterOf(note);
  // Refuse to write a file that parseNote would then reject.
  noteFromFrontMatter(fm, note.body, `note ${JSON.stringify(note.id)}`);
  const yaml = stringifyYaml(fm, { lineWidth: 0 });
  return `---\n${yaml}---\n${note.body}`;
}
