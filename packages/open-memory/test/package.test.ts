import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

describe("the open-memory package", () => {
  it("builds every subpath's dist file from a source file of the same name", () => {
    const pkg = JSON.parse(readFileSync(`${root}/package.json`, "utf8"));
    for (const [subpath, target] of Object.entries<Record<string, string>>(pkg.exports)) {
      if (subpath === "./_internal/*") continue;
      const name = subpath === "." ? "index" : subpath.slice(2);
      expect(target).toEqual({
        "@dholliday3/open-memory-source": `./src/${name}.ts`,
        types: `./dist/${name}.d.ts`,
        default: `./dist/${name}.js`,
      });
      expect(existsSync(`${root}/src/${name}.ts`)).toBe(true);
    }
    expect(Object.keys(pkg.exports)).toEqual([".", "./files", "./pg", "./quarry", "./_internal/*"]);
    expect(pkg.bin).toEqual({ "open-memory": "./dist/bin.js" });
  });

  it("serves the README's example from one package: a note written in a DM stays personal", async () => {
    const { openMemory, fromRoom, isRefusal } = await import("@dholliday3/open-memory");
    const { files, checkFiles } = await import("@dholliday3/open-memory/files");
    const { postgres, migrate, migrateDatabase } = await import("@dholliday3/open-memory/pg");
    const { pushNotes } = await import("@dholliday3/open-memory/quarry");
    for (const fn of [isRefusal, checkFiles, postgres, migrate, migrateDatabase, pushNotes]) {
      expect(fn).toBeTypeOf("function");
    }

    const dir = await mkdtemp(join(tmpdir(), "om-package-test-"));
    const ana = { id: "U-ana", email: "ana@acme.test", kind: "user" as const };
    const bob = { id: "U-bob", email: "bob@acme.test", kind: "user" as const };
    const memory = openMemory({
      storage: files({ dir }),
      groups: () => ["everyone"],
      audience: fromRoom({ known: (uri) => (uri.startsWith("doc:public/") ? ["public"] : undefined) }),
    });
    const r = await memory.write({
      principal: ana,
      room: { kind: "dm", principal: ana },
      title: "Summary first",
      body: "Ana wants the summary before the detail.",
      scope: "company",
      sources: [{ uri: "doc:public/style-guide" }],
    });
    expect(r.written && r.note.scope).toBe("personal");
    expect(r.written && r.narrowedFrom).toBe("company");
    const forAna = await memory.recall({
      principal: ana,
      room: { kind: "dm", principal: ana },
      query: "summary",
    });
    const forBob = await memory.recall({
      principal: bob,
      room: { kind: "dm", principal: bob },
      query: "summary",
    });
    expect(forAna.notes.map((n) => n.note.title)).toEqual(["Summary first"]);
    expect(forBob.notes).toEqual([]);
    expect((await checkFiles(dir)).problems).toEqual([]);
  });
});
