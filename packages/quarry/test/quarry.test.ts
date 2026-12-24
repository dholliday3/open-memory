import {
  isRefusal,
  memoryStorage,
  type Note,
  type OpenMemoryOptions,
  openMemory,
  type Principal,
  type Room,
  type RoomMember,
  type Storage,
  type WriteResult,
} from "@dholliday3/open-memory-core";
import { describe, expect, it, vi } from "vitest";
import {
  pushNotes,
  QuarryError,
  quarryAudience,
  quarryChanges,
  quarryClient,
  quarrySearch,
  quarrySources,
  quarryTokens,
} from "../src/index.js";
import { fakeQuarry } from "./fake-quarry.js";

const user = (name: string, domain = "acme.test"): Principal => ({
  id: `U-${name}`,
  email: `${name}@${domain}`,
  kind: "user",
});
const ana = user("ana");
const bob = user("bob");
const carol = user("carol");
const app: Principal = { id: "schedule", email: "lint@open-memory.invalid", kind: "app" };
const people = {
  "U-ana": { name: "Ana", email: "ana@acme.test", groups: ["admins"] },
  "U-bob": { name: "Bob", email: "bob@acme.test", groups: [] },
  "U-carol": { name: "Carol", email: "carol@acme.test", groups: [] },
};
const member = (p: Principal): RoomMember => ({ principal: p, kind: "member" });
const dm = (p: Principal): Room => ({ kind: "dm", principal: p });
const general: Room = {
  kind: "channel",
  id: "C-general",
  visibility: "public",
  members: [ana, bob, carol].map(member),
};
const deals: Room = {
  kind: "channel",
  id: "C-deals",
  visibility: "private",
  members: [ana, bob, carol].map(member),
};

const PLAN = "https://drive.test/plan";
const written = (r: WriteResult): Note => {
  if (!r.written) throw new Error("expected a write");
  return r.note;
};

let n = 0;
function setup(extra: Partial<OpenMemoryOptions> = {}, companyDomains?: string[]) {
  let now = new Date("2026-12-17T08:00:00.000Z");
  const clock = () => new Date(now);
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  const q = fakeQuarry({ now: () => Math.floor(now.getTime() / 1000) });
  const client = quarryClient({
    url: "https://quarry.test/",
    token: q.serviceToken,
    connectorToken: q.connectorToken,
    fetch: q.fetch,
  });
  const memory = openMemory({
    storage: memoryStorage(),
    people,
    audience: quarryAudience(client, companyDomains ? { companyDomains, people } : {}),
    tokens: quarryTokens(client, { now: () => now.getTime() }),
    changes: quarryChanges(client),
    sources: quarrySources(client),
    channelsOf: () => ["C-deals"],
    clock,
    ids: (title) => `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${++n}`,
    ...extra,
  });
  return { q, client, memory, advance };
}

const titles = async (memory: ReturnType<typeof setup>["memory"], who: Principal, query?: string) =>
  (await memory.recall({ principal: who, room: dm(who), ...(query ? { query } : {}) })).notes.map(
    (r) => r.note.title,
  );

