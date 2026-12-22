/**
 * Against a real Quarry: pushing notes and searching them, and the routes open-memory checks its sources with
 * (`/v1/lookup`, `/v1/changes`, `/v1/me/acl`).
 * Skipped unless OPEN_MEMORY_QUARRY_URL and OPEN_MEMORY_QUARRY_ADMIN_TOKEN are set, for example a local
 * `quarry serve` on SQLite (docs/quarry.md, "Checking against a real Quarry").
 */
import { memoryStorage, openMemory, type Principal, type Room } from "@dholliday3/open-memory-core";
import { describe, expect, it } from "vitest";
import { pushNotes, quarryAudience, quarryChanges, quarryClient, quarrySearch } from "../src/index.js";

const url = process.env.OPEN_MEMORY_QUARRY_URL;
const admin = process.env.OPEN_MEMORY_QUARRY_ADMIN_TOKEN;

async function call(path: string, body: unknown): Promise<Record<string, unknown>> {
  const r = await fetch(`${url}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await r.json()) as Record<string, unknown>;
  if (!r.ok) throw new Error(`${path}: ${r.status} ${JSON.stringify(json)}`);
  return json;
}

const user = (name: string): Principal => ({ id: `U-${name}`, email: `${name}@acme.test`, kind: "user" });
const ana = user("ana");
const bob = user("bob");
const people = {
  "U-ana": { name: "Ana", email: "ana@acme.test", groups: ["admins"] },
  "U-bob": { name: "Bob", email: "bob@acme.test", groups: [] },
};
const general: Room = {
  kind: "channel",
  id: "C-general",
  visibility: "public",
  members: [ana, bob].map((principal) => ({ principal, kind: "member" as const })),
};

describe.skipIf(!url || !admin)("against a real Quarry", () => {
  it("finds a pushed note only for the people in its audience", async () => {
    // A push source named `memory`: its connector token may only report `group:memory:…` members.
    const existing = await fetch(`${url}/v1/sources`, { headers: { authorization: `Bearer ${admin}` } }).then(
      (r) => r.json() as Promise<{ sources?: Array<{ id: string; name: string }> }>,
    );
    const source =
      existing.sources?.find((s) => s.name === "memory") ??
      ((await call("/v1/sources", { kind: "push", name: "memory", config: {} })) as {
        id: string;
        name: string;
      });
    const connector = String(
      (await call("/v1/tokens", { kind: "connector", source_id: source.id, label: "om-push" })).token,
    );
    const service = String((await call("/v1/tokens", { kind: "service", label: "om-test" })).token);
    const client = quarryClient({ url: url as string, token: service, connectorToken: connector });

    const memory = openMemory({ storage: memoryStorage(), people });
    const pusher = pushNotes(memory, client, { sourceId: source.id, people });
    const stamp = Date.now().toString(36);
    await pusher.sync();
    await memory.write({
      principal: ana,
      room: { kind: "dm", principal: ana },
      title: `Ana's zebrafish ${stamp}`,
      body: `Ana keeps zebrafish ${stamp} at home.`,
    });
    await memory.write({
      principal: ana,
      room: general,
      title: `Team zebrafish ${stamp}`,
      body: `The office tank has zebrafish ${stamp}.`,
      scope: "company",
      sources: [{ uri: "conversation:channel:C-general/m1" }],
    });
    await pusher.flush();

    const find = async (email: string) =>
      (await client.search({ query: `zebrafish ${stamp}`, limit: 10, sources: ["memory"] }, email))
        .map((r) => r.title)
        .sort();
    expect(await find("ana@acme.test")).toEqual([`Ana's zebrafish ${stamp}`, `Team zebrafish ${stamp}`]);
    expect(await find("bob@acme.test")).toEqual([`Team zebrafish ${stamp}`]);
    expect(await find("mallory@elsewhere.test")).toEqual([]);

    // Recall through Quarry as Bob finds the company note only.
    const { storage } = memory.config;
    const viaQuarry = openMemory({ storage, people, search: quarrySearch(client, { storage }) });
    const recalled = await viaQuarry.recall({
      principal: bob,
      room: { kind: "dm", principal: bob },
      query: `zebrafish ${stamp}`,
    });
    expect(recalled.notes.map((r) => r.note.title)).toEqual([`Team zebrafish ${stamp}`]);

    // Forgetting a note removes it from Quarry.
    const team = (await memory.config.storage.list()).find((n) => n.title.startsWith("Team"));
    await memory.forget({ principal: ana, noteId: team?.id as string });
    await pusher.flush();
    expect(await find("bob@acme.test")).toEqual([]);
    pusher.stop();
  });

  it("records a cited document's version, marks the note stale when it changes, and restarts an expired feed", async () => {
    const sources = await fetch(`${url}/v1/sources`, { headers: { authorization: `Bearer ${admin}` } }).then(
      (r) => r.json() as Promise<{ sources?: Array<{ id: string; name: string }> }>,
    );
    const wiki =
      sources.sources?.find((s) => s.name === "wiki") ??
      ((await call("/v1/sources", { kind: "push", name: "wiki", config: {} })) as {
        id: string;
        name: string;
      });
    const connector = String(
      (await call("/v1/tokens", { kind: "connector", source_id: wiki.id, label: "om-wiki" })).token,
    );
    const service = String((await call("/v1/tokens", { kind: "service", label: "om-feed" })).token);
    const stamp = Date.now().toString(36);
    const uri = `https://wiki.example/${stamp}`;
    const pushDoc = async (text: string) => {
      const r = await fetch(`${url}/v1/sources/${wiki.id}/documents`, {
        method: "POST",
        headers: { authorization: `Bearer ${connector}`, "content-type": "application/json" },
        body: JSON.stringify({
          events: [
            {
              type: "upsert",
              document: { external_id: stamp, title: "Plan", text, url: uri, acl: ["user:ana@acme.test"] },
            },
          ],
        }),
      });
      if (!r.ok) throw new Error(`push: ${r.status} ${await r.text()}`);
    };
    await pushDoc("We launch in March.");
    const client = quarryClient({ url: url as string, token: service });

    // The three routes answer in the shapes the client reads.
    const [looked] = await client.lookup([uri], "ana@acme.test");
    expect(looked).toMatchObject({ uri, found: true, acl: ["user:ana@acme.test"] });
    expect((await client.lookup([uri], "bob@acme.test"))[0]).toEqual({ uri, found: false });
    expect(await client.tokens("ana@acme.test")).toContain("user:ana@acme.test");

    const memory = openMemory({
      storage: memoryStorage(),
      people,
      audience: quarryAudience(client),
      changes: quarryChanges(client),
    });
    const app: Principal = { id: "schedule", email: "lint@open-memory.invalid", kind: "app" };
    // Read the feed to its end first, so this run's place is after everything earlier runs left.
    await memory.pollChanges({ principal: app });
    const written = await memory.write({
      principal: ana,
      room: { kind: "dm", principal: ana },
      title: `Launch ${stamp}`,
      body: "We launch in March.",
      sources: [{ uri }],
    });
    if (!written.written) throw new Error("expected a write");
    const seen = written.note.sources.find((s) => s.uri === uri)?.seen;
    expect(seen).toBe(looked?.found ? looked.version : undefined);

    // Nothing new: no stale note.
    expect((await memory.pollChanges({ principal: app })).markedStale).toEqual([]);
    await pushDoc("We launch in April.");
    expect((await memory.pollChanges({ principal: app })).markedStale).toEqual([written.note.id]);

    // A cursor Quarry can no longer read on from (one from before the log was released) answers 410:
    // open-memory starts again without a cursor instead of retrying it.
    await memory.config.storage.putOperation("open-memory:changes-cursor", "c1.1.1");
    await expect(client.changes("c1.1.1")).rejects.toMatchObject({ status: 410, code: "cursor_expired" });
    const restarted = await memory.pollChanges({ principal: app });
    expect(restarted.feed?.restarted).toBe(true);
    expect(restarted.feed?.error).toBeUndefined();
    expect(await memory.config.storage.getOperation("open-memory:changes-cursor")).not.toBe("c1.1.1");
  });
});
