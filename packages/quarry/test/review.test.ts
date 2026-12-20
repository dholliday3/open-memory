import { fromRoom, memoryStorage, openMemory, type Principal, type Room } from "@dholliday3/open-memory-core";
import { describe, expect, it } from "vitest";
import { pushNotes, QuarryError, quarryAudience, quarryChanges, quarryClient } from "../src/index.js";
import { fakeQuarry } from "./fake-quarry.js";

// Regressions from the M7 review: each of these leaked a note or lost a change before it was fixed.

const ana: Principal = { id: "U-ana", email: "ana@acme.test", kind: "user" };
const dm = (p: Principal): Room => ({ kind: "dm", principal: p });
const allHands: Room = {
  kind: "channel",
  id: "C-all",
  visibility: "public",
  members: [{ principal: ana, kind: "member" }],
};

function quarry() {
  const q = fakeQuarry();
  const client = quarryClient({
    url: "https://quarry.test",
    token: q.serviceToken,
    connectorToken: q.connectorToken,
    fetch: q.fetch,
  });
  return { q, client };
}

describe("pushNotes keeps Quarry's groups in step", () => {
  it("empties a group:memory: group in Quarry once nobody is in it", async () => {
    const { q, client } = quarry();
    const options = {
      departments: ["legal"],
      tier: "team" as const,
      grants: { "notes.edit:dept:legal": ["everyone"] },
      audience: fromRoom({ known: () => ["public"] }),
    };
    const storage = memoryStorage();
    const before = {
      "U-ana": { email: "ana@acme.test", groups: ["dept-legal"] },
      "U-bob": { email: "bob@acme.test", groups: ["dept-legal"] },
    };
    const memory = openMemory({ storage, people: before, ...options });
    const r = await memory.write({
      principal: ana,
      room: allHands,
      title: "Settlement terms",
      body: "Settlement is 2M.",
      scope: "department:legal",
      sources: [{ uri: "doc:handbook" }],
    });
    if (!r.written) throw new Error("not written");
    expect(r.note.audience).toEqual(["group:memory:dept-legal"]);
    await pushNotes(memory, client, { sourceId: q.memorySourceId, people: before }).sync();
    expect(
      (await client.search({ query: "settlement", limit: 10, sources: ["memory"] }, "bob@acme.test")).length,
    ).toBe(1);

    // The department is dissolved and the app restarts with the new people.
    const after = {
      "U-ana": { email: "ana@acme.test", groups: [] as string[] },
      "U-bob": { email: "bob@acme.test", groups: [] as string[] },
    };
    const memory2 = openMemory({ storage, people: after, ...options });
    await pushNotes(memory2, client, { sourceId: q.memorySourceId, people: after }).sync();
    expect([...(q.groups.get("group:memory:dept-legal") ?? [])]).toEqual([]);
    expect(
      await client.search({ query: "settlement", limit: 10, sources: ["memory"] }, "bob@acme.test"),
    ).toEqual([]);
  });

  it("pushes a change again after a failed push", async () => {
    const { q, client } = quarry();
    const people = { "U-ana": { email: "ana@acme.test", groups: [] } };
    const memory = openMemory({ storage: memoryStorage(), people });
    const pusher = pushNotes(memory, client, { sourceId: q.memorySourceId, people });
    q.state.down = true;
    await memory.write({ principal: ana, room: dm(ana), title: "Hotel", body: "Ana stays at the Marriott." });
    await pusher.flush();
    expect([...q.docs.values()].filter((d) => d.source === "memory")).toEqual([]);
    q.state.down = false;
    await memory.write({ principal: ana, room: dm(ana), title: "Flight", body: "Ana flies on the 9th." });
    await pusher.flush();
    const titles = [...q.docs.values()]
      .filter((d) => d.source === "memory")
      .map((d) => d.title)
      .sort();
    expect(titles).toEqual(["Flight", "Hotel"]);
  });
});

describe("quarryAudience with companyDomains", () => {
  it("refuses to start when a company member is outside the domains", () => {
    const { client } = quarry();
    const people = {
      "U-ana": { email: "ana@acme.test", groups: [] },
      "U-dana": { email: "dana@contractor.test", groups: [] },
    };
    expect(() => quarryAudience(client, { companyDomains: ["acme.test"], people })).toThrow(QuarryError);
    expect(() => quarryAudience(client, { companyDomains: ["acme.test"] })).toThrow(QuarryError);
    expect(() =>
      quarryAudience(client, { companyDomains: ["acme.test", "contractor.test"], people }),
    ).not.toThrow();
  });
});

describe("quarryChanges refuses an answer it can't read", () => {
  const answer = (body: unknown) => {
    const client = quarryClient({
      url: "https://quarry.test",
      token: "t",
      fetch: async () => new Response(JSON.stringify(body), { status: 200 }),
    });
    return quarryChanges(client).changes("c1");
  };

  it("throws, so the feed keeps its place, rather than skipping the change", async () => {
    await expect(
      answer({ changes: [{ url: "https://drive.test/plan", version: "v2" }], cursor: "c2" }),
    ).rejects.toThrow();
    await expect(
      answer({ changes: [{ uri: "https://drive.test/plan", version: 2 }], cursor: "c2" }),
    ).rejects.toThrow();
    await expect(
      answer({ changes: [{ uri: "https://drive.test/plan", updated_at: "yesterday" }], cursor: "c2" }),
    ).rejects.toThrow();
    await expect(answer({ changes: [], cursor: "" })).rejects.toThrow();
  });

  it("reads a well-formed answer", async () => {
    const page = await answer({
      changes: [{ uri: "https://drive.test/plan", version: "v2", updated_at: 1797494400 }],
      cursor: "c2",
      more: false,
    });
    expect(page.changes).toEqual([
      { uri: "https://drive.test/plan", version: "v2", at: "2026-12-17T08:00:00.000Z" },
    ]);
    expect(page.cursor).toBe("c2");
  });
});
