import { createHmac } from "node:crypto";
import {
  memoryStorage,
  type OpenMemory,
  openMemory,
  type Principal,
  type Room,
  type Search,
  type Storage,
} from "@dholliday3/open-memory-core";
import { postgres } from "@dholliday3/open-memory-pg";
import {
  pushNotes,
  quarryAudience,
  quarryChanges,
  quarryClient,
  quarrySearch,
  quarrySources,
  quarryTokens,
} from "@dholliday3/open-memory-quarry";
import type { SlackChannelConfig } from "eve/channels/slack";
import { describe, expect, it } from "vitest";
import { databaseUrl, freshSchema, pool } from "../../pg/test/helpers.js";
import { fakeQuarry } from "../../quarry/test/fake-quarry.js";
import {
  APPROVE_ACTION,
  openMemoryProvider,
  REJECT_ACTION,
  slackFindings,
  slackInteractions,
  slackProposals,
} from "../extension/lib/runtime.js";
import { fakeSlack, scope, slackDm } from "./fakes.js";

// M8: an agent (triage-bot) on the team tier, on Postgres (when OPEN_MEMORY_TEST_DATABASE_URL is set, as in CI)
// and Quarry, with a fake Slack and a fake Quarry. The people, departments and leads are made up.

const TEAM = "T0ACME";
const DOMAIN = "example.com";
const people = {
  U0ANA: { name: "Ana", email: `ana@${DOMAIN}`, groups: ["admins"] },
  U0SARA: { name: "Sara", email: `sara@${DOMAIN}`, groups: ["dept-sales"] },
  U0LEE: { name: "Lee", email: `lee@${DOMAIN}`, groups: ["dept-sales", "sales-leads"] },
  U0SAM: { name: "Sam", email: `sam@${DOMAIN}`, groups: ["dept-support"] },
};
type Id = keyof typeof people;
const principal = (id: Id): Principal => ({ id, email: people[id].email, kind: "user" });
const dm = (id: Id): Room => ({ kind: "dm", principal: principal(id) });
const app: Principal = { id: "schedule", email: "lint@open-memory.invalid", kind: "app" };

const PRICING = "https://drive.test/pricing"; // shared with the whole company domain
const PIPELINE = "https://drive.test/pipeline"; // shared with a Drive group only
const SIGNING_SECRET = "test-signing-secret";

const caller = (id: Id) => ({
  principalId: `slack:${TEAM}:${id}`,
  principalType: "user",
  authenticator: "slack-webhook",
  attributes: { user_id: id, team_id: TEAM, author_type: "user" },
});
const dmOf = (id: Id) => ({
  ...slackDm(`D${id.slice(1)}`),
  space: { ...slackDm().space, id: `slack:${TEAM}:D${id.slice(1)}` },
});

async function storage(): Promise<Storage> {
  if (!databaseUrl) return memoryStorage();
  const db = pool();
  return postgres(db, { schema: await freshSchema(db) });
}

async function triageBot() {
  let now = new Date("2026-12-17T08:00:00.000Z");
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  const q = fakeQuarry({ now: () => Math.floor(now.getTime() / 1000) });
  q.put(PRICING, [`domain:${DOMAIN}`], { text: "Annual plans get 15% off." });
  q.groups.set("group:drive:sales-pipeline", new Set([people.U0SARA.email, people.U0LEE.email]));
  q.put(PIPELINE, ["group:drive:sales-pipeline"], { text: "Acme renews in March." });
  const client = quarryClient({
    url: "https://quarry.test",
    token: q.serviceToken,
    connectorToken: q.connectorToken,
    fetch: q.fetch,
  });
  const slack = fakeSlack({ channels: {}, users: [] });
  const store = await storage();
  const memory = openMemory({
    tier: "team",
    storage: store,
    people,
    departments: ["sales", "support"],
    grants: {
      "notes.approve:dept:sales": ["sales-leads"],
      "notes.approve:dept:support": ["support-leads"],
      "notes.edit:company": ["admins"],
    },
    audience: quarryAudience(client, { companyDomains: [DOMAIN], people }),
    tokens: quarryTokens(client, { ttlMs: 0 }),
    search: quarrySearch(client, { fallback: store.search ? (store as Storage & Search) : undefined }),
    changes: quarryChanges(client),
    sources: quarrySources(client),
    lint: { onFinding: slackFindings({ token: "xoxb-test", fetch: slack.fetch, people }) },
    clock: () => new Date(now),
  });
  const provider = openMemoryProvider({ memory, people });
  const cards = slackProposals({ memory, token: "xoxb-test", fetch: slack.fetch, people, teamId: TEAM });
  const pusher = pushNotes(memory, client, { sourceId: q.memorySourceId, people });
  await pusher.sync();
  const interactions = slackInteractions({
    signingSecret: SIGNING_SECRET,
    onPayload: (p) => cards.handle(p),
    now: () => now.getTime(),
  });
  return { q, client, slack, memory, provider, cards, pusher, interactions, advance, now: () => now };
}