describe("quarryAudience: a note inherits the audience of the Quarry documents it cites", () => {
  it("narrows a note to the people a cited document is shared with", async () => {
    const { q, memory } = setup();
    q.put(PLAN, ["user:Ana@acme.test", "user:bob@acme.test"]);
    const note = written(
      await memory.write({
        principal: ana,
        room: deals,
        title: "Launch plan",
        body: "We launch in March.",
        scope: "company",
        sources: [{ uri: PLAN }],
      }),
    );
    // Bob while he's in the channel it was written in; Ana wrote it.
    expect(note.audience.sort()).toEqual([
      'all:["channel:C-deals","user:bob@acme.test"]',
      "user:ana@acme.test",
    ]);
    expect(note.sources.find((s) => s.uri === PLAN)?.audience).toEqual([
      "user:ana@acme.test",
      "user:bob@acme.test",
    ]);
    expect(await titles(memory, bob)).toContain("Launch plan");
    expect(await titles(memory, carol)).not.toContain("Launch plan");
    // Quarry was asked as the writer, never as the service alone.
    expect(q.requests.find((r) => r.path === "/v1/lookup")?.principal).toBe("ana@acme.test");
  });

  it("lets people holding a Quarry group token read a note based on that group's document", async () => {
    const { q, memory, advance } = setup();
    q.groups.set("group:slack:C0ENG", new Set(["ana@acme.test", "bob@acme.test"]));
    q.put("slack://C0ENG/p1", ["group:slack:C0ENG"]);
    const note = written(
      await memory.write({
        principal: ana,
        room: deals,
        title: "Deploy freeze",
        body: "No deploys on Fridays.",
        scope: "company",
        sources: [{ uri: "slack://C0ENG/p1" }],
      }),
    );
    // Of the room's members, those who hold the group token when they read, Ana (who wrote it) included.
    expect(note.audience.sort()).toEqual([
      'all:["channel:C-deals","group:slack:C0ENG","public"]',
      'all:["group:slack:C0ENG","user:ana@acme.test"]',
    ]);
    expect(await titles(memory, bob)).toContain("Deploy freeze");
    expect(await titles(memory, carol)).not.toContain("Deploy freeze");
    // The group is checked at every read: Bob leaving #eng takes the note away from him.
    q.groups.set("group:slack:C0ENG", new Set(["ana@acme.test"]));
    advance(61_000); // past the token cache
    expect(await titles(memory, bob)).not.toContain("Deploy freeze");
    expect(await titles(memory, ana)).toContain("Deploy freeze");
    // The writer too.
    q.groups.set("group:slack:C0ENG", new Set());
    advance(61_000);
    expect(await titles(memory, ana)).not.toContain("Deploy freeze");
  });

  it("pushes only the plain tokens of a note, and removes one nobody could find in Quarry", async () => {
    const { q, client, memory } = setup();
    const pusher = pushNotes(memory, client, { sourceId: q.memorySourceId, people });
    await pusher.sync();
    const base = written(
      await memory.write({
        principal: ana,
        room: dm(ana),
        title: "Deploy freeze",
        body: "No deploys on Fridays.",
      }),
    );
    const bobWhileInEng = 'all:["group:slack:C0ENG","user:bob@acme.test"]';
    // Quarry's ACL is any-of, so Bob's all-of token can't go: Bob finds it through open-memory, not Quarry.
    await memory.config.storage.create({
      ...base,
      id: "mixed",
      audience: [bobWhileInEng, "user:ana@acme.test"],
    });
    await memory.config.storage.create({ ...base, id: "only-all-of", audience: [bobWhileInEng] });
    await pusher.sync();
    const inQuarry = (id: string) =>
      [...q.docs.values()].find((d) => d.source === "memory" && d.externalId === id);
    expect(inQuarry("mixed")?.acl).toEqual(["user:ana@acme.test"]);
    expect(inQuarry("only-all-of")).toBeUndefined();
    expect(inQuarry(base.id)).toBeDefined();
  });

  it("narrows to the writer when Quarry can't say who holds a group token", async () => {
    const { q, memory } = setup();
    q.groups.set("group:slack:C0ENG", new Set(["ana@acme.test", "bob@acme.test"]));
    q.put("slack://C0ENG/p1", ["group:slack:C0ENG"]);
    q.state.aclDown = true;
    const note = written(
      await memory.write({
        principal: ana,
        room: deals,
        title: "Deploy freeze",
        body: "No deploys on Fridays.",
        scope: "company",
        sources: [{ uri: "slack://C0ENG/p1" }],
      }),
    );
    // Ana, as of now; anyone else in the channel once Quarry says they hold the token.
    expect(note.audience.sort()).toEqual([
      'all:["channel:C-deals","group:slack:C0ENG","public"]',
      "user:ana@acme.test",
    ]);
    expect(await titles(memory, bob)).toEqual([]);
  });

  it("treats a company-domain document as company-wide only when the domain is configured", async () => {
    const plain = setup();
    plain.q.put(PLAN, ["domain:acme.test"]);
    const a = written(
      await plain.memory.write({
        principal: ana,
        room: general,
        title: "Holiday calendar",
        body: "Office closed Dec 24.",
        scope: "company",
        sources: [{ uri: PLAN }],
      }),
    );
    // Ana reads it through her own domain, as Quarry does; nobody else does.
    expect(a.audience).toEqual(['all:["domain:acme.test","user:ana@acme.test"]']);
    expect(await titles(plain.memory, bob)).not.toContain("Holiday calendar");

    const withDomain = setup({}, ["acme.test"]);
    withDomain.q.put(PLAN, ["domain:acme.test"]);
    const b = written(
      await withDomain.memory.write({
        principal: ana,
        room: general,
        title: "Holiday calendar",
        body: "Office closed Dec 24.",
        scope: "company",
        sources: [{ uri: PLAN }],
      }),
    );
    expect(b.scope).toBe("company");
    expect(b.audience).toEqual(["public"]);
  });

  it("keeps a note personal when the writer can't read the cited document in Quarry", async () => {
    const { q, memory } = setup();
    q.put(PLAN, ["user:bob@acme.test"]);
    const note = written(
      await memory.write({
        principal: ana,
        room: general,
        title: "Plan",
        body: "Plan.",
        scope: "company",
        sources: [{ uri: PLAN }],
      }),
    );
    expect(note.audience).toEqual(["user:ana@acme.test"]);
    expect(note.sources.find((s) => s.uri === PLAN)?.audience).toBe("unknown");
  });
});

