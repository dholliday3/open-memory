import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { departmentOf, isChannelScope, type Note, parseNote } from "@dholliday3/open-memory-core";

/** The folder open-memory keeps its own state in, beside the notes. */
export const STATE_DIR = ".open-memory";

/**
 * Ids become file names, so only plain names are allowed: no path separators, no leading dot, no `..`.
 * `slugId`, the default, always qualifies.
 */
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const isFileId = (id: unknown): id is string =>
  typeof id === "string" && ID.test(id) && id.toLowerCase() !== "index";

/**
 * Ids that differ only in case would share a file on macOS and Windows, so they're treated as one id.
 */
export const idKey = (id: string) => id.toLowerCase();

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
  // Named for people; the note's own scope says which channel it is.
  if (isChannelScope(note.scope))
    return `channels/${
      note.scope
        .slice("channel:".length)
        .replace(/[^A-Za-z0-9_-]+/g, "-")
        .replace(/^-+/, "")
        .slice(0, 100) || "channel"
    }`;
  const email = note.owner.startsWith("user:") ? note.owner.slice(5).toLowerCase() : "";
  if (!EMAIL.test(email))
    throw new Error(`A personal note needs a user owner, got ${JSON.stringify(note.owner)}.`);
  return `personal/${email}`;
}

export const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Parsed files by path, reused only while the file's content hash is the same. Every file is read on
 * every scan: timestamps can't be trusted to change (coarse clocks, network drives).
 */
export type ScanCache = Map<string, CacheEntry>;

export interface FileProblem {
  /** Relative to the memory folder. */
  path: string;
  message: string;
  /** The note id the file claims, when it could be read that far. */
  id?: string;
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
  hash: string;
  result: ScannedFile | FileProblem;
}

/**
 * Reads every note file under `company/`, `departments/<name>/`, `channels/<id>/` and `personal/<email>/`. A file that
 * can't be a note (broken front matter, an id that doesn't match its name, a scope that doesn't match its
 * folder, or an id used twice) is reported as a problem and left out: it never reaches recall. So is
 * anything that can't be read, any symbolic link, and any markdown file outside those folders.
 */
export async function scan(dir: string, cache?: ScanCache): Promise<Scan> {
  const files: ScannedFile[] = [];
  const problems: FileProblem[] = [];
  const { folders, problems: layoutProblems } = await walk(dir);
  problems.push(...layoutProblems);
  for (const { folder, names } of folders) {
    for (const name of names) {
      const path = `${folder}/${name}`;
      let text: string;
      try {
        text = await readFile(join(dir, folder, name), "utf8");
      } catch (error) {
        problems.push({ path, message: `can't be read (${(error as Error).message})` });
        continue;
      }
      const hash = hashOf(text);
      const cached = cache?.get(path);
      let result: ScannedFile | FileProblem;
      if (cached && cached.hash === hash) result = cached.result;
      else {
        result = readOne(path, text, hash);
        cache?.set(path, { hash, result });
      }
      if ("note" in result) files.push(result);
      else problems.push(result);
    }
  }
  // An id used by two files is ambiguous: neither is trusted.
  const byId = new Map<string, ScannedFile[]>();
  for (const f of files) byId.set(idKey(f.note.id), [...(byId.get(idKey(f.note.id)) ?? []), f]);
  const unique: ScannedFile[] = [];
  for (const list of byId.values()) {
    if (list.length === 1) unique.push(list[0] as ScannedFile);
    else
      for (const f of list)
        problems.push({
          path: f.path,
          id: f.note.id,
          message: `the id ${f.note.id} is also used by ${list
            .filter((o) => o !== f)
            .map((o) => o.path)
            .join(", ")}`,
        });
  }
  return { files: unique, problems };
}

