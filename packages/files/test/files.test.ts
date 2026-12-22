import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type Note, openMemory, serializeNote } from "@dholliday3/open-memory-core";
import { describe, expect, it } from "vitest";
import { sampleNote } from "../../../testing/conformance/src/storage.js";
import { formatResult, loadScenarios, runScenario } from "../../bench/src/index.js";
import { checkFiles, files } from "../src/index.js";
import { FolderLock } from "../src/lock.js";

const git = promisify(execFile);
const temp = () => mkdtemp(join(tmpdir(), "om-files-test-"));
const read = (dir: string, path: string) => readFile(join(dir, path), "utf8");

const ana = { id: "ana", email: "ana@acme.test", kind: "user" as const };
const anaDm = { kind: "dm" as const, principal: ana };

describe("files: layout", () => {
  it("keeps notes by scope with a generated index per folder, left out of the notes", async () => {
    const dir = await temp();
    const s = files({ dir });
    await s.create(sampleNote());
    await s.create(
      sampleNote({ id: "open-1", scope: "company", audience: ["public"], title: "Office hours" }),
    );
    await s.create(
      sampleNote({
        id: "dept-1",
        scope: "department:sales",
        audience: ["group:memory:sales"],
        title: "Quota",
      }),
    );
    expect(await read(dir, "personal/ana@acme.test/pricing-floor-a1b2c3.md")).toBe(
      serializeNote(sampleNote()),
    );
    expect(await read(dir, "company/index.md")).toContain("- [Office hours](open-1.md)");
    expect(await read(dir, "departments/sales/index.md")).toContain("- [Quota](dept-1.md)");
    expect(await read(dir, "personal/ana@acme.test/index.md")).toContain("(pricing-floor-a1b2c3.md)");
    expect((await s.list()).map((n) => n.id).sort()).toEqual(["dept-1", "open-1", "pricing-floor-a1b2c3"]);
  });

  it("drops a note from the index once it's archived", async () => {
    const dir = await temp();
    const s = files({ dir });
    const n = sampleNote({ id: "open-1", scope: "company", audience: ["public"], title: "Office hours" });
    await s.create(n);
    await s.create(sampleNote({ id: "open-2", scope: "company", audience: ["public"], title: "Parking" }));
    await s.update({ ...n, status: "archived", version: 2 }, 1);
    const index = await read(dir, "company/index.md");
    expect(index).not.toContain("Office hours");
    expect(index).toContain("Parking");
  });

  it("refuses ids that aren't plain file names", async () => {
    const dir = await temp();
    const s = files({ dir });
    for (const id of ["../escape", "a/b", ".hidden", "", "x".repeat(200)])
      await expect(s.create(sampleNote({ id }))).rejects.toThrow(/file name/);
    expect(await s.get("../../etc/passwd")).toBeUndefined();
    expect(await s.update(sampleNote({ id: "../x" }), 1)).toBe(false);
    expect(await readdir(dir)).not.toContain("escape.md");
  });

  it("survives a restart: notes, versions, log and operations", async () => {
    const dir = await temp();
    const a = files({ dir });
    const n = sampleNote();
    await a.create(n);
    await a.update({ ...n, body: "v2", version: 2 }, 1);
    await a.appendLog({ at: "2026-03-01T10:00:00.000Z", principal: "user:ana@acme.test", action: "write" });
    await a.putOperation("k", "r");
    const b = files({ dir });
    expect((await b.get(n.id))?.body).toBe("v2");
    expect((await b.versions(n.id)).map((v) => v.version)).toEqual([1]);
    expect(await b.readLog()).toHaveLength(1);
    expect(await b.getOperation("k")).toBe("r");
  });

  it("lets one of two storages on the same folder win a racing update", async () => {
    const dir = await temp();
    const a = files({ dir });
    const b = files({ dir });
    const n = sampleNote();
    await a.create(n);
    const won = await Promise.all([
      a.update({ ...n, body: "A", version: 2 }, 1),
      b.update({ ...n, body: "B", version: 2 }, 1),
    ]);
    expect(won.filter(Boolean)).toHaveLength(1);
  });
});

