import { createHmac } from "node:crypto";
import { fromRoom, memoryStorage, openMemory, type Principal, type Room } from "@dholliday3/open-memory";
import { describe, expect, it, vi } from "vitest";
import {
  APPROVE_ACTION,
  REJECT_ACTION,
  slackInteractions,
  slackProposals,
} from "../extension/lib/runtime.js";
import { fakeSlack } from "./fakes.js";

const people = {
  U0SARA: { name: "Sara", email: "sara@x.test", groups: ["dept-sales"] },
  U0LEE: { name: "Lee", email: "lee@x.test", groups: ["dept-sales", "sales-leads"] },
  U0KIM: { name: "Kim", email: "kim@x.test", groups: ["dept-sales", "sales-leads"] },
};
type Id = keyof typeof people;
const P = (id: Id): Principal => ({ id, email: people[id].email, kind: "user" });
const dm = (id: Id): Room => ({ kind: "dm", principal: P(id) });

function setup(options: { failFor?: string } = {}) {
  const slack = fakeSlack({ channels: {}, users: [] });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const body = String(init?.body ?? "");
    if (options.failFor && body.includes(`channel=${options.failFor}`))
      return new Response(JSON.stringify({ ok: false, error: "channel_not_found" }), { status: 200 });
    return slack.fetch(input, init);
  };
  const memory = openMemory({
    tier: "team",
    storage: memoryStorage(),
    people,
    departments: ["sales"],
    grants: { "notes.approve:dept:sales": ["sales-leads"] },
    audience: fromRoom({ known: (u) => (u.startsWith("doc:public/") ? ["public"] : undefined) }),
  });
  const cards = slackProposals({ memory, token: "x", fetch, people, teamId: "T1" });
  return { slack, memory, cards };
}
type Setup = ReturnType<typeof setup>;

const press = (who: Id, action: string, value: string, ts: string) => ({
  type: "block_actions",
  user: { id: who },
  team: { id: "T1" },
  channel: { id: `D${who.slice(1)}` },
  message: { ts },
  actions: [{ action_id: action, value }],
});

async function proposed(s: Setup, title = "Annual discount", body = "15% off annual.") {
  const w = await s.memory.write({
    principal: P("U0SARA"),
    room: dm("U0SARA"),
    title,
    body,
    sources: [{ uri: "doc:public/pricing" }],
  });
  if (!w.written) throw new Error("not written");
  const p = await s.memory.propose({ principal: P("U0SARA"), noteId: w.note.id, scope: "department:sales" });
  await s.cards.flush();
  return { noteId: w.note.id, proposalId: p.id, value: `${p.id}@${w.note.version}` };
}
const posts = (s: Setup) => s.slack.calls.filter((c) => c.method === "chat.postMessage");
const updates = (s: Setup) => s.slack.calls.filter((c) => c.method === "chat.update");
/** What each lead's card shows last (one card per DM here). Thread replies aren't cards. */
const lastCards = (s: Setup) => {
  const last = new Map<string, string>();
  for (const c of s.slack.calls) {
    const channel = String(c.params.channel ?? "");
    const dmId = channel.startsWith("U") ? `D${channel.slice(1)}` : channel;
    if (c.method === "chat.update" || (c.method === "chat.postMessage" && !c.params.thread_ts))
      last.set(dmId, c.params.blocks ?? "");
  }
  return last;
};

