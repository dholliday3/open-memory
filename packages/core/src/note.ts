import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { OpenMemoryError } from "./errors.js";
import type { Note, NoteStatus, Scope, SourceRef } from "./types.js";

const STATUSES: readonly NoteStatus[] = ["draft", "proposed", "approved", "stale", "archived"];
const NAME = /^[a-z0-9][a-z0-9_-]*$/;

export function isScope(value: unknown): value is Scope {
  if (value === "personal" || value === "company") return true;
  return typeof value === "string" && value.startsWith("department:") && NAME.test(value.slice(11));
}

export function departmentOf(scope: Scope): string | undefined {
  return scope.startsWith("department:") ? scope.slice(11) : undefined;
}

const isIso = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && !Number.isNaN(Date.parse(v));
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
  req("scope", isScope(fm.scope), "must be personal, company or department:<name>");
  req("audience", isStringList(fm.audience) && fm.audience.length > 0, "must be a non-empty list of tokens");
  req("owner", typeof fm.owner === "string" && fm.owner.length > 0, "must be a non-empty string");
  req("valid_from", isIso(fm.valid_from), "must be an ISO date");
  req("status", STATUSES.includes(fm.status as NoteStatus), `must be one of ${STATUSES.join(", ")}`);
  req(
    "created_by",
    typeof fm.created_by === "string" && fm.created_by.length > 0,
    "must be a non-empty string",
  );
  req("version", Number.isInteger(fm.version) && (fm.version as number) >= 1, "must be a whole number ≥ 1");
  const opt = (key: string, ok: (v: unknown) => boolean, what: string) => {
    if (fm[key] !== undefined && !ok(fm[key])) bad.push(`${key} (${what})`);
  };
  opt("entity", (v) => typeof v === "string" && v.length > 0, "must be a non-empty string");
  opt("tags", isStringList, "must be a list of strings");
  opt("invalid_at", isIso, "must be an ISO date");
  opt("superseded_by", (v) => typeof v === "string" && v.length > 0, "must be a note id");
  opt("pinned", (v) => typeof v === "boolean", "must be true or false");
  opt("checked_at", isIso, "must be an ISO date");

  const sources: SourceRef[] = [];
  if (!Array.isArray(fm.sources)) {
    bad.push(`sources (${fm.sources === undefined ? "missing" : "must be a list"})`);
  } else {
    fm.sources.forEach((raw, i) => {
      const s = (raw ?? {}) as Record<string, unknown>;
      const at = `sources[${i}]`;
      if (typeof s.uri !== "string" || s.uri.length === 0) bad.push(`${at}.uri (must be a non-empty string)`);
      if (!isIso(s.cited_at)) bad.push(`${at}.cited_at (must be an ISO date)`);
      if (s.excerpt !== undefined && typeof s.excerpt !== "string")
        bad.push(`${at}.excerpt (must be a string)`);
      if (s.untrusted !== undefined && typeof s.untrusted !== "boolean")
        bad.push(`${at}.untrusted (must be true or false)`);
      if (s.audience !== undefined && s.audience !== "unknown" && !isStringList(s.audience))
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
  if (note.checkedAt !== undefined) fm.checked_at = note.checkedAt;
  fm.created_by = note.createdBy;
  fm.version = note.version;
  return fm;
}

const FENCE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/** Parses a markdown note with YAML front matter. Throws `OpenMemoryError` naming every bad field. */
export function parseNote(text: string, where = "note"): Note {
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
  const yaml = stringifyYaml(frontMatterOf(note), { lineWidth: 0 });
  return `---\n${yaml}---\n${note.body}`;
}