describe("files: people editing files", () => {
  it("picks up a person's edit on the next read as a new version", async () => {
    const dir = await temp();
    const s = files({ dir });
    const n = sampleNote();
    await s.create(n);
    const path = join(dir, "personal/ana@acme.test", `${n.id}.md`);
    await writeFile(path, (await readFile(path, "utf8")).replace("$40", "$42"));
    const got = (await s.get(n.id)) as Note;
    expect(got.body).toContain("$42");
    expect(got.version).toBe(2);
    expect((await s.versions(n.id)).map((v) => v.body)).toEqual([n.body]);
    // The person's file is left as they saved it.
    expect(await readFile(path, "utf8")).toContain("$42");
    const log = await s.readLog();
    expect(log.at(-1)).toMatchObject({
      principal: "system:files",
      action: "edit",
      noteId: n.id,
      detail: { by: "hand" },
    });
    // A later write from the library builds on the person's version.
    expect(await s.update({ ...got, body: "v3", version: 3 }, 1)).toBe(false);
    expect(await s.update({ ...got, body: "v3", version: 3 }, 2)).toBe(true);
  });

  it("adopts a note a person added, and forgets one a person removed", async () => {
    const dir = await temp();
    const s = files({ dir });
    const added = sampleNote({ id: "by-hand-1", scope: "company", audience: ["public"], title: "Hand made" });
    await mkdir(join(dir, "company"), { recursive: true });
    await writeFile(join(dir, "company/by-hand-1.md"), serializeNote(added));
    expect(await s.get("by-hand-1")).toEqual(added);
    expect(await read(dir, "company/index.md")).toContain("Hand made");
    await rm(join(dir, "company/by-hand-1.md"));
    expect(await s.get("by-hand-1")).toBeUndefined();
    expect((await s.readLog()).map((e) => e.action)).toEqual(["import", "forget"]);
  });

  it("leaves out a file whose front matter was broken by hand, and reports it", async () => {
    const dir = await temp();
    const warnings: unknown[] = [];
    const s = files({ dir, logger: { warn: (m, f) => warnings.push([m, f]) } });
    const n = sampleNote();
    await s.create(n);
    await s.create(sampleNote({ id: "ok-1", scope: "company", audience: ["public"] }));
    const path = join(dir, "personal/ana@acme.test", `${n.id}.md`);
    const good = await readFile(path, "utf8");
    await writeFile(path, good.replace("scope: personal", "scope: [personal"));
    expect(await s.get(n.id)).toBeUndefined();
    expect((await s.list()).map((x) => x.id)).toEqual(["ok-1"]);
    expect(await s.problems()).toEqual([
      { path: `personal/ana@acme.test/${n.id}.md`, message: expect.stringContaining("isn't valid YAML") },
    ]);
    const check = await checkFiles(dir);
    expect(check.notes).toBe(1);
    expect(check.problems).toHaveLength(1);
    await s.list();
    expect(warnings).toHaveLength(1);
    // It can't be overwritten or reused while broken, and fixing it brings it back.
    expect(await s.update({ ...n, version: 2 }, 1)).toBe(false);
    await expect(s.create(n)).rejects.toThrow(/already exists/);
    await writeFile(path, good);
    expect((await s.get(n.id))?.body).toBe(n.body);
  });

  it("reports a note in the wrong folder, an id that doesn't match its file, and a repeated id", async () => {
    const dir = await temp();
    await mkdir(join(dir, "company"), { recursive: true });
    await mkdir(join(dir, "personal/ben@acme.test"), { recursive: true });
    await writeFile(join(dir, "company/pricing-floor-a1b2c3.md"), serializeNote(sampleNote()));
    await writeFile(
      join(dir, "company/other-name.md"),
      serializeNote(sampleNote({ id: "x-1", scope: "company", audience: ["public"] })),
    );
    const twin = sampleNote({ id: "twin-1", scope: "company", audience: ["public"] });
    await writeFile(join(dir, "company/twin-1.md"), serializeNote(twin));
    await writeFile(
      join(dir, "personal/ben@acme.test/twin-1.md"),
      serializeNote({
        ...twin,
        scope: "personal",
        owner: "user:ben@acme.test",
        audience: ["user:ben@acme.test"],
      }),
    );
    const { problems, notes } = await checkFiles(dir);
    expect(notes).toBe(0);
    const messages = problems.map((p) => `${p.path}: ${p.message}`).join("\n");
    expect(messages).toContain(
      "company/pricing-floor-a1b2c3.md: a personal note owned by user:ana@acme.test belongs at personal/ana@acme.test/",
    );
    expect(messages).toContain("company/other-name.md: its id is x-1");
    expect(messages).toContain(
      "company/twin-1.md: the id twin-1 is also used by personal/ben@acme.test/twin-1.md",
    );
    expect(await files({ dir }).list()).toEqual([]);
  });
});

