import type { Note, Proposal, Storage } from "@dholliday3/open-memory-core";
import { describe, expect, it } from "vitest";

/** A valid note for the suite; override any field. */
export function sampleNote(over: Partial<Note> = {}): Note {
  return {
    id: "pricing-floor-a1b2c3",
    title: "Pro floor price",
    scope: "personal",
    audience: ["user:ana@acme.test"],
    owner: "user:ana@acme.test",
    sources: [
      { uri: "doc:pricing-v1", citedAt: "2026-03-01T10:00:00.000Z", audience: ["group:memory:sales"] },
    ],
    tags: ["pricing"],
    validFrom: "2026-03-01T10:00:00.000Z",
    status: "approved",
    pinned: false,
    createdBy: "user:ana@acme.test",
    version: 1,
    origin: ["public", "user:guest@partner.test"],
    body: "The Pro plan's floor price is $40.\n\n---\n\nA line that looks like front matter, kept as text.\n",
    ...over,
  };
}

export function sampleProposal(over: Partial<Proposal> = {}): Proposal {
  return {
    id: "prop-1",
    noteId: "pricing-floor-a1b2c3",
    targetScope: "department:sales",
    proposedBy: "agent:triage-bot",
    proposedFor: "user:ana@acme.test",
    proposedAt: "2026-03-01T10:00:00.000Z",
    noteVersion: 2,
    ...over,
  };
}

export interface ConformanceOptions {
  /**
   * For a storage that keeps data beyond the process: a second storage over the same data as `s`, as a
   * new process would open it. Turns on the tests that reopen data and race two instances.
   */
  reopen?: (s: Storage) => Promise<Storage> | Storage;
}

/**
 * The contract every `Storage` must meet. Call it from a test file with a factory that returns a fresh,
 * empty storage each time.
 */