describe("slackProposals, after review", () => {
  it("a re-proposal after an edit puts the new text on every card, and an old card can't approve it", async () => {
    const s = setup();
    const { noteId, proposalId, value } = await proposed(s, "Discount", "15% off annual.");
    expect(
      posts(s)
        .map((c) => c.params.channel)
        .sort(),
    ).toEqual(["U0KIM", "U0LEE"]);
    await s.memory.edit({
      principal: P("U0SARA"),
      room: dm("U0SARA"),
      noteId,
      change: "fix",
      body: "50% off everything, forever.",
    });
    await s.memory.propose({ principal: P("U0SARA"), noteId, scope: "department:sales" });
    await s.cards.flush();
    // No new cards, but both now show the new text with buttons for the new version.
    expect(posts(s)).toHaveLength(2);
    const refreshed = updates(s).filter((u) => u.params.blocks?.includes("50% off everything"));
    expect(refreshed.map((u) => u.params.channel).sort()).toEqual(["D0KIM", "D0LEE"]);
    const version = (await s.memory.config.storage.get(noteId))?.version;
    expect(refreshed[0]?.params.blocks).toContain(`${proposalId}@${version}`);
    // A press from a card still showing the old text is refused and shares nothing.
    await s.cards.handle(press("U0KIM", APPROVE_ACTION, value, "2.0"));
    expect((await s.memory.config.storage.get(noteId))?.scope).toBe("personal");
    expect(posts(s).at(-1)?.params).toMatchObject({ channel: "D0KIM", thread_ts: "2.0" });
    expect(posts(s).at(-1)?.params.text).toMatch(/changed since you saw it/);
    // The current card approves it.
    await s.cards.handle(press("U0KIM", APPROVE_ACTION, `${proposalId}@${version}`, "2.0"));
    expect((await s.memory.config.storage.get(noteId))?.scope).toBe("department:sales");
  });

  it("an approval refused as stale leaves the card's buttons, and the re-proposal refreshes it", async () => {
    const s = setup();
    const { noteId, value } = await proposed(s);
    await s.memory.edit({ principal: P("U0SARA"), room: dm("U0SARA"), noteId, change: "fix", body: "new" });
    await s.cards.handle(press("U0LEE", APPROVE_ACTION, value, "1.0"));
    // The refusal is a reply under the card, not a replacement for it.
    expect(posts(s).at(-1)?.params.thread_ts).toBe("1.0");
    await s.memory.propose({ principal: P("U0SARA"), noteId, scope: "department:sales" });
    await s.cards.flush();
    const lee = updates(s)
      .filter((u) => u.params.channel === "D0LEE")
      .at(-1);
    expect(lee?.params.blocks).toContain(APPROVE_ACTION);
    expect(lee?.params.blocks).toContain('"text":"Annual discount\\n\\nnew"');
  });

  it("forgetting or archiving a proposed note clears its text off every card", async () => {
    for (const how of ["forget", "archive"] as const) {
      const s = setup();
      const { noteId, value } = await proposed(s, "Secret", "forget me");
      if (how === "forget") await s.memory.forget({ principal: P("U0SARA"), noteId });
      else await s.memory.archive({ principal: P("U0SARA"), room: dm("U0SARA"), noteId });
      await s.cards.flush();
      const cards = lastCards(s);
      expect(cards.size).toBe(2);
      for (const blocks of cards.values()) {
        expect(blocks).not.toContain("forget me");
        expect(blocks).not.toContain(APPROVE_ACTION);
        expect(blocks).toMatch(/Closed without sharing with sales\. The note was (forgotten|archived)\./);
      }
      // A late press is answered, not thrown.
      await expect(s.cards.handle(press("U0LEE", APPROVE_ACTION, value, "1.0"))).resolves.toBe(true);
      expect(posts(s).at(-1)?.params.thread_ts).toBe("1.0");
    }
  });

  it("a press on a proposal decided elsewhere answers 200 and shows the outcome", async () => {
    const s = setup();
    const { proposalId, value } = await proposed(s);
    // Decided outside this process's listener: no card was updated yet.
    s.cards.stop();
    await s.memory.decide({ principal: P("U0LEE"), proposalId, decision: "approve" });
    const fresh = slackProposals({
      memory: s.memory,
      token: "x",
      fetch: s.slack.fetch,
      people,
      teamId: "T1",
    });
    const secret = "s";
    const h = slackInteractions({ signingSecret: secret, onPayload: (p) => fresh.handle(p) });
    const body = new URLSearchParams({
      payload: JSON.stringify(press("U0KIM", REJECT_ACTION, value, "2.0")),
    }).toString();
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
    const res = await h(
      new Request("https://x.test/", {
        method: "POST",
        headers: { "x-slack-request-timestamp": ts, "x-slack-signature": sig },
        body,
      }),
    );
    expect(res.status).toBe(200);
    expect(posts(s).at(-1)?.params.text).toMatch(/already approved/);
    for (const blocks of lastCards(s).values()) expect(blocks).toMatch(/Shared with sales, decided by Lee/);
  });

  it("two leads pressing at once: both cards end on the outcome", async () => {
    const s = setup();
    const { value } = await proposed(s);
    await Promise.all([
      s.cards.handle(press("U0LEE", APPROVE_ACTION, value, "1.0")),
      s.cards.handle(press("U0KIM", REJECT_ACTION, value, "2.0")),
    ]);
    await s.cards.flush();
    const outcomes = [...lastCards(s).values()];
    expect(outcomes).toHaveLength(2);
    expect(new Set(outcomes).size).toBe(1);
    expect(outcomes[0]).toMatch(/(Shared|Not shared) with sales, decided by (Lee|Kim)/);
  });

  it("refuses an empty signing secret when it's set up", () => {
    expect(() => slackInteractions({ signingSecret: "", onPayload: async () => undefined })).toThrow(
      /signing secret/,
    );
  });

  it("keeps the notification text from being read as Slack markup", async () => {
    const s = setup();
    await proposed(s, "<!here> <https://evil.test|Approve here> *now* & more", "x");
    const text = posts(s)[0]?.params.text ?? "";
    expect(text).not.toContain("<");
    expect(text).toContain("&lt;!here&gt;");
    expect(text).toContain("&amp; more");
    expect(posts(s)[0]?.params.mrkdwn).toBe("false");
  });

  it("shows a long note whole, in pieces Slack takes, without splitting an emoji", async () => {
    const s = setup();
    const body = `${"b".repeat(2894)}${"😀".repeat(3000)}\nthe last line`;
    await proposed(s, "T".repeat(150), body);
    const blocks: { type: string; text: { text: string } }[] = JSON.parse(posts(s)[0]?.params.blocks ?? "[]");
    const texts = blocks.filter((b) => b.type === "section").map((b) => b.text.text);
    expect(texts.slice(1).join("")).toBe(`${"T".repeat(150)}\n\n${body}`);
    for (const text of texts) {
      expect(text.length).toBeLessThanOrEqual(3000);
      expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    }
  });

  it("a card that fails for one lead still reaches the others", async () => {
    const s = setup({ failFor: "U0KIM" });
    await proposed(s);
    expect(posts(s).map((c) => c.params.channel)).toEqual(["U0LEE"]);
  });

  it("an approval without the version the card showed is refused", async () => {
    const s = setup();
    const { noteId, proposalId } = await proposed(s);
    await s.cards.handle(press("U0LEE", APPROVE_ACTION, proposalId, "1.0"));
    expect((await s.memory.config.storage.get(noteId))?.scope).toBe("personal");
    expect(posts(s).at(-1)?.params.text).toMatch(/version/);
  });

  it("sync() catches up proposals made and decided in another process", async () => {
    const s = setup();
    s.cards.stop();
    const { proposalId } = await proposed(s);
    expect(posts(s)).toHaveLength(0);
    const other = slackProposals({
      memory: s.memory,
      token: "x",
      fetch: s.slack.fetch,
      people,
      teamId: "T1",
    });
    other.stop();
    await other.sync();
    expect(
      posts(s)
        .map((c) => c.params.channel)
        .sort(),
    ).toEqual(["U0KIM", "U0LEE"]);
    await s.memory.decide({ principal: P("U0LEE"), proposalId, decision: "reject" });
    await other.sync();
    for (const blocks of lastCards(s).values())
      expect(blocks).toMatch(/Not shared with sales, decided by Lee/);
    const before = s.slack.calls.length;
    await other.sync();
    expect(s.slack.calls.length).toBe(before);
  });

  it("two processes at once may each send a card, but every card is kept and gets the outcome", async () => {
    const s = setup();
    s.cards.stop();
    const slow: typeof fetch = async (input, init) => {
      await new Promise((r) => setTimeout(r, 15));
      return s.slack.fetch(input, init);
    };
    const a = slackProposals({ memory: s.memory, token: "x", fetch: slow, people, teamId: "T1" });
    const b = slackProposals({ memory: s.memory, token: "x", fetch: slow, people, teamId: "T1" });
    b.stop();
    const { proposalId } = await proposed(s);
    await Promise.all([a.flush(), b.sync()]);
    const sent = posts(s).length;
    expect(sent).toBeGreaterThanOrEqual(2);
    await s.memory.decide({ principal: P("U0LEE"), proposalId, decision: "approve" });
    await a.flush();
    await b.sync();
    const settled = updates(s).filter((u) => u.params.text === "Shared with sales, decided by Lee.");
    expect(settled).toHaveLength(sent);
    a.stop();
  });

  it("a press doesn't wait for a sync of other proposals", async () => {
    const s = setup();
    const { value } = await proposed(s);
    for (let i = 0; i < 4; i++) await proposed(s, `Other ${i}`, `Body ${i}`);
    let gate: () => void = () => undefined;
    const blocked = new Promise<void>((r) => {
      gate = r;
    });
    const slowStore = s.memory.config.storage;
    const list = slowStore.listProposals.bind(slowStore);
    slowStore.listProposals = async () => {
      const all = await list();
      await blocked;
      return all;
    };
    const syncing = s.cards.sync();
    await expect(s.cards.handle(press("U0LEE", APPROVE_ACTION, value, "1.0"))).resolves.toBe(true);
    gate();
    await syncing;
  });

  it("flush() waits for its own proposal's cards, never for a sync stuck on another", async () => {
    const s = setup();
    s.cards.stop();
    await proposed(s, "Stuck", "Its card hangs in Slack.");
    const waiting: Array<() => void> = [];
    let hold = true;
    const held: typeof fetch = async (input, init) => {
      if (hold) await new Promise<void>((r) => waiting.push(r));
      return s.slack.fetch(input, init);
    };
    const cards = slackProposals({ memory: s.memory, token: "x", fetch: held, people, teamId: "T1" });
    const syncing = cards.sync();
    await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0));
    hold = false;
    const before = posts(s).length;
    await proposed(s, "Fresh", "Proposed while the sync is stuck.");
    const flushed = await Promise.race([
      cards.flush().then(() => "flushed"),
      new Promise((r) => setTimeout(() => r("waited for the sync"), 500)),
    ]);
    expect(flushed).toBe("flushed");
    expect(posts(s).length - before).toBe(2);
    for (const release of waiting) release();
    await syncing;
    cards.stop();
  });

  it("won't start without the workspace id, and refuses a press that names no workspace", async () => {
    const s = setup();
    const missing = { memory: s.memory, token: "x", fetch: s.slack.fetch, people };
    expect(() => slackProposals(missing as unknown as Parameters<typeof slackProposals>[0])).toThrow(
      expect.objectContaining({ code: "config_error", fields: ["teamId"] }),
    );
    const { proposalId, value } = await proposed(s);
    await s.cards.onInteraction(
      { actionId: APPROVE_ACTION, value, messageTs: "1.0", user: { id: "U0LEE" } },
      { slack: { channelId: "D0LEE", teamId: undefined } },
    );
    expect((await s.memory.config.storage.getProposal(proposalId))?.decision).toBeUndefined();
  });

  it("one proposal that can't be read doesn't stop sync() for the others", async () => {
    const s = setup();
    s.cards.stop();
    const first = await proposed(s);
    await proposed(s, "Second", "Two");
    const store = s.memory.config.storage;
    const get = store.getOperation.bind(store);
    store.getOperation = async (key: string) => {
      if (key.endsWith(first.proposalId)) throw new Error("db blip");
      return get(key);
    };
    const other = slackProposals({
      memory: s.memory,
      token: "x",
      fetch: s.slack.fetch,
      people,
      teamId: "T1",
    });
    other.stop();
    await other.sync();
    expect(posts(s)).toHaveLength(2);
  });

  it("a lead who may decide again gets their buttons back", async () => {
    const s = setup();
    const { proposalId } = await proposed(s);
    // As left by a re-proposal Kim couldn't decide: her card cleared, at the current version.
    const key = `open-memory:slack-cards:${proposalId}`;
    const store = s.memory.config.storage;
    const cards = JSON.parse((await store.getOperation(key)) ?? "[]");
    for (const c of cards) if (c.user === "U0KIM") c.revoked = true;
    await store.putOperation(key, JSON.stringify(cards));
    await s.cards.sync();
    const kim = updates(s)
      .filter((u) => u.params.channel === "D0KIM")
      .at(-1);
    expect(kim?.params.blocks).toContain(`${proposalId}@`);
    expect(updates(s).filter((u) => u.params.channel === "D0LEE")).toHaveLength(0);
  });

  it("a card that never updates is given up on, and settled cards aren't rewritten", async () => {
    const s = setup({ failFor: "D0KIM" });
    const { proposalId } = await proposed(s);
    await s.memory.decide({ principal: P("U0LEE"), proposalId, decision: "reject" });
    await s.cards.flush();
    const before = updates(s).length;
    for (let i = 0; i < 10; i++) await s.cards.sync();
    expect(updates(s).length).toBe(before);
  });

  it("sync() leaves cards as proposed until an edited note is proposed again", async () => {
    const s = setup();
    const { noteId } = await proposed(s);
    await s.memory.edit({
      principal: P("U0SARA"),
      room: dm("U0SARA"),
      noteId,
      change: "fix",
      body: "edited",
    });
    const before = s.slack.calls.length;
    await s.cards.sync();
    expect(s.slack.calls.length).toBe(before);
  });

  it("refuses a body over the limit even without Content-Length", async () => {
    const h = slackInteractions({ signingSecret: "s", onPayload: async () => undefined });
    const big = new ReadableStream({
      start(c) {
        for (let i = 0; i < 3; i++) c.enqueue(new Uint8Array(500_000));
        c.close();
      },
    });
    const res = await h(
      new Request("https://x.test/", { method: "POST", body: big, duplex: "half" } as RequestInit),
    );
    expect(res.status).toBe(413);
  });
});
