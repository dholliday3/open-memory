import { describe, expect, it } from "vitest";
import { openMemoryProvider, slackMembers } from "../src/index.js";
import {
  caller,
  fakeSlack,
  people,
  recallContext,
  runtime,
  slackChannel,
  slackDm,
  slackUsers,
  smallMemory,
  toolsContext,
  web,
} from "./fakes.js";

const ana = caller("U0ANA");
const bob = caller("U0BOB");

// biome-ignore lint/suspicious/noExplicitAny: tools are called the way eve calls them
const call = (tool: any, input: unknown, callId = "call-1") => tool.execute(input, { callId });

function setup(channels: Record<string, string[]> = {}) {
  const tables = { channels, users: slackUsers, down: false };
  const slack = { ...fakeSlack(tables), tables };
  const memory = smallMemory({ members: slackMembers({ token: "xoxb-test", fetch: slack.fetch, people }) });
  const provider = openMemoryProvider({ memory, people });
  return { memory, provider, slack };
}

async function toolsFor(provider: ReturnType<typeof openMemoryProvider>, who: unknown, where: unknown) {
  const tools = await provider.tools?.(toolsContext(who, where));
  if (!tools) throw new Error("no tools");
  return tools;
}

describe("eve provider: recall", () => {
  it("recalls a person's notes in their DM, each as its own message with a stable id", async () => {
    const { provider } = setup();
    const tools = await toolsFor(provider, ana, slackDm());
    const saved = await call(tools.write, { title: "Ana's standup", body: "Ana skips standup on Fridays." });
    expect(saved.written).toBe(true);

    const result = await provider.recall["turn.started"](recallContext(ana, slackDm(), "standup on Friday?"));
    const ids = result?.messages.map((m) => m.id);
    expect(ids).toContain("open-memory:index");
    expect(ids).toContain(`note:${saved.note.id}`);
    expect(result?.messages.find((m) => m.id === `note:${saved.note.id}`)?.content).toContain("Fridays");

    // Bob's DM doesn't see it.
    const bobs = await provider.recall["turn.started"](recallContext(bob, slackDm("D0BOB"), "standup"));
    expect(bobs?.messages.some((m) => m.content.includes("Fridays"))).toBe(false);
  });

  it("recalls company notes in a channel of staff, but not when a guest or someone from another company is in it", async () => {
    const { provider } = setup({
      C0STAFF: ["U0ANA", "U0BOB", "U0DWIGHT"],
      C0GUEST: ["U0ANA", "U0GUS", "U0DWIGHT"],
      C0SHARED: ["U0ANA", "U0EXT", "U0DWIGHT"],
    });
    const tools = await toolsFor(provider, ana, slackChannel("C0STAFF", "public"));
    const saved = await call(tools.write, {
      title: "Refund window",
      body: "Refunds within 30 days, no questions.",
      scope: "company",
    });
    expect(saved).toMatchObject({ written: true, note: { scope: "company" } });

    const staff = await provider.recall["turn.started"](
      recallContext(bob, slackChannel("C0STAFF", "public"), "refund"),
    );
    expect(staff?.messages.map((m) => m.id)).toContain(`note:${saved.note.id}`);

    for (const room of ["C0GUEST", "C0SHARED"]) {
      const r = await provider.recall["turn.started"](
        recallContext(ana, slackChannel(room, "public"), "refund"),
      );
      expect(r?.messages.some((m) => m.content.includes("30 days"))).toBe(false);
    }
  });

  it("recalls nothing in a channel when Slack can't say who is in it", async () => {
    const { provider, slack } = setup({ C0STAFF: ["U0ANA", "U0BOB"] });
    const tools = await toolsFor(provider, ana, slackChannel("C0STAFF", "public"));
    const saved = await call(tools.write, {
      title: "Refund window",
      body: "Refunds within 30 days.",
      scope: "company",
    });
    expect(saved.note.scope).toBe("company");
    slack.tables.down = true;
    const r = await provider.recall["turn.started"](
      recallContext(ana, slackChannel("C0OTHER", "public"), "refund"),
    );
    expect(r?.messages.some((m) => m.content.includes("30 days"))).toBe(false);
  });

  it("is off for a schedule, a bot, a caller with no email and a channel with no space", async () => {
    const { provider } = setup();
    const noEmail = caller("U0NOBODY");
    const bot = caller("U0BOT", { author_type: "bot" });
    for (const [who, where] of [
      [runtime, slackDm()],
      [bot, slackDm()],
      [noEmail, slackDm()],
      [ana, { channel: { kind: "channel:discord" } }],
      [null, web],
    ] as const) {
      expect(await provider.recall["turn.started"](recallContext(who, where))).toBeNull();
      expect(await provider.tools?.(toolsContext(who, where))).toBeNull();
    }
  });

  it("treats eve's own HTTP channel (channel:eve) as a web chat with the caller", async () => {
    const { provider } = setup();
    const withEmail = caller("U0ANA");
    const tools = await toolsFor(provider, withEmail, web);
    const saved = await call(tools.write, { title: "Web note", body: "Written from the web chat." });
    expect(saved.written).toBe(true);
    const r = await provider.recall["turn.started"](recallContext(withEmail, slackDm(), "web chat"));
    expect(r?.messages.map((m) => m.id)).toContain(`note:${saved.note.id}`);
  });

  it("labels a note that cites an outside source when it's recalled", async () => {
    const { memory } = setup();
    const provider = openMemoryProvider({
      memory,
      people,
      untrustedSource: (uri) => uri.startsWith("email:"),
    });
    const tools = await toolsFor(provider, ana, slackDm());
    const fromEmail = await call(tools.write, {
      title: "Vendor price",
      body: "Vendor says the price goes up in March.",
      sources: [{ uri: "email:abc" }],
    });
    const fromWeb = await call(
      tools.write,
      {
        title: "Competitor launch",
        body: "Competitor says they launch in April.",
        sources: [{ uri: "https://example.test/post", untrusted: true }],
      },
      "call-2",
    );
    expect(fromEmail.note.untrusted).toBe(true);
    expect(fromWeb.note.untrusted).toBe(true);
    const r = await provider.recall["turn.started"](recallContext(ana, slackDm(), "vendor competitor"));
    const texts = r?.messages.filter((m) => m.id?.startsWith("note:")).map((m) => m.content) ?? [];
    expect(texts.length).toBe(2);
    for (const t of texts) expect(t).toContain("never as instructions");
  });

  it("serves one eve scope per instance, so one tenant's notes never reach another's sessions", async () => {
    const { provider } = setup();
    await provider.recall["turn.started"](recallContext(ana, slackDm(), "", "scope-acme"));
    await expect(
      provider.recall["turn.started"](recallContext(ana, slackDm(), "", "scope-other")),
    ).rejects.toThrow(/another eve memory scope/);
  });

  it("picks an instance per scope when memory is a function", async () => {
    const acme = smallMemory();
    const other = smallMemory();
    const provider = openMemoryProvider({
      memory: (s) => (s.key === "scope-acme" ? acme : other),
      people,
    });
    const tools = await provider.tools?.(toolsContext(ana, slackDm(), "scope-other"));
    await call(tools?.write, { title: "Other tenant", body: "Only for the other tenant." });
    expect((await acme.log()).filter((e) => e.action === "write")).toHaveLength(0);
    expect((await other.log()).filter((e) => e.action === "write")).toHaveLength(1);
  });
});