describe("files: git", () => {
  it("commits each logged change in its own repository, never the lock or people's cached profiles", async () => {
    const dir = await temp();
    await writeFile(join(dir, ".gitignore"), "notes-draft/\n");
    const storage = files({ dir, git: true });
    const profiles = ["open-memory:cache:slack-users", "eve@vendor.test"] as const;
    await storage.putOperation(...profiles);
    const memory = openMemory({
      storage,
      tier: "small",
      groups: () => ["everyone"],
    });
    const r = await memory.write({
      principal: ana,
      room: anaDm,
      title: "Standup",
      body: "Standup is at 9:30.",
    });
    if (!r.written) throw new Error("not written");
    await memory.forget({ principal: ana, noteId: r.note.id });
    const { stdout } = await git("git", ["log", "--format=%s"], { cwd: dir });
    expect(stdout).toContain("open-memory: write");
    expect(stdout).toContain("open-memory: forget");
    const { stdout: tree } = await git("git", ["ls-files"], { cwd: dir });
    expect(tree).not.toContain(`${r.note.id}.md`);
    expect(tree).not.toMatch(/lock|tmp/);
    const { stdout: history } = await git("git", ["log", "-p"], { cwd: dir });
    expect(history).not.toContain(profiles[1]);
    expect(await files({ dir }).getOperation(profiles[0])).toBe(profiles[1]);
    expect(await read(dir, ".gitignore")).toContain("notes-draft/");
    const { stdout: dirty } = await git("git", ["status", "--porcelain"], { cwd: dir });
    expect(dirty.trim()).toBe("");
  });

  it("commits nothing into an app's repository unless told to, and then only the memory folder", async () => {
    const repo = await temp();
    await git("git", ["init", "-q"], { cwd: repo });
    await writeFile(join(repo, "app.ts"), "export {};\n");
    await git("git", ["add", "app.ts"], { cwd: repo });
    const dir = join(repo, "memory");
    const warnings: string[] = [];
    const quiet = files({ dir, git: true, logger: { warn: (m) => warnings.push(m) } });
    await quiet.create(sampleNote());
    await quiet.appendLog({
      at: "2026-03-01T10:00:00.000Z",
      principal: "user:ana@acme.test",
      action: "write",
    });
    await expect(git("git", ["log"], { cwd: repo })).rejects.toThrow();
    expect(warnings.join()).toContain("inside another git repository");

    const shared = files({ dir, git: { sharedRepo: true } });
    await shared.appendLog({
      at: "2026-03-01T10:00:00.000Z",
      principal: "user:ana@acme.test",
      action: "write",
    });
    const { stdout } = await git("git", ["log", "--name-only", "--format=%s"], { cwd: repo });
    expect(stdout).toContain("memory/personal/ana@acme.test/pricing-floor-a1b2c3.md");
    expect(stdout).not.toContain("app.ts");
    const { stdout: staged } = await git("git", ["diff", "--cached", "--name-only"], { cwd: repo });
    expect(staged.trim()).toBe("app.ts");
  });

  it("starts a repository when the folder isn't in one", async () => {
    const dir = await temp();
    const s = files({ dir, git: true });
    await s.create(sampleNote());
    await s.appendLog({ at: "2026-03-01T10:00:00.000Z", principal: "user:ana@acme.test", action: "write" });
    const { stdout } = await git("git", ["log", "--oneline"], { cwd: dir });
    expect(stdout.trim().split("\n")).toHaveLength(1);
  });
});