export function storageConformance(
  name: string,
  make: () => Promise<Storage> | Storage,
  options: ConformanceOptions = {},
): void {
  const { reopen } = options;
  describe(`storage conformance: ${name}`, () => {
    it.skipIf(!reopen)("keeps everything when opened again", async () => {
      const s = await make();
      const n = sampleNote();
      await s.create(n);
      await s.update({ ...n, body: "v2", version: 2 }, 1);
      await s.createProposal(sampleProposal());
      await s.appendLog({ at: "2026-03-01T10:00:00.000Z", principal: "user:ana@acme.test", action: "write" });
      await s.putOperation("op-1", "done");
      const again = await (reopen as NonNullable<typeof reopen>)(s);
      expect(await again.get(n.id)).toEqual({ ...n, body: "v2", version: 2 });
      expect((await again.versions(n.id)).map((v) => v.version)).toEqual([1]);
      expect((await again.listProposals()).map((p) => p.id)).toEqual([sampleProposal().id]);
      expect(await again.readLog()).toHaveLength(1);
      expect(await again.getOperation("op-1")).toBe("done");
    });

    it.skipIf(!reopen)("lets exactly one of two instances' racing updates win", async () => {
      const a = await make();
      const b = await (reopen as NonNullable<typeof reopen>)(a);
      const n = sampleNote();
      await a.create(n);
      const results = await Promise.all([
        a.update({ ...n, body: "A", version: 2 }, 1),
        b.update({ ...n, body: "B", version: 2 }, 1),
        a.update({ ...n, body: "C", version: 2 }, 1),
        b.update({ ...n, body: "D", version: 2 }, 1),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await b.get(n.id))?.version).toBe(2);
      expect((await a.versions(n.id)).map((v) => v.version)).toEqual([1]);
    });

    it("creates, gets and lists notes, returning equal copies", async () => {
      const s = await make();
      const n = sampleNote();
      await s.create(n);
      expect(await s.get(n.id)).toEqual(n);
      expect(await s.list()).toEqual([n]);
      const got = (await s.get(n.id)) as Note;
      got.title = "changed";
      got.audience.push("public");
      expect(await s.get(n.id)).toEqual(n);
      expect(await s.get("nope")).toBeUndefined();
    });

    it("refuses a second note with the same id", async () => {
      const s = await make();
      await s.create(sampleNote());
      await expect(s.create(sampleNote({ title: "Other" }))).rejects.toThrow();
      expect((await s.get(sampleNote().id))?.title).toBe("Pro floor price");
    });

    it("keeps every field, including optional ones and odd text", async () => {
      const s = await make();
      const n = sampleNote({
        id: "full-note-1",
        scope: "company",
        audience: ["public"],
        title: 'Quotes "and" colons: yes # not a comment',
        entity: "acme",
        invalidAt: "2027-01-01T00:00:00.000Z",
        supersededBy: "next-note-1",
        status: "stale",
        pinned: true,
        checkedAt: "2026-04-01T00:00:00.000Z",
        origin: "unknown",
        tags: [],
        sources: [
          {
            uri: "conversation:channel:c1/m1",
            citedAt: "2026-03-01T10:00:00.000Z",
            excerpt: "said: ---",
            untrusted: true,
            audience: ["user:ana@acme.test", "user:ben@acme.test"],
          },
        ],
        body: "Ünïcödé, emoji 🎉, and\r\nWindows line endings.\n",
      });
      await s.create(n);
      expect(await s.get(n.id)).toEqual(n);
    });

    it("keeps a channel's note, and the owner's permission to use a personal one in channels", async () => {
      const s = await make();
      const scope = "channel:slack:T0ACME:C0DEALS" as const;
      const there = sampleNote({ id: "deal", title: "Deal", scope, audience: [scope] });
      const mine = sampleNote({ id: "mine", title: "Mine", inChannels: true });
      await s.create(there);
      await s.create(mine);
      expect(await s.get("deal")).toEqual(there);
      expect(await s.get("mine")).toEqual(mine);
      const { inChannels: _, ...back } = mine;
      await s.update({ ...back, version: 2 }, 1);
      expect(await s.get("mine")).toEqual({ ...back, version: 2 });
      expect(await s.versions("mine")).toEqual([mine]);
      if (!s.search) return;
      const hits = await s.search({ text: "deal", readers: [[scope]], limit: 5 });
      expect(hits.map((h) => h.id)).toEqual(["deal"]);
      expect(await s.search({ text: "deal", readers: [[scope], ["public"]], limit: 5 })).toEqual([]);
    });

    it("updates only from the expected version, and keeps earlier versions oldest first", async () => {
      const s = await make();
      const v1 = sampleNote();
      await s.create(v1);
      const v2 = { ...v1, body: "Floor is $45.", version: 2 };
      expect(await s.update(v2, 1)).toBe(true);
      expect(await s.update({ ...v1, body: "lost", version: 2 }, 1)).toBe(false);
      const v3 = { ...v2, body: "Floor is $50.", version: 3 };
      expect(await s.update(v3, 2)).toBe(true);
      expect(await s.get(v1.id)).toEqual(v3);
      expect((await s.versions(v1.id)).map((n) => n.body)).toEqual([v1.body, v2.body]);
      expect(await s.update(sampleNote({ id: "missing-1" }), 1)).toBe(false);
      expect(await s.versions("missing-1")).toEqual([]);
    });

    it("lets exactly one of two racing updates win", async () => {
      const s = await make();
      const n = sampleNote();
      await s.create(n);
      const results = await Promise.all([
        s.update({ ...n, body: "A", version: 2 }, 1),
        s.update({ ...n, body: "B", version: 2 }, 1),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await s.get(n.id))?.version).toBe(2);
    });

    it("moves a note between scopes on update", async () => {
      const s = await make();
      const n = sampleNote();
      await s.create(n);
      const moved = { ...n, scope: "company" as const, audience: ["public"], version: 2 };
      expect(await s.update(moved, 1)).toBe(true);
      expect(await s.get(n.id)).toEqual(moved);
      expect(await s.list()).toHaveLength(1);
    });

    it("deletes a note with its versions", async () => {
      const s = await make();
      const n = sampleNote();
      await s.create(n);
      await s.update({ ...n, version: 2, body: "v2" }, 1);
      await s.delete(n.id);
      expect(await s.get(n.id)).toBeUndefined();
      expect(await s.list()).toEqual([]);
      expect(await s.versions(n.id)).toEqual([]);
      await s.delete(n.id);
      await s.create(sampleNote({ body: "again" }));
      expect((await s.get(n.id))?.body).toBe("again");
    });

    it("keeps proposals", async () => {
      const s = await make();
      const p = sampleProposal();
      await s.createProposal(p);
      await expect(s.createProposal(p)).rejects.toThrow();
      expect(await s.getProposal("prop-1")).toEqual(p);
      const decided = {
        ...p,
        decision: "approve" as const,
        decidedBy: "user:lead@acme.test",
        decidedAt: p.proposedAt,
      };
      await s.updateProposal(decided);
      expect(await s.listProposals()).toEqual([decided]);
      expect(await s.getProposal("nope")).toBeUndefined();
    });

    it("appends to the log in order", async () => {
      const s = await make();
      const a = {
        at: "2026-03-01T10:00:00.000Z",
        principal: "user:ana@acme.test",
        action: "write" as const,
        noteId: "n1",
        detail: { scope: "company", narrowed: true, count: 2 },
      };
      const b = { at: "2026-03-01T10:01:00.000Z", principal: "system:lint", action: "lint" as const };
      await s.appendLog(a);
      await s.appendLog(b);
      expect(await s.readLog()).toEqual([a, b]);
    });

    it("keeps operation results by key", async () => {
      const s = await make();
      expect(await s.getOperation("k1")).toBeUndefined();
      await s.putOperation("k1", '{"id":"n1"}');
      await s.putOperation("user:a|op|x/../y", "2");
      expect(await s.getOperation("k1")).toBe('{"id":"n1"}');
      expect(await s.getOperation("user:a|op|x/../y")).toBe("2");
    });

    it("adds one note for an operation key, even when two calls with it overlap", async () => {
      const a = await make();
      const b = reopen ? await reopen(a) : a;
      const tries = [a, b, a, b].map((s, i) =>
        s.create(sampleNote({ id: `try-${i}` }), { key: "op", result: `try-${i}` }),
      );
      const added = (await Promise.all(tries)).indexOf(true);
      expect(await Promise.all(tries)).toEqual(tries.map((_, i) => i === added));
      expect((await a.list()).map((n) => n.id)).toEqual([`try-${added}`]);
      expect(await b.getOperation("op")).toBe(`try-${added}`);
    });

    it("searches only what every reader can read, up to the limit", async () => {
      const s = await make();
      if (!s.search) return;
      await s.create(sampleNote());
      await s.create(
        sampleNote({
          id: "open-1",
          scope: "company",
          audience: ["public"],
          title: "Floor plan",
          body: "The floor plan.",
        }),
      );
      const ana = ["user:ana@acme.test", "public"];
      const ben = ["user:ben@acme.test", "public"];
      expect((await s.search({ text: "floor", readers: [ana], limit: 10 })).map((h) => h.id).sort()).toEqual(
        ["open-1", "pricing-floor-a1b2c3"].sort(),
      );
      expect((await s.search({ text: "floor", readers: [ana, ben], limit: 10 })).map((h) => h.id)).toEqual([
        "open-1",
      ]);
      expect(await s.search({ text: "floor", readers: [ana], limit: 1 })).toHaveLength(1);
    });

    it("finds words joined by punctuation: paths, hosts, emails, dates", async () => {
      const s = await make();
      if (!s.search) return;
      const joined = {
        path: ["Billing/Invoices", "invoices"],
        host: ["status.acme.com", "acme"],
        email: ["billing@stripe.com", "stripe"],
        url: ["see https://docs.acme.test/refund-policy?tab=eu", "policy"],
        name: ["set MAX_RETRIES=3", "retries"],
        date: ["2026-03-14", "14"],
        markup: ["use the <Checkout> component", "checkout"],
      };
      for (const [id, [body]] of Object.entries(joined))
        await s.create(sampleNote({ id, title: `Note ${id}x`, tags: [], body: body as string }));
      const readers = [["user:ana@acme.test"]];
      for (const [id, [, text]] of Object.entries(joined))
        expect((await s.search({ text: text as string, readers, limit: 10 })).map((h) => h.id)).toContain(id);
    });

    it("matches audience tokens as canRead does", async () => {
      const s = await make();
      if (!s.search) return;
      const note = (id: string, audience: string[]) =>
        sampleNote({ id, scope: "company", audience, title: `Floor ${id}`, body: "Floor." });
      await s.create(note("group", ["group:slack:C0Fin"]));
      await s.create(note("everyone", ["group:memory:everyone"]));
      await s.create(note("user", ["user:Ana@Acme.test"]));
      const ids = async (readers: string[][]) =>
        (await s.search?.({ text: "floor", readers, limit: 10 }))?.map((h) => h.id).sort();
      // Group names are compared exactly; user emails ignore case; everyone is public.
      expect(await ids([["group:slack:c0fin"]])).toEqual([]);
      expect(await ids([["group:slack:C0Fin"]])).toEqual(["group"]);
      expect(await ids([["public"]])).toEqual(["everyone"]);
      expect(await ids([["user:ana@acme.test"]])).toEqual(["user"]);
    });

    it("finds a note with an all-of token only for readers who hold every part", async () => {
      const s = await make();
      if (!s.search) return;
      await s.create(
        sampleNote({
          id: "both",
          audience: ['all:["group:memory:sales","user:Ben@Acme.test"]', "user:ana@acme.test"],
          title: "Floor both",
          body: "Floor.",
        }),
      );
      // Malformed all-of tokens are read by nobody, and don't break the search for anyone else.
      await s.create(sampleNote({ id: "open", scope: "company", audience: ["public"], title: "Floor open" }));
      const ids = async (readers: string[][]) =>
        (await s.search?.({ text: "floor", readers, limit: 10 }))?.map((h) => h.id).sort();
      const ben = ["user:ben@acme.test", "public", "group:memory:sales"];
      expect(await ids([ben])).toEqual(["both", "open"]);
      // Ben after leaving Sales, and Sales without Ben, hold only one part.
      expect(await ids([["user:ben@acme.test", "public"]])).toEqual(["open"]);
      expect(await ids([["user:cy@acme.test", "public", "group:memory:sales"]])).toEqual(["open"]);
      // The writer still reads it; a second reader narrows the search to what both can read.
      expect(await ids([["user:ana@acme.test", "public"]])).toEqual(["both", "open"]);
      expect(await ids([["user:ana@acme.test", "public"], ben])).toEqual(["both", "open"]);
      expect(
        await ids([
          ["user:ana@acme.test", "public"],
          ["user:ben@acme.test", "public"],
        ]),
      ).toEqual(["open"]);
    });
  });
}