describe("a Quarry outage", () => {
  it("keeps new notes personal and never guesses from the room", async () => {
    const { q, memory } = setup();
    q.put(PLAN, ["public"]);
    q.state.down = true;
    const r = await memory.write({
      principal: ana,
      room: general,
      title: "Pricing",
      body: "List price is $40.",
      scope: "company",
      sources: [{ uri: PLAN }],
    });
    const note = written(r);
    expect(r.written && r.narrowedFrom).toBe("company");
    expect(note.audience).toEqual(["user:ana@acme.test"]);
    expect(note.sources.find((s) => s.uri === PLAN)?.audience).toBe("unknown");
    expect(await titles(memory, bob)).not.toContain("Pricing");
  });

  it("treats a malformed answer like an outage", async () => {
    const { q, memory } = setup();
    q.put(PLAN, ["public"]);
    q.state.badLookup = true;
    const note = written(
      await memory.write({
        principal: ana,
        room: general,
        title: "Pricing",
        body: "List price is $40.",
        scope: "company",
        sources: [{ uri: PLAN }],
      }),
    );
    expect(note.audience).toEqual(["user:ana@acme.test"]);
  });

  it("still gives what was said in the room the room's audience, without asking Quarry", async () => {
    const { q, memory } = setup();
    q.state.down = true;
    const note = written(
      await memory.write({
        principal: ana,
        room: general,
        title: "Standup time",
        body: "Standup is at 9.",
        scope: "company",
        sources: [{ uri: "conversation:channel:C-general/m1" }],
      }),
    );
    expect(note.audience).toEqual(["public"]);
    expect(q.requests.filter((r) => r.path === "/v1/lookup")).toHaveLength(0);
  });
});

