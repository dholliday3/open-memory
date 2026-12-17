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