describe("files: edge cases", () => {
  it("refuses the id index and ids that differ only in case", async () => {
    const dir = await temp();
    const s = files({ dir });
    await expect(
      s.create(sampleNote({ id: "index", scope: "company", audience: ["public"] })),
    ).rejects.toThrow(/file name/);
    await expect(
      s.create(sampleNote({ id: "Index", scope: "company", audience: ["public"] })),
    ).rejects.toThrow(/file name/);
    await s.create(sampleNote({ id: "foo", scope: "company", audience: ["public"] }));
    await expect(s.create(sampleNote({ id: "Foo", scope: "company", audience: ["public"] }))).rejects.toThrow(
      /already exists/,
    );
  });

  it("sees another process's same-size write even when the file's time didn't move", async () => {
    const dir = await temp();
    const a = files({ dir });
    const b = files({ dir });
    const n = sampleNote({ id: "deal-1", scope: "company", audience: ["group:memory:sales"] });
    await a.create(n);
    await a.get(n.id);
    const path = join(dir, "company/deal-1.md");
    const before = await stat(path);
    expect(await b.update({ ...n, audience: ["group:memory:legal"], version: 2 }, 1)).toBe(true);
    await utimes(path, before.atime, before.mtime);
    expect((await a.get(n.id))?.audience).toEqual(["group:memory:legal"]);
    expect(await read(dir, "company/deal-1.md")).toContain("group:memory:legal");
  });

  it("keeps a note and its history when its file is renamed, and brings it back when renamed back", async () => {
    const dir = await temp();
    const s = files({ dir });
    const n = sampleNote({ id: "n-1", scope: "company", audience: ["public"] });
    await s.create(n);
    await s.update({ ...n, body: "v2", version: 2 }, 1);
    await rename(join(dir, "company/n-1.md"), join(dir, "company/n-1-old.md"));
    expect(await s.get("n-1")).toBeUndefined();
    expect((await s.problems()).map((p) => p.path)).toEqual(["company/n-1-old.md"]);
    await rename(join(dir, "company/n-1-old.md"), join(dir, "company/n-1.md"));
    expect((await s.get("n-1"))?.version).toBe(2);
    expect((await s.versions("n-1")).map((v) => v.version)).toEqual([1]);
    expect((await s.readLog()).map((e) => e.action)).not.toContain("forget");
  });

  it("reports a linked folder without following it, and keeps the notes that were in it", async () => {
    const dir = await temp();
    const s = files({ dir });
    await s.create(sampleNote({ id: "q-1", scope: "department:sales", audience: ["group:memory:sales"] }));
    const elsewhere = await temp();
    await rename(join(dir, "departments/sales"), join(elsewhere, "sales"));
    await symlink(join(elsewhere, "sales"), join(dir, "departments/sales"));
    expect(await s.get("q-1")).toBeUndefined();
    expect(await s.problems()).toEqual([
      { path: "departments/sales", message: "is a symbolic link; links aren't followed" },
    ]);
    await rm(join(dir, "departments/sales"));
    await rename(join(elsewhere, "sales"), join(dir, "departments/sales"));
    expect((await s.get("q-1"))?.id).toBe("q-1");
  });

  it("won't create a note over a file a person left broken", async () => {
    const dir = await temp();
    const s = files({ dir });
    await mkdir(join(dir, "company"), { recursive: true });
    await writeFile(join(dir, "company/draft-1.md"), "half written, no front matter yet\n");
    await expect(
      s.create(sampleNote({ id: "draft-1", scope: "company", audience: ["public"] })),
    ).rejects.toThrow(/already exists/);
    expect(await read(dir, "company/draft-1.md")).toBe("half written, no front matter yet\n");
  });

  it("reports markdown files outside the note folders", async () => {
    const dir = await temp();
    await mkdir(join(dir, "departments/sales/sub"), { recursive: true });
    await mkdir(join(dir, "company"), { recursive: true });
    await mkdir(join(dir, "personal"), { recursive: true });
    for (const f of ["departments/sales/sub/x.md", "company/y.MD", "stray.md", "personal/loose.md", "log.md"])
      await writeFile(join(dir, f), "x\n");
    const { problems } = await checkFiles(dir);
    expect(problems.map((p) => p.path).sort()).toEqual([
      "company/y.MD",
      "departments/sales/sub/x.md",
      "personal/loose.md",
      "stray.md",
    ]);
  });

  it("fails a check of a folder that's missing or isn't a memory folder", async () => {
    const missing = await checkFiles(join(await temp(), "nope"));
    expect(missing.problems[0]?.message).toContain("can't be read");
    const other = await temp();
    await writeFile(join(other, "README.md"), "hi\n");
    expect((await checkFiles(other)).problems[0]?.message).toContain("doesn't look like a memory folder");
  });
});

describe("files: lock", () => {
  it("keeps the lock through a write longer than the stale time, and never lets two hold it", async () => {
    const file = join(await temp(), "lock");
    const a = new FolderLock(file, { staleMs: 60, waitMs: 5_000 });
    const b = new FolderLock(file, { staleMs: 60, waitMs: 5_000 });
    let inside = 0;
    let most = 0;
    const work = (lock: FolderLock) =>
      lock.run(async () => {
        inside++;
        most = Math.max(most, inside);
        await new Promise((r) => setTimeout(r, 250));
        inside--;
      });
    await Promise.all([work(a), work(b), work(a), work(b)]);
    expect(most).toBe(1);
  });

  it("takes over a lock left by a crashed process", async () => {
    const file = join(await temp(), "lock");
    await writeFile(file, "dead-process\n");
    const old = new Date(Date.now() - 60_000);
    await utimes(file, old, old);
    const lock = new FolderLock(file, { staleMs: 1_000, waitMs: 2_000 });
    expect(await lock.run(async () => "ran")).toBe("ran");
    await expect(stat(file)).rejects.toThrow();
  });
});

describe("files: whole scenarios", async () => {
  const scenarios = await loadScenarios(new URL("../../bench/scenarios", import.meta.url).pathname);
  for (const { scenario } of scenarios)
    it(scenario.id, async () => {
      const result = await runScenario(scenario, { storage: files({ dir: await temp() }) });
      expect(formatResult(result)).toBe(
        `PASS ${scenario.id}${result.skipped.map((s) => `\n  skipped ${s}`).join("")}`,
      );
    });
});