describe("quarryChanges: a Quarry change marks citing notes stale", () => {
  async function cited() {
    const s = setup();
    s.q.put(PLAN, ["user:ana@acme.test", "user:bob@acme.test"]);
    s.advance(60_000);
    const note = written(
      await s.memory.write({
        principal: ana,
        room: deals,
        title: "Launch plan",
        body: "We launch in March.",
        sources: [{ uri: PLAN }],
      }),
    );
    return { ...s, note };
  }

  it("marks a note stale within one poll after its document changes", async () => {
    const { q, memory, note, advance } = await cited();
    const first = await memory.pollChanges({ principal: app });
    expect(first.markedStale).toEqual([]);
    advance(60_000);
    q.put(PLAN, ["user:ana@acme.test", "user:bob@acme.test"], { text: "We launch in April." });
    const second = await memory.pollChanges({ principal: app });
    expect(second.markedStale).toEqual([note.id]);
    expect((await memory.config.storage.get(note.id))?.status).toBe("stale");
    expect(second.feed?.changes).toBe(1);
  });

  it("marks it stale even on the first poll when the change came after the note", async () => {
    const { q, memory, note, advance } = await cited();
    advance(60_000);
    q.put(PLAN, ["user:ana@acme.test"]);
    expect((await memory.pollChanges({ principal: app })).markedStale).toEqual([note.id]);
  });

  it("marks it stale when the document is deleted", async () => {
    const { q, memory, note } = await cited();
    q.remove(PLAN);
    expect((await memory.pollChanges({ principal: app })).markedStale).toEqual([note.id]);
  });

  it("keeps its place in the feed between polls", async () => {
    const { q, memory } = await cited();
    await memory.pollChanges({ principal: app });
    const asked = () => q.requests.filter((r) => r.path.startsWith("/v1/changes")).map((r) => r.path);
    await memory.pollChanges({ principal: app });
    expect(asked()).toEqual(["/v1/changes?limit=500", "/v1/changes?limit=500&cursor=1"]);
  });

  it("records the version Quarry held as the note cited the document", async () => {
    const { note } = await cited();
    expect(note.sources.find((s) => s.uri === PLAN)?.seen).toBe("v1");
  });

  it("marks a note stale for a new version Quarry dated no later than the citation", async () => {
    const { q, memory, note } = await cited();
    // Quarry's clock runs behind (or its whole seconds round down): the change carries an older time.
    q.put(PLAN, ["user:ana@acme.test", "user:bob@acme.test"], { updatedAt: 1 });
    expect((await memory.pollChanges({ principal: app })).markedStale).toEqual([note.id]);
  });

  it("starts again without a cursor when Quarry says the cursor expired", async () => {
    const { q, memory, note, advance } = await cited();
    await memory.pollChanges({ principal: app });
    advance(60_000);
    q.put("drive://other", ["public"]);
    q.put(PLAN, ["user:ana@acme.test"], { text: "We launch in April." });
    q.state.expiredBefore = 3;
    const result = await memory.pollChanges({ principal: app });
    expect(result.feed?.restarted).toBe(true);
    expect(result.feed?.error).toBeUndefined();
    expect(result.markedStale).toEqual([note.id]);
    const asked = q.requests.filter((r) => r.path.startsWith("/v1/changes")).map((r) => r.path);
    expect(asked.slice(-2)).toEqual(["/v1/changes?limit=500&cursor=1", "/v1/changes?limit=500"]);
    // The next poll goes on from the new place.
    await memory.pollChanges({ principal: app });
    expect(q.requests.filter((r) => r.path.startsWith("/v1/changes")).at(-1)?.path).toBe(
      "/v1/changes?limit=500&cursor=3",
    );
  });

  it("gives the 410's code on the client's error", async () => {
    const { q, client } = setup();
    q.state.expiredBefore = 5;
    await expect(client.changes("2")).rejects.toMatchObject({ status: 410, code: "cursor_expired" });
  });

  it("reports a feed failure without throwing, and catches up afterwards", async () => {
    const { q, memory, note, advance } = await cited();
    await memory.pollChanges({ principal: app });
    advance(60_000);
    q.put(PLAN, ["user:ana@acme.test"]);
    q.state.down = true;
    const down = await memory.pollChanges({ principal: app });
    expect(down.feed?.error).toMatch(/ECONNREFUSED/);
    expect(down.markedStale).toEqual([]);
    q.state.down = false;
    expect((await memory.pollChanges({ principal: app })).markedStale).toEqual([note.id]);
  });

  it("is for app principals only", async () => {
    const { memory } = setup();
    await expect(memory.pollChanges({ principal: ana })).rejects.toSatisfy(
      (e: unknown) => isRefusal(e) && e.code === "not_granted",
    );
  });
});