function readOne(path: string, text: string, hash: string): ScannedFile | FileProblem {
  let note: Note;
  try {
    note = parseNote(text, path);
  } catch (error) {
    return { path, message: (error as Error).message };
  }
  const id = typeof note.id === "string" ? note.id : undefined;
  const base = path.slice(path.lastIndexOf("/") + 1, -3);
  if (note.id !== base)
    return { path, id, message: `its id is ${note.id}, but the file is named ${base}.md` };
  if (!isFileId(note.id))
    return { path, id, message: `its id ${JSON.stringify(note.id)} can't be a file name` };
  let expected: string;
  try {
    expected = notePath(note);
  } catch (error) {
    return { path, id, message: (error as Error).message };
  }
  if (expected !== path)
    return { path, id, message: `a ${note.scope} note owned by ${note.owner} belongs at ${expected}` };
  return { path, text, hash, note };
}

/** Files that may sit at the top of the memory folder. */
const TOP_FILES = new Set(["log.md", "README.md", ".gitignore"]);
const SKIP_DIRS = new Set([STATE_DIR, ".git"]);

interface Walk {
  folders: { folder: string; names: string[] }[];
  problems: FileProblem[];
}

/** Finds the note folders and the note files in them, and reports anything out of place. */
async function walk(dir: string): Promise<Walk> {
  const folders: Walk["folders"] = [];
  const problems: FileProblem[] = [];
  const list = async (path: string): Promise<Dirent[] | undefined> => {
    try {
      return await readdir(join(dir, path), { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      problems.push({ path: path || ".", message: `can't be read (${(error as Error).message})` });
      return undefined;
    }
  };
  const isMd = (name: string) => name.toLowerCase().endsWith(".md");
  /** Everything below `path` that isn't a note folder: report markdown files and links. */
  const stray = async (path: string, why: string) => {
    const entries = await list(path);
    for (const e of entries ?? []) {
      const p = `${path}/${e.name}`;
      if (e.isSymbolicLink())
        problems.push({ path: p, message: "is a symbolic link; links aren't followed" });
      else if (e.isDirectory()) await stray(p, why);
      else if (isMd(e.name)) problems.push({ path: p, message: why });
    }
  };
  const noteFolder = async (folder: string) => {
    const entries = await list(folder);
    if (!entries) return;
    const names: string[] = [];
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = `${folder}/${e.name}`;
      if (e.isSymbolicLink())
        problems.push({ path: p, message: "is a symbolic link; links aren't followed" });
      else if (e.isDirectory()) await stray(p, `isn't read: notes go directly in ${folder}/`);
      else if (e.name === "index.md") continue;
      else if (e.name.endsWith(".md")) {
        if (e.isFile()) names.push(e.name);
        else problems.push({ path: p, message: "isn't a regular file" });
      } else if (isMd(e.name)) problems.push({ path: p, message: "isn't read: note files end in .md" });
    }
    folders.push({ folder, names });
  };

  const top = await list("");
  for (const e of top ?? []) {
    if (SKIP_DIRS.has(e.name)) continue;
    if (e.isSymbolicLink()) {
      problems.push({ path: e.name, message: "is a symbolic link; links aren't followed" });
      continue;
    }
    if (e.isDirectory()) {
      if (e.name === "company") await noteFolder("company");
      else if (e.name === "departments" || e.name === "channels" || e.name === "personal") {
        for (const sub of (await list(e.name)) ?? []) {
          const p = `${e.name}/${sub.name}`;
          if (sub.isSymbolicLink())
            problems.push({ path: p, message: "is a symbolic link; links aren't followed" });
          else if (sub.isDirectory()) await noteFolder(p);
          else if (isMd(sub.name))
            problems.push({ path: p, message: `isn't read: notes go in ${e.name}/<name>/` });
        }
      } else
        await stray(
          e.name,
          "isn't read: notes go in company/, departments/<name>/, channels/<id>/ or personal/<email>/",
        );
    } else if (isMd(e.name) && !TOP_FILES.has(e.name))
      problems.push({
        path: e.name,
        message: "isn't read: notes go in company/, departments/<name>/, channels/<id>/ or personal/<email>/",
      });
  }
  return { folders, problems };
}