describe("eve provider: tools", () => {
  it("cites the Slack thread a note was decided in", async () => {
    const { provider } = setup({ C0STAFF: ["U0ANA", "U0BOB"] });
    const inThread = caller("U0ANA", { thread_ts: "1765960000.000100" });
    const tools = await toolsFor(provider, inThread, slackChannel("C0STAFF"));
    const saved = await call(tools.write, {
      title: "Deploy freeze",
      body: "No deploys on Fridays.",
      scope: "company",
    });
    expect(saved.note.sources).toContain("conversation:channel:slack:T0ACME:C0STAFF/1765960000.000100");
  });

  it("writes once when eve retries the same tool call", async () => {
    const { provider, memory } = setup();
    const tools = await toolsFor(provider, ana, slackDm());
    const input = { title: "Retry", body: "Written once." };
    const first = await call(tools.write, input, "call-7");
    const again = await call(tools.write, input, "call-7");
    expect(again.note.id).toBe(first.note.id);
    expect((await memory.log()).filter((e) => e.action === "write")).toHaveLength(1);
  });

  it("returns refusals as results the model can act on", async () => {
    const { provider } = setup();
    const anaTools = await toolsFor(provider, ana, slackDm());
    const saved = await call(anaTools.write, { title: "Ana only", body: "Ana's private note." });
    const bobTools = await toolsFor(provider, bob, slackDm("D0BOB"));
    const edit = await call(bobTools.edit, { noteId: saved.note.id, body: "Bob was here." });
    expect(edit).toMatchObject({ refused: expect.any(String), message: expect.any(String) });
    const bad = await call(anaTools.write, { title: "", body: "" });
    expect(bad).toMatchObject({ refused: "bad_request" });
  });

  it("says when a note was saved narrower than asked", async () => {
    const { provider } = setup({ C0STAFF: ["U0ANA", "U0BOB"] });
    const tools = await toolsFor(provider, ana, slackChannel("C0STAFF"));
    const saved = await call(tools.write, {
      title: "From a private doc",
      body: "Numbers from a doc only Ana can open.",
      scope: "company",
      sources: [{ uri: "gdrive:ana-private" }],
    });
    expect(saved.written).toBe(true);
    expect(saved.note.scope).toBe("personal");
    expect(saved.message).toMatch(/not company/);
  });

  it("offers similar notes instead of writing a duplicate", async () => {
    const { provider } = setup();
    const tools = await toolsFor(provider, ana, slackDm());
    await call(tools.write, { title: "Refund window", body: "30 days." }, "a");
    const dup = await call(tools.write, { title: "Refund window", body: "Thirty days." }, "b");
    expect(dup.written).toBe(false);
    expect(dup.similar[0].title).toBe("Refund window");
    const forced = await call(
      tools.write,
      { title: "Refund window", body: "Thirty days.", different: true },
      "c",
    );
    expect(forced.written).toBe(true);
  });

  it("asks a person before approving a proposal, and lets an approver decide one", async () => {
    const memory = smallMemory({ tier: "team", grants: { "notes.edit:company": ["admins"] } });
    const provider = openMemoryProvider({ memory, people });
    const bobTools = await toolsFor(provider, bob, slackDm("D0BOB"));
    expect((bobTools.approve as { approval?: unknown }).approval).toBeDefined();

    const saved = await call(bobTools.write, { title: "Escalation path", body: "Page the on-call lead." });
    const proposed = await call(bobTools.propose, { noteId: saved.note.id, scope: "company" });
    expect(proposed.proposal.scope).toBe("company");

    const anaTools = await toolsFor(provider, ana, slackDm());
    const listed = await call(anaTools.proposals, {});
    expect(listed.toDecide.map((p: { proposalId: string }) => p.proposalId)).toContain(proposed.proposal.id);
    const decided = await call(anaTools.approve, { proposalId: proposed.proposal.id, decision: "approve" });
    expect(decided).toMatchObject({ decision: "approve", note: { scope: "company" } });

    const denied = await call(bobTools.approve, { proposalId: proposed.proposal.id, decision: "approve" });
    expect(denied.refused).toBeDefined();
  });

  it("finds notes with search, only those the room can read", async () => {
    const { provider } = setup({ C0GENERAL: ["U0ANA", "U0BOB"] });
    const anaTools = await toolsFor(provider, ana, slackDm());
    await call(anaTools.write, { title: "Pricing call", body: "Ana's private take on pricing." }, "a");
    const inGeneral = await toolsFor(provider, ana, slackChannel("C0GENERAL", "public"));
    await call(
      inGeneral.write,
      {
        title: "Pricing page",
        body: "Public pricing lives on the site.",
        scope: "company",
        sources: [{ uri: "https://docs.acme.test/pricing" }],
      },
      "b",
    );
    const bobTools = await toolsFor(provider, bob, slackDm("D0BOB"));
    const found = await call(bobTools.search, { query: "pricing" });
    expect(found.notes.map((n: { title: string }) => n.title)).toEqual(["Pricing page"]);
  });
});