describe("quarrySources: lint re-reads cited documents as the note's owner", () => {
  it("finds a changed document on a lint run", async () => {
    const { q, memory, advance } = setup();
    q.put(PLAN, ["user:ana@acme.test"]);
    const note = written(
      await memory.write({
        principal: ana,
        room: dm(ana),
        title: "Plan",
        body: "Plan.",
        sources: [{ uri: PLAN }],
      }),
    );
    expect((await memory.lint({ principal: app, checks: ["stale"] })).markedStale).toEqual([]);
    advance(1000);
    q.put(PLAN, ["user:ana@acme.test"]);
    const lookups = q.requests.filter((r) => r.path === "/v1/lookup");
    expect(lookups.every((r) => r.principal === "ana@acme.test")).toBe(true);
    // The feed and the reader agree; either one marks it.
    expect((await memory.lint({ principal: app, checks: ["stale"] })).markedStale).toEqual([note.id]);
  });

  it("flags a document that went once, and a page Quarry never indexed not at all", async () => {
    const { q, client } = setup();
    // No change feed, so only the re-read can tell.
    const memory = openMemory({
      storage: memoryStorage(),
      people,
      audience: quarryAudience(client),
      sources: quarrySources(client),
    });
    const lint = async () => (await memory.lint({ principal: app, checks: ["stale"] })).markedStale;
    q.put(PLAN, ["user:ana@acme.test"]);
    const mine = { principal: ana, room: dm(ana) };
    const vendor = [{ uri: "https://vendor.test/pricing" }];
    await memory.write({ ...mine, title: "Vendor pricing", body: "$10 a seat.", sources: vendor });
    const plan = written(
      await memory.write({ ...mine, title: "Plan", body: "March.", sources: [{ uri: PLAN }] }),
    );
    expect(await lint()).toEqual([]);
    q.remove(PLAN);
    expect(await lint()).toEqual([plan.id]);
    // Its owner checked the note and kept it.
    await memory.edit({ ...mine, noteId: plan.id, body: "March, as agreed." });
    expect(await lint()).toEqual([]);
  });
});

