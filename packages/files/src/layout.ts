import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { departmentOf, type Note, parseNote } from "@open-memory/core";

/** The folder open-memory keeps its own state in, beside the notes. */
export const STATE_DIR = ".open-memory";

/**
 * Ids become file names, so only plain names are allowed: no path separators, no leading dot, no `..`.
 * `slugId`, the default, always qualifies.
 */
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const isFileId = (id: unknown): id is string => typeof id === "string" && ID.test(id);

/** A personal folder is named by its owner's email. */
const EMAIL = /^[^\s/\\@]+@[^\s/\\@]+$/;

/** Where a note lives, relative to the memory folder, with `/` separators. */
export function notePath(note: Pick<Note, "id" | "scope" | "owner">): string {
  return `${folderOf(note)}/${note.id}.md`;
}

export function folderOf(note: Pick<Note, "scope" | "owner">): string {
  if (note.scope === "company") return "company";
  const dept = departmentOf(note.scope);
  if (dept) return `departments/${dept}`;
  const email = note.owner.startsWith("user:") ? note.owner.slice(5).toLowerCase() : "";
  if (!EMAIL.test(email))
    throw new Error(`A personal note needs a user owner, got ${JSON.stringify(note.owner)}.`);
  return `personal/${email}`;
}

export const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** Parsed files by path, reused while a file's size and modification time stay the same. */
export type ScanCache = Map<string, CacheEntry>;

export interface FileProblem {
  /** Relative to the memory folder. */
  path: string;
  message: string;
}

export interface ScannedFile {
  path: string;
  text: string;
  hash: string;
  note: Note;
}

export interface Scan {
  files: ScannedFile[];
  problems: FileProblem[];
}

export interface CacheEntry {
  mtimeMs: number;
  size: number;
  result: ScannedFile | FileProblem;
}

/**
 * Reads every note file under `company/`, `departments/<name>/` and `personal/<email>/`. A file that
 * can't be a note (broken front matter, an id that doesn't match its name, a scope that doesn't match its
 * folder, or an id used twice) is reported as a problem and left out: it never reaches recall.
 */
export async function scan(dir: string, cache?: ScanCache): Promise<Scan> {
  const files: ScannedFile[] = [];
  const problems: FileProblem[] = [];
  for (const folder of await noteFolders(dir)) {
    let names: string[];
    try {
      names = await readdir(join(dir, folder));
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (!name.endsWith(".md") || name === "index.md") continue;
      const path = `${folder}/${name}`;
      const full = join(dir, folder, name);
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(full);
      } catch {
        continue;
      }
      if (!info.isFile()) continue;
      const cached = cache?.get(path);
      let result: ScannedFile | FileProblem;
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) result = cached.result;
      else {
        result = await readOne(dir, path);
        cache?.set(path, { mtimeMs: info.mtimeMs, size: info.size, result });
      }
      if ("note" in result) files.push(result);
      else problems.push(result);
    }
  }
  // An id used by two files is ambiguous: neither is trusted.
  const byId = new Map<string, ScannedFile[]>();
  for (const f of files) byId.set(f.note.id, [...(byId.get(f.note.id) ?? []), f]);
  const unique: ScannedFile[] = [];
  for (const [id, list] of byId) {
    if (list.length === 1) unique.push(list[0] as ScannedFile);
    else
      for (const f of list)
        problems.push({
          path: f.path,
          message: `the id ${id} is also used by ${list
            .filter((o) => o !== f)
            .map((o) => o.path)
            .join(", ")}`,
        });
  }
  return { files: unique, problems };
}

async function readOne(dir: string, path: string): Promise<ScannedFile | FileProblem> {
  let text: string;
  try {
    text = await readFile(join(dir, path), "utf8");
  } catch (error) {
    return { path, message: `can't be read (${(error as Error).message})` };
  }
  let note: Note;
  try {
    note = parseNote(text, path);
  } catch (error) {
    return { path, message: (error as Error).message };
  }
  const base = path.slice(path.lastIndexOf("/") + 1, -3);
  if (note.id !== base) return { path, message: `its id is ${note.id}, but the file is named ${base}.md` };
  if (!isFileId(note.id)) return { path, message: `its id ${JSON.stringify(note.id)} can't be a file name` };
  let expected: string;
  try {
    expected = notePath(note);
  } catch (error) {
    return { path, message: (error as Error).message };
  }
  if (expected !== path)
    return { path, message: `a ${note.scope} note owned by ${note.owner} belongs at ${expected}` };
  return { path, text, hash: hashOf(text), note };
}

async function noteFolders(dir: string): Promise<string[]> {
  const out = ["company"];
  for (const parent of ["departments", "personal"]) {
    try {
      for (const e of await readdir(join(dir, parent), { withFileTypes: true }))
        if (e.isDirectory()) out.push(`${parent}/${e.name}`);
    } catch {
      // The folder doesn't exist yet.
    }
  }
  return out;
}

export const toPosix = (p: string) => p.split(sep).join("/");
export const rel = (dir: string, p: string) => toPosix(relative(dir, p));