let calls = 0;
// biome-ignore lint/suspicious/noExplicitAny: tools are called the way eve calls them
const call = (tool: any, input: unknown) => tool.execute(input, { callId: `call-${++calls}` });

async function toolsFor(provider: ReturnType<typeof openMemoryProvider>, id: Id) {
  const tools = await provider.tools?.({
    abortSignal: new AbortController().signal,
    channel: { kind: "channel:slack" },
    session: { id: "s", auth: { current: caller(id), initiator: caller(id) } },
    conversation: dmOf(id),
    memory: { scope, slot: "notes" },
    // biome-ignore lint/suspicious/noExplicitAny: a test double for eve's context
  } as any);
  if (!tools) throw new Error("no tools");
  return tools;
}

/** A button press as Slack sends it: form-encoded, signed with the app's signing secret. */
function press(
  s: Awaited<ReturnType<typeof triageBot>>,
  who: Id,
  actionId: string,
  value: string,
  ts: string,
) {
  const payload = {
    type: "block_actions",
    user: { id: who },
    team: { id: TEAM },
    channel: { id: `D${who.slice(1)}` },
    message: { ts },
    actions: [{ action_id: actionId, value }],
  };
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const stamp = String(Math.floor(s.now().getTime() / 1000));
  const sig = `v0=${createHmac("sha256", SIGNING_SECRET).update(`v0:${stamp}:${body}`).digest("hex")}`;
  return s.interactions(
    new Request("https://triage-bot.example.com/slack/interactions", {
      method: "POST",
      headers: { "x-slack-request-timestamp": stamp, "x-slack-signature": sig },
      body,
    }),
  );
}

const recalled = async (memory: OpenMemory, id: Id, query: string) =>
  (await memory.recall({ principal: principal(id), room: dm(id), query })).notes.map((n) => n.note.title);
const quarryHits = async (s: Awaited<ReturnType<typeof triageBot>>, id: Id, query: string) =>
  (await s.client.search({ query, limit: 10, sources: ["memory"] }, people[id].email)).map((h) => h.title);

/** Sara writes a note from her DM citing a document, then proposes it for Sales. */
async function proposed(
  s: Awaited<ReturnType<typeof triageBot>>,
  uri = PRICING,
  title = "Annual discount",
  body = "Offer annual plans at 15% off when a customer asks about price.",
) {
  const tools = await toolsFor(s.provider, "U0SARA");
  const saved = await call(tools.write, {
    title,
    body,
    sources: [{ uri }],
  });
  expect(saved).toMatchObject({ written: true });
  const p = await call(tools.propose, { noteId: saved.note.id, scope: "department:sales" });
  expect(p.proposal?.scope).toBe("department:sales");
  await s.cards.flush();
  const version = (await s.memory.config.storage.get(saved.note.id))?.version;
  // What the card's buttons carry: the proposal and the note version the card shows.
  const value = `${p.proposal.id}@${version}`;
  return { noteId: saved.note.id as string, proposalId: p.proposal.id as string, value };
}

const posts = (s: Awaited<ReturnType<typeof triageBot>>) =>
  s.slack.calls.filter((c) => c.method === "chat.postMessage");