describe("pushNotes and quarrySearch: notes in Quarry, found only by their audience", () => {
  async function pushed() {
    const s = setup();
    const pusher = pushNotes(s.memory, s.client, { sourceId: s.q.memorySourceId, people });
    await pusher.sync();
    await s.memory.write({
      principal: ana,
      room: dm(ana),
      title: "Ana's Lisbon hotel",
      body: "Ana stays at the Lisbon Marriott.",
    });
    await s.memory.write({
      principal: ana,
      room: general,
      title: "Lisbon offsite",
      body: "The offsite is in Lisbon in May.",
      scope: "company",
      sources: [{ uri: "conversation:channel:C-general/m1" }],
    });
    await pusher.flush();
    return { ...s, pusher };
  }

  it("pushes company notes for access-config members, not for anyone with a token", async () => {
    const { client, q } = await pushed();
    expect([...(q.groups.get("group:memory:everyone") ?? [])].sort()).toEqual([
      "ana@acme.test",
      "bob@acme.test",
      "carol@acme.test",
    ]);
    const search = async (email: string) =>
      (await client.search({ query: "Lisbon", limit: 10, sources: ["memory"] }, email))
        .map((r) => r.title)
        .sort();
    expect(await search("ana@acme.test")).toEqual(["Ana's Lisbon hotel", "Lisbon offsite"]);
    expect(await search("bob@acme.test")).toEqual(["Lisbon offsite"]);
    expect(await search("mallory@elsewhere.test")).toEqual([]);
    const docs = [...q.docs.values()].filter((d) => d.source === "memory");
    expect(docs.every((d) => !d.acl.includes("public"))).toBe(true);
  });

  it("recalls through Quarry search, as the person asking", async () => {
    const s = await pushed();
    const memory = openMemory({
      storage: s.memory.config.storage,
      people,
      search: quarrySearch(s.client, { storage: s.memory.config.storage }),
    });
    const recalled = (await memory.recall({ principal: bob, room: dm(bob), query: "Lisbon" })).notes.map(
      (r) => r.note.title,
    );
    expect(recalled).toEqual(["Lisbon offsite"]);
    const searches = s.q.requests.filter((r) => r.path === "/v1/search");
    expect(searches.at(-1)?.principal).toBe("bob@acme.test");
  });

  it("removes a forgotten note from Quarry", async () => {
    const { memory, client, q, pusher } = await pushed();
    const offsite = (await memory.config.storage.list()).find((x) => x.title === "Lisbon offsite") as Note;
    await memory.forget({ principal: ana, noteId: offsite.id });
    await pusher.flush();
    expect(
      (await client.search({ query: "offsite", limit: 10 }, "bob@acme.test")).map((r) => r.title),
    ).toEqual([]);
    expect([...q.docs.values()].some((d) => d.externalId === offsite.id)).toBe(false);
  });

  it("drops notes that are gone on sync, and keeps the rest", async () => {
    const { q, pusher } = await pushed();
    q.put("open-memory://notes/ghost", ["group:memory:everyone"], { source: "memory", externalId: "ghost" });
    const r = await pusher.sync();
    expect(r.upserted).toBe(2);
    expect(
      [...q.docs.values()]
        .filter((d) => d.source === "memory")
        .map((d) => d.title)
        .sort(),
    ).toEqual(["Ana's Lisbon hotel", "Lisbon offsite"]);
  });

  it("keeps working when a push fails, and the next sync catches up", async () => {
    const { memory, q, pusher } = await pushed();
    q.state.down = true;
    await memory.write({ principal: ana, room: dm(ana), title: "Parking", body: "Ana parks on level 2." });
    await pusher.flush();
    q.state.down = false;
    expect([...q.docs.values()].some((d) => d.title === "Parking")).toBe(false);
    await pusher.sync();
    expect([...q.docs.values()].some((d) => d.title === "Parking")).toBe(true);
    pusher.stop();
  });

  it("a sync never puts back a note another instance forgot while it ran", async () => {
    const s = setup();
    const hotel = written(
      await s.memory.write({ principal: ana, room: dm(ana), title: "Ana's hotel", body: "The Marriott." }),
    );
    // Another instance on the same storage pushes straight to Quarry.
    const other = openMemory({ storage: s.memory.config.storage, people });
    const otherPusher = pushNotes(other, s.client, { sourceId: s.q.memorySourceId, people });
    // While this sync's upsert of the note is on its way, the other instance forgets it and pushes the delete.
    let armed = true;
    const racing: typeof fetch = async (input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (armed && body.includes('"type":"upsert"') && body.includes(hotel.id)) {
        armed = false;
        await other.forget({ principal: ana, noteId: hotel.id });
        await otherPusher.flush();
        expect([...s.q.docs.values()].some((d) => d.externalId === hotel.id)).toBe(false);
      }
      return s.q.fetch(input, init);
    };
    const client = quarryClient({
      url: "https://quarry.test/",
      token: s.q.serviceToken,
      connectorToken: s.q.connectorToken,
      fetch: racing,
    });
    const pusher = pushNotes(s.memory, client, { sourceId: s.q.memorySourceId, people });
    await pusher.sync();
    expect(armed).toBe(false);
    expect([...s.q.docs.values()].some((d) => d.externalId === hotel.id)).toBe(false);
    expect(
      (await s.client.search({ query: "Marriott", limit: 10 }, "ana@acme.test")).map((r) => r.title),
    ).toEqual([]);
    pusher.stop();
    otherPusher.stop();
  });

  it("flush() waits for the pushes of changes, never for a sync", async () => {
    const s = setup();
    const waiting: Array<() => void> = [];
    let holdSync = true;
    const held: typeof fetch = async (input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (holdSync && body.includes('"type":"group"')) await new Promise<void>((r) => waiting.push(r));
      return s.q.fetch(input, init);
    };
    const client = quarryClient({
      url: "https://quarry.test/",
      token: s.q.serviceToken,
      connectorToken: s.q.connectorToken,
      fetch: held,
    });
    const pusher = pushNotes(s.memory, client, { sourceId: s.q.memorySourceId, people });
    const syncing = pusher.sync();
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    await s.memory.write({ principal: ana, room: dm(ana), title: "Parking", body: "Level 2." });
    const flushed = await Promise.race([
      pusher.flush().then(() => "flushed"),
      new Promise((r) => setTimeout(() => r("waited for the sync"), 500)),
    ]);
    expect(flushed).toBe("flushed");
    expect([...s.q.docs.values()].some((d) => d.title === "Parking")).toBe(true);
    holdSync = false;
    for (const release of waiting) release();
    await syncing;
    pusher.stop();
  });

  /** The same notes, searched through Quarry and the storage together. */
  const both = (s: ReturnType<typeof setup>) =>
    openMemory({
      storage: s.memory.config.storage,
      people,
      tokens: quarryTokens(s.client),
      search: quarrySearch(s.client, { storage: s.memory.config.storage }),
    });
  const found = async (memory: ReturnType<typeof both>, who: Principal, room: Room, query: string) =>
    (await memory.search({ principal: who, room, query })).map((h) => h.note.title);

  it("finds a note Quarry doesn't hold: not pushed yet, or read only through an all-of token", async () => {
    const s = await pushed();
    s.q.groups.set("group:slack:C0ENG", new Set(["ana@acme.test"]));
    s.q.put("slack://C0ENG/p1", ["group:slack:C0ENG"]);
    s.advance(61_000); // past the token cache
    const freeze = { principal: ana, room: dm(ana), body: "No deploys on Fridays." };
    const note = written(
      await s.memory.write({ ...freeze, title: "Deploy freeze", sources: [{ uri: "slack://C0ENG/p1" }] }),
    );
    expect(note.audience).toEqual(['all:["group:slack:C0ENG","user:ana@acme.test"]']);
    s.pusher.stop();
    await s.memory.write({ ...freeze, title: "Freeze exceptions" });
    expect((await found(both(s), ana, dm(ana), "freeze")).sort()).toEqual([
      "Deploy freeze",
      "Freeze exceptions",
    ]);
  });

  it("finds a channel's note when the asker's own notes fill Quarry's 50 results", async () => {
    const s = await pushed();
    for (let i = 0; i < 60; i++)
      await s.memory.write({
        principal: ana,
        room: dm(ana),
        title: `Lisbon pricing idea ${i}`,
        body: "Mine.",
      });
    await s.memory.write({
      principal: ana,
      room: general,
      title: "Decision",
      body: "Pricing stays.",
      scope: "company",
      sources: [{ uri: "conversation:channel:C-general/m2" }],
    });
    await s.pusher.flush();
    expect(await found(both(s), ana, general, "Lisbon pricing")).toContain("Decision");
  });

  it("finds every note there is while Quarry still holds forgotten ones", async () => {
    const s = await pushed();
    const mine = { principal: ana, room: dm(ana), body: "Budget." };
    const forgotten: string[] = [];
    for (let i = 0; i < 5; i++)
      forgotten.push(written(await s.memory.write({ ...mine, title: `Budget budget ${i}` })).id);
    for (let i = 0; i < 5; i++) await s.memory.write({ ...mine, title: `Plan ${i}` });
    await s.pusher.flush();
    s.pusher.stop();
    for (const noteId of forgotten) await s.memory.forget({ principal: ana, noteId });
    const hits = await both(s).search({ principal: ana, room: dm(ana), query: "budget", limit: 5 });
    expect(hits).toHaveLength(5);
  });

  it("answers from one search while the other fails, and fails only when both do", async () => {
    const s = await pushed();
    const query = { text: "offsite", limit: 5, principal: bob, readers: [["public"]] };
    const down: Pick<Storage, "search"> = { search: () => Promise.reject(new Error("storage is down")) };
    const inQuarry = await quarrySearch(s.client, { storage: down }).search(query);
    expect(inQuarry).toHaveLength(1);
    s.q.state.down = true;
    const inStorage = await quarrySearch(s.client, { storage: s.memory.config.storage }).search(query);
    expect(inStorage).toEqual(inQuarry);
    await expect(quarrySearch(s.client, { storage: down }).search(query)).rejects.toBeInstanceOf(QuarryError);
  });
});

