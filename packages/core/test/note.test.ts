import { describe, expect, it } from "vitest";
import { type Note, OpenMemoryError, parseNote, serializeNote } from "../src/index.js";

const note: Note = {
  id: "summary-first-a1b2c3",
  title: "Sam wants the summary first",
  scope: "company",
  audience: ["public"],
  owner: "user:sam@acme.test",
  sources: [
    {
      uri: "slack:C0123/p1700000000000100",
      citedAt: "2026-12-16T10:00:00.000Z",
      excerpt: "Please lead with the summary: it's what I read.",
      audience: ["public"],
    },
    {
      uri: "doc:style-guide",
      citedAt: "2026-12-16T10:01:00.000Z",
      untrusted: true,
      audience: "unknown",
      seen: "v3",
    },
  ],
  entity: "sam",
  tags: ["preference", "writing"],
  validFrom: "2026-12-16T10:00:00.000Z",
  invalidAt: "2026-12-20T00:00:00.000Z",
  supersededBy: "summary-first-v2-d4e5f6",
  status: "approved",
  pinned: true,
  checkedAt: "2026-12-17T00:00:00.000Z",
  createdBy: "user:ana@acme.test",
  version: 3,
  body: "Sam reads the summary and decides from it.\n\n- Lead with the result.\n- Then the reasons: `--- not a fence`\n",
};

describe("note format", () => {
  it("round-trips through parse and serialize unchanged, body and front matter both", () => {
    const text = serializeNote(note);
    expect(parseNote(text)).toEqual(note);
    expect(serializeNote(parseNote(text))).toBe(text);
  });

  it("round-trips a minimal note with an empty body and no sources", () => {
    const minimal: Note = {
      id: "x-000000",
      title: "x",
      scope: "personal",
      audience: ["user:a@acme.test"],
      owner: "user:a@acme.test",
      sources: [],
      tags: [],
      validFrom: "2026-01-01T00:00:00.000Z",
      status: "draft",
      pinned: false,
      createdBy: "user:a@acme.test",
      version: 1,
      body: "",
    };
    expect(parseNote(serializeNote(minimal))).toEqual(minimal);
  });

  it("reads a hand-written file with CRLF line endings and a department scope", () => {
    const text = [
      "---",
      "id: floor-price",
      "title: Pro floor price",
      "scope: department:sales",
      "audience: [group:memory:dept-sales]",
      "owner: group:memory:sales-leads",
      "sources: []",
      "valid_from: 2026-03-01",
      "status: approved",
      "created_by: user:ana@acme.test",
      "version: 1",
      "---",
      "Floor price is $40.",
    ].join("\r\n");
    const parsed = parseNote(text);
    expect(parsed.scope).toBe("department:sales");
    expect(parsed.body).toBe("Floor price is $40.");
    expect(parsed.tags).toEqual([]);
    expect(parsed.pinned).toBe(false);
  });

  it("names every bad field in invalid front matter", () => {
    const text = serializeNote(note)
      .replace("scope: company", "scope: everywhere")
      .replace("status: approved", "status: maybe")
      .replace(/sources:\n(?: {2}.*\n| {4}.*\n)*/, "");
    const error = (() => {
      try {
        parseNote(text, "company/summary-first.md");
      } catch (e) {
        return e;
      }
    })();
    expect(error).toBeInstanceOf(OpenMemoryError);
    const e = error as OpenMemoryError;
    expect(e.code).toBe("invalid_note");
    expect(e.fields.sort()).toEqual(["scope", "sources", "status"]);
    expect(e.message).toContain("company/summary-first.md");
    expect(e.message).toContain("sources (missing)");
  });

  it("refuses a file with no front matter, or front matter that isn't YAML", () => {
    expect(() => parseNote("just text")).toThrow(/no front matter/);
    expect(() => parseNote("---\nid: [unclosed\n---\n")).toThrow(/isn't valid YAML/);
  });

  it("names misspelled fields instead of dropping them on the next save", () => {
    const text = serializeNote(note).replace("superseded_by:", "superseeded_by:");
    expect(() => parseNote(text)).toThrow(/superseeded_by \(isn't a note field/);
  });

  it("takes only strict ISO dates, so dates compare the same everywhere", () => {
    for (const bad of ["1", "2026", "hello 2020", "12/31/2026", "2026-02-30", "2026-12-17T08:00:00"]) {
      const text = serializeNote(note).replace(/valid_from: .*/, `valid_from: "${bad}"`);
      expect(() => parseNote(text), bad).toThrow(/valid_from \(must be an ISO date\)/);
    }
    for (const good of ["2026-12-17", "2026-12-17T08:00Z", "2026-12-17T08:00:00.123-08:00"]) {
      const text = serializeNote(note).replace(/valid_from: .*/, `valid_from: "${good}"`);
      expect(parseNote(text).validFrom).toBe(good);
    }
  });

  it("takes only real audience tokens and owners", () => {
    const text = serializeNote(note)
      .replace("audience:\n  - public", "audience:\n  - everyone\n  - group:x")
      .replace("owner: user:sam@acme.test", "owner: public");
    expect(() => parseNote(text)).toThrow(/audience \(must be a non-empty list of tokens.*owner \(must be/);
  });

  it("won't write a note it couldn't read back", () => {
    expect(() => serializeNote({ ...note, title: "" })).toThrow(/title/);
    expect(() => serializeNote({ ...note, version: 1.5 })).toThrow(/version/);
  });

  it("ignores a byte-order mark at the start of the file", () => {
    expect(parseNote(`\uFEFF${serializeNote(note)}`)).toEqual(note);
  });
});
