import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sampleNote } from "../../../testing/conformance/src/storage.js";
import { serializeNote } from "../../core/src/index.js";
import { main } from "../src/index.js";

const capture = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
};

describe("open-memory check", () => {
  it("passes a clean folder and fails one with a broken file, naming it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "om-cli-"));
    await mkdir(join(dir, "company"), { recursive: true });
    const n = sampleNote({ id: "ok-1", scope: "company", audience: ["public"] });
    await writeFile(join(dir, "company/ok-1.md"), serializeNote(n));
    let c = capture();
    expect(await main(["check", dir], c.io)).toBe(0);
    expect(c.out.join("\n")).toContain("1 note, 0 problems");

    await writeFile(join(dir, "company/broken-1.md"), "no front matter here\n");
    c = capture();
    expect(await main(["check", dir], c.io)).toBe(1);
    expect(c.err.join("\n")).toContain("company/broken-1.md: company/broken-1.md has no front matter");
    expect(c.out.join("\n")).toContain("1 note, 1 problem.");
  });

  it("explains its usage", async () => {
    const c = capture();
    expect(await main(["nope"], c.io)).toBe(2);
    expect(c.err.join("\n")).toContain('Unknown command "nope"');
  });
});

const databaseUrl = process.env.OPEN_MEMORY_TEST_DATABASE_URL;

describe("open-memory migrate", () => {
  it("needs DATABASE_URL and a well-formed schema flag", async () => {
    let c = capture();
    expect(await main(["migrate"], c.io, {})).toBe(2);
    expect(c.err.join("\n")).toContain("DATABASE_URL");
    c = capture();
    expect(await main(["migrate", "--schema"], c.io, {})).toBe(2);
  });

  it.skipIf(!databaseUrl)("creates the tables once, then reports them up to date", async () => {
    const schema = `om_cli_${Date.now().toString(36)}`;
    const env = { DATABASE_URL: databaseUrl };
    let c = capture();
    expect(await main(["migrate", "--schema", schema], c.io, env)).toBe(0);
    expect(c.out.join("\n")).toBe(`${schema}: applied migrations 1, 2, 3, 4, 5, 6.`);
    c = capture();
    expect(await main(["migrate", "--schema", schema], c.io, env)).toBe(0);
    expect(c.out.join("\n")).toBe(`${schema} is up to date.`);
    c = capture();
    expect(await main(["migrate", "--schema", "Bad-Name"], c.io, env)).toBe(1);
    expect(c.err.join("\n")).toContain("schema must be lowercase");
    const { pool } = await import("../../pg/test/helpers.js");
    const db = pool();
    await db.query(`drop schema "${schema}" cascade`);
  });
});

describe("open-memory lint", () => {
  const config = join(import.meta.dirname, "fixtures/lint.config.ts");

  it("runs lint with the config file's options, prints each finding and exits 1", async () => {
    const c = capture();
    expect(await main(["lint", "--config", config], c.io)).toBe(1);
    const out = c.out.join("\n");
    expect(out).toContain("user:ana@acme.test  stale  refunds");
    expect(out).toContain("doc:refunds, which changed");
    expect(out).toContain("user:ana@acme.test  orphans  loose");
    expect(out).toContain("2 findings; 1 marked stale; 0 archived. Skipped: contradictions.");
    const mod = await import(config);
    expect(mod.closed).toBe(true);
  });

  it("runs only the checks asked for, and prints JSON", async () => {
    const c = capture();
    expect(await main(["lint", "--config", config, "--check", "orphans", "--json"], c.io)).toBe(1);
    const result = JSON.parse(c.out.join("\n"));
    expect(result.findings.map((f: { check: string }) => f.check)).toEqual(["orphans"]);
    expect(result.markedStale).toEqual([]);
  });

  it("explains a missing config or a bad flag", async () => {
    let c = capture();
    expect(await main(["lint", "--config", "/nowhere/x.ts"], c.io)).toBe(2);
    expect(c.err.join("\n")).toContain("Config file /nowhere/x.ts not found.");
    c = capture();
    expect(await main(["lint", "--check", "spelling"], c.io)).toBe(2);
    expect(c.err.join("\n")).toContain("--check takes one of stale");
  });
});
