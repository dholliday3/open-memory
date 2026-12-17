/**
 * Against a real Quarry, for the part of the plug-in Quarry already serves: pushing notes and searching them.
 * Skipped unless OPEN_MEMORY_QUARRY_URL and OPEN_MEMORY_QUARRY_ADMIN_TOKEN are set, for example a local
 * `quarry serve` on SQLite (docs/quarry.md, "Checking against a real Quarry").
 */
import { memoryStorage, openMemory, type Principal, type Room } from "@open-memory/core";
import { describe, expect, it } from "vitest";
import { pushNotes, quarryClient, quarrySearch } from "../src/index.js";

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
    const viaQuarry = openMemory({ storage: memory.config.storage, people, search: quarrySearch(client) });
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
});