describe("quarryClient", () => {
  it("refuses a bad configuration", () => {
    expect(() => quarryClient({ url: "quarry.test", token: "t" })).toThrow(QuarryError);
    expect(() => quarryClient({ url: "https://quarry.test", token: "" })).toThrow(QuarryError);
  });

  it("turns Quarry's errors into QuarryError with the status and code", async () => {
    const q = fakeQuarry();
    const client = quarryClient({ url: "https://quarry.test", token: "wrong", fetch: q.fetch });
    await expect(client.tokens("ana@acme.test")).rejects.toMatchObject({ status: 401, code: "unauthorized" });
    const noPush = quarryClient({ url: "https://quarry.test", token: q.serviceToken, fetch: q.fetch });
    await expect(noPush.push("src-memory", [])).rejects.toThrow(/connectorToken/);
  });

  it("looks documents up in batches of 100, in order", async () => {
    const q = fakeQuarry();
    const client = quarryClient({ url: "https://quarry.test", token: q.serviceToken, fetch: q.fetch });
    const uris = Array.from({ length: 150 }, (_, i) => `doc:${i}`);
    for (const u of uris.slice(0, 3)) q.put(u, ["user:ana@acme.test"]);
    const got = await client.lookup(uris, "ana@acme.test");
    expect(got).toHaveLength(150);
    expect(got.filter((l) => l.found).map((l) => l.uri)).toEqual(["doc:0", "doc:1", "doc:2"]);
    expect(q.requests.filter((r) => r.path === "/v1/lookup")).toHaveLength(2);
  });

  it("caches a person's tokens for a while, and doesn't cache a failure", async () => {
    const q = fakeQuarry();
    const client = quarryClient({ url: "https://quarry.test", token: q.serviceToken, fetch: q.fetch });
    let now = 0;
    const tokens = quarryTokens(client, { ttlMs: 1000, now: () => now });
    q.state.down = true;
    await expect(tokens(ana)).rejects.toBeInstanceOf(QuarryError);
    q.state.down = false;
    expect(await tokens(ana)).toContain("user:ana@acme.test");
    await tokens(ana);
    expect(q.requests.filter((r) => r.path === "/v1/me/acl")).toHaveLength(2);
    now = 2000;
    await tokens(ana);
    expect(q.requests.filter((r) => r.path === "/v1/me/acl")).toHaveLength(3);
  });

  it("reads a missing or unreadable source as missing", async () => {
    const q = fakeQuarry();
    const client = quarryClient({ url: "https://quarry.test", token: q.serviceToken, fetch: q.fetch });
    const reader = quarrySources(client);
    q.put(PLAN, ["user:bob@acme.test"]);
    expect(await reader.read(PLAN, { runAs: ana })).toEqual({ missing: true });
    expect(await reader.read(PLAN, { runAs: bob })).toEqual({ version: "v1" });
    expect(await reader.read("conversation:dm:U-ana", { runAs: ana })).toBeUndefined();
  });
});