const updates = (s: Awaited<ReturnType<typeof triageBot>>) =>
  s.slack.calls.filter((c) => c.method === "chat.update");

describe("M8: an agent on the team tier", () => {
  it("sends a Sales rep's proposal to the Sales lead as a Slack card, and to nobody else", async () => {
    const s = await triageBot();
    const { proposalId, value } = await proposed(s);
    const cards = posts(s);
    expect(cards.map((c) => c.params.channel)).toEqual(["U0LEE"]);
    const blocks = JSON.parse(cards[0]?.params.blocks ?? "[]");
    const actions = blocks.find((b: { type: string }) => b.type === "actions");
    expect(actions.elements.map((e: { action_id: string; value: string }) => [e.action_id, e.value])).toEqual(
      [
        [APPROVE_ACTION, value],
        [REJECT_ACTION, value],
      ],
    );
    const text = JSON.stringify(blocks);
    expect(text).toContain("Sara asks to share a note with sales.");
    expect(text).toContain("Offer annual plans at 15% off");
    // The note's text is plain text on the card, never Slack markup.
    for (const b of blocks.filter((x: { type: string }) => x.type === "section"))
      expect(b.text.type).toBe("plain_text");
    // Proposing again sends no second card.
    await s.cards.notify(proposalId);
    expect(posts(s)).toHaveLength(1);
  });

  it("approving from the card makes the note readable to Sales and nobody else, in recall and in Quarry", async () => {
    const s = await triageBot();
    const { noteId, value } = await proposed(s);
    expect(await recalled(s.memory, "U0LEE", "annual discount")).toEqual([]);

    const res = await press(s, "U0LEE", APPROVE_ACTION, value, "1.0");
    expect(res.status).toBe(200);
    await s.pusher.flush();
    const note = await s.memory.config.storage.get(noteId);
    expect(note?.scope).toBe("department:sales");
    expect(note?.audience).toEqual(["group:memory:dept-sales"]);

    for (const id of ["U0SARA", "U0LEE"] as const)
      expect(await recalled(s.memory, id, "annual discount")).toEqual(["Annual discount"]);
    for (const id of ["U0SAM", "U0ANA"] as const)
      expect(await recalled(s.memory, id, "annual discount")).toEqual([]);
    expect(await quarryHits(s, "U0LEE", "annual discount")).toEqual(["Annual discount"]);
    expect(await quarryHits(s, "U0SAM", "annual discount")).toEqual([]);
    expect(await quarryHits(s, "U0ANA", "annual discount")).toEqual([]);

    // The card now shows the outcome, with no buttons.
    const last = updates(s).at(-1);
    expect(last?.params).toMatchObject({ channel: "D0LEE", ts: "1.0" });
    expect(last?.params.text).toBe("Shared with sales, decided by Lee.");
    expect(last?.params.blocks).not.toContain(APPROVE_ACTION);
  });

  it("decides through eve's Slack channel hook too", async () => {
    const s = await triageBot();
    // It fits eve's own hook type, so `slackChannel({ onInteraction: cards.onInteraction })` compiles.
    const hook: SlackChannelConfig["onInteraction"] = s.cards.onInteraction;
    expect(hook).toBeTypeOf("function");
    const { noteId, value } = await proposed(s);
    await s.cards.onInteraction(
      { actionId: APPROVE_ACTION, value, messageTs: "1.0", user: { id: "U0LEE" } },
      { slack: { channelId: "D0LEE", teamId: TEAM } },
    );
    expect((await s.memory.config.storage.get(noteId))?.scope).toBe("department:sales");
    // Someone else's button, and a press from another workspace.
    const before = s.slack.calls.length;
    await s.cards.onInteraction(
      { actionId: "eve_input:x", user: { id: "U0LEE" } },
      { slack: { channelId: "D0LEE", teamId: TEAM } },
    );
    expect(s.slack.calls.length).toBe(before);
    const other = await proposed(
      s,
      PRICING,
      "Monthly minimum",
      "Monthly plans have a three-month minimum term.",
    );
    await s.cards.onInteraction(
      { actionId: APPROVE_ACTION, value: other.value, messageTs: "2.0", user: { id: "U0LEE" } },
      { slack: { channelId: "D0LEE", teamId: "T0OTHER" } },
    );
    expect((await s.memory.config.storage.get(other.noteId))?.scope).toBe("personal");
  });

  it("refuses a press from someone who may not decide, an unsigned request and a replayed old one", async () => {
    const s = await triageBot();
    const { noteId, value } = await proposed(s);
    // Sam isn't a Sales lead: the press is refused, under the card, and the note stays Sara's.
    expect((await press(s, "U0SAM", APPROVE_ACTION, value, "9.0")).status).toBe(200);
    expect((await s.memory.config.storage.get(noteId))?.scope).toBe("personal");
    expect(posts(s).at(-1)?.params).toMatchObject({ channel: "D0SAM", thread_ts: "9.0" });
    expect(posts(s).at(-1)?.params.text).toMatch(/grant/i);

    const unsigned = await s.interactions(
      new Request("https://triage-bot.example.com/slack/interactions", {
        method: "POST",
        headers: {
          "x-slack-request-timestamp": String(Math.floor(s.now().getTime() / 1000)),
          "x-slack-signature": "v0=00",
        },
        body: "payload=%7B%7D",
      }),
    );
    expect(unsigned.status).toBe(401);
    s.advance(10 * 60_000);
    const stale = await s.interactions(
      new Request("https://triage-bot.example.com/slack/interactions", {
        method: "POST",
        headers: { "x-slack-request-timestamp": "1797494400", "x-slack-signature": "v0=00" },
        body: "payload=%7B%7D",
      }),
    );
    expect(stale.status).toBe(401);
  });

  it("rejecting keeps the note personal and updates the card", async () => {
    const s = await triageBot();
    const { noteId, value } = await proposed(s);
    await press(s, "U0LEE", REJECT_ACTION, value, "1.0");
    expect((await s.memory.config.storage.get(noteId))?.audience).toEqual([`user:${people.U0SARA.email}`]);
    expect(updates(s).at(-1)?.params.text).toBe("Not shared with sales, decided by Lee.");
  });

  it("won't share with Sales a note based on a document only a Drive group can read", async () => {
    const s = await triageBot();
    const tools = await toolsFor(s.provider, "U0SARA");
    const saved = await call(tools.write, {
      title: "Acme renewal",
      body: "Acme renews in March.",
      sources: [{ uri: PIPELINE }],
    });
    expect(saved).toMatchObject({ written: true });
    // Sara and Lee can read the document, but open-memory can't tell that everyone in Sales can, so the
    // proposal is refused before anyone is asked.
    const p = await call(tools.propose, { noteId: saved.note.id, scope: "department:sales" });
    expect(p.refused).toBe("audience_too_wide");
    await s.cards.flush();
    expect(posts(s)).toEqual([]);
  });

  it("flags an approved note to its owner in Slack when the document it cites changes", async () => {
    const s = await triageBot();
    const { noteId, value } = await proposed(s);
    await press(s, "U0LEE", APPROVE_ACTION, value, "1.0");
    expect((await s.memory.pollChanges({ principal: app })).markedStale).toEqual([]);

    s.advance(60_000);
    s.q.put(PRICING, [`domain:${DOMAIN}`], { text: "Annual plans get 10% off." });
    const run = await s.memory.pollChanges({ principal: app });
    expect(run.markedStale).toEqual([noteId]);
    const dmToSara = posts(s).filter((c) => c.params.channel === "U0SARA");
    expect(dmToSara).toHaveLength(1);
    expect(dmToSara[0]?.params.text).toContain(noteId);
    expect(posts(s).filter((c) => c.params.channel !== "U0SARA" && c.params.channel !== "U0LEE")).toEqual([]);
    // Recall still shows it to Sales, marked stale.
    const r = await s.memory.recall({
      principal: principal("U0LEE"),
      room: dm("U0LEE"),
      query: "annual discount",
    });
    expect(r.notes.map((n) => n.note.status)).toEqual(["stale"]);
  });
});
