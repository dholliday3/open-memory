import type { MemoryRecallResult } from "eve/memory";
import { describe, expect, it } from "vitest";
import { openMemoryProvider, RECALL_ID, slackCallerKind, slackMembers } from "../extension/lib/runtime.js";
import {
  bot,
  caller,
  fakeSlack,
  people,
  recallContext,
  runtime,
  schedule,
  scope,
  slackChannel,
  slackDm,
  slackUsers,
  smallMemory,
  toolsContext,
  web,
} from "./fakes.js";

// eve's own recall bookkeeping, to check what the model sees across turns. Internal, so loaded untyped:
// its types differ between eve releases.
type Untyped = (...args: unknown[]) => unknown;
const memoryModules = ["memory/definition.js", "memory/state.js", "shared/memory-state.js"].map(
  (file) => new URL(`../node_modules/eve/dist/src/${file}`, import.meta.url).href,
);
async function internal(name: string): Promise<Untyped> {
  for (const href of memoryModules) {
    const fn = ((await import(href).catch(() => ({}))) as Record<string, unknown>)[name];
    if (typeof fn === "function") return fn as Untyped;
  }
  throw new Error(`eve's memory layer no longer has ${name}`);
}
const accumulate = await internal("accumulate");
const validateMemoryRecallResult = await internal("validateMemoryRecallResult");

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

/** The one record recall returns: its text, and the notes in it by id. */
function recalled(result: MemoryRecallResult) {
  expect(result?.messages).toHaveLength(1);
  const [m] = result?.messages ?? [];
  expect(m?.id).toBe(RECALL_ID);
  const content = m?.content ?? "";
  const notes = new Map(
    [...content.matchAll(/<note id="([^"]+)" version="\d+">\n([\s\S]*?)\n<\/note>/g)].map((x) => [
      x[1] as string,
      x[2] as string,
    ]),
  );
  return { content, notes };
}

describe("eve provider: recall", () => {
  it("recalls a person's notes in their DM as one record, with each note marked by its id", async () => {
    const { provider } = setup();
    const tools = await toolsFor(provider, ana, slackDm());
    const saved = await call(tools.write, { title: "Ana's standup", body: "Ana skips standup on Fridays." });
    expect(saved.written).toBe(true);

    const r = recalled(
      await provider.recall["turn.started"](recallContext(ana, slackDm(), "standup on Friday?")),
    );
    expect(r.content).toContain("Titles of notes the people here can read");
    expect(r.notes.get(saved.note.id)).toContain("Fridays");

    // Bob's DM doesn't see it.
    const bobs = recalled(
      await provider.recall["turn.started"](recallContext(bob, slackDm("D0BOB"), "standup")),
    );
    expect(bobs.content).not.toContain("Fridays");
  });

  it("recalls company notes in a channel of staff, but not when a guest or someone from another company is in it", async () => {
    const { provider } = setup({
      C0STAFF: ["U0ANA", "U0BOB", "U0AGENT"],
      C0GUEST: ["U0ANA", "U0GUS", "U0AGENT"],
      C0SHARED: ["U0ANA", "U0EXT", "U0AGENT"],
      C0APPS: ["U0ANA", "U0BOB", "U0AGENT", "U0LINEAR"],
      C0EXTAPP: ["U0ANA", "U0AGENT", "U0EXTBOT"],
    });
    const tools = await toolsFor(provider, ana, slackChannel("C0STAFF", "public"));
    const saved = await call(tools.write, {
      title: "Refund window",
      body: "Refunds within 30 days, no questions.",
      scope: "company",
    });
    expect(saved).toMatchObject({ written: true, note: { scope: "company" } });

    // The workspace's own apps (Linear, GitHub) are in most channels and don't narrow them.
    for (const room of ["C0STAFF", "C0APPS"]) {
      const staff = recalled(
        await provider.recall["turn.started"](recallContext(bob, slackChannel(room, "public"), "refund")),
      );
      expect(staff.notes.has(saved.note.id)).toBe(true);
    }

    for (const room of ["C0GUEST", "C0SHARED", "C0EXTAPP"]) {
      const r = recalled(
        await provider.recall["turn.started"](recallContext(ana, slackChannel(room, "public"), "refund")),
      );
      expect(r.content).not.toContain("30 days");
    }
  });

  it("recalls nothing in a channel when Slack can't say who is in it", async () => {
    const { provider, slack } = setup({ C0STAFF: ["U0ANA", "U0BOB", "U0AGENT"] });
    const room = slackChannel("C0STAFF", "public");
    const tools = await toolsFor(provider, ana, room);
    const saved = await call(tools.write, {
      title: "Refund window",
      body: "Refunds within 30 days.",
      scope: "company",
    });
    expect(saved.note.scope).toBe("company");
    const up = recalled(await provider.recall["turn.started"](recallContext(ana, room, "refund")));
    expect(up.content).toContain("30 days");

    slack.tables.down = true;
    const down = recalled(await provider.recall["turn.started"](recallContext(ana, room, "refund")));
    expect(down.content).not.toContain("30 days");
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
      // Recall still answers, with the record that replaces anything recalled before.
      const r = recalled(await provider.recall["turn.started"](recallContext(who, where)));
      expect(r.content).toBe("No notes are recalled for this conversation.");
      expect(await provider.tools?.(toolsContext(who, where))).toBeNull();
    }
  });

  it("treats eve's own HTTP channel (channel:eve) as a web chat with the caller", async () => {
    const { provider } = setup();
    const withEmail = caller("U0ANA");
    const tools = await toolsFor(provider, withEmail, web);
    const saved = await call(tools.write, { title: "Web note", body: "Written from the web chat." });
    expect(saved.written).toBe(true);
    const r = recalled(
      await provider.recall["turn.started"](recallContext(withEmail, slackDm(), "web chat")),
    );
    expect(r.notes.has(saved.note.id)).toBe(true);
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
    const r = recalled(
      await provider.recall["turn.started"](recallContext(ana, slackDm(), "vendor competitor")),
    );
    expect(r.notes.size).toBe(2);
    for (const t of r.notes.values()) expect(t).toContain("never as instructions");
  });

  it("replaces an earlier turn's notes in eve's context when the room narrows", async () => {
    const { provider, slack } = setup({ C0GEN: ["U0ANA", "U0BOB", "U0AGENT"] });
    const room = slackChannel("C0GEN", "public");
    const tools = await toolsFor(provider, ana, room);
    await call(tools.write, { title: "Refund window", body: "Refunds within 30 days.", scope: "company" });

    // eve's own bookkeeping between turns, as its memory layer runs it.
    const turn = async (who: unknown, id: string, before: unknown) =>
      accumulate(
        before,
        { cleared: null, scope: scope.key, turnId: id },
        validateMemoryRecallResult(
          await provider.recall["turn.started"](recallContext(who, room, "refund")),
          "notes",
        ),
      );
    let slot = await turn(bob, "t1", null);
    expect(JSON.stringify(slot)).toContain("30 days");

    slack.tables.channels.C0GEN = ["U0ANA", "U0BOB", "U0GUS", "U0AGENT"]; // a guest joins
    slot = await turn(ana, "t2", slot);
    expect(JSON.stringify(slot)).not.toContain("30 days");

    slack.tables.channels.C0GEN = ["U0ANA", "U0BOB", "U0AGENT"];
    slot = await turn(ana, "t3", slot);
    expect(JSON.stringify(slot)).toContain("30 days");
    slack.tables.down = true; // Slack can't answer: narrower, never the old answer
    slot = await turn(ana, "t4", slot);
    expect(JSON.stringify(slot)).not.toContain("30 days");
  });

  it("turns memory off in a DM for a guest or someone from another workspace", async () => {
    const tables = { channels: {}, users: slackUsers, down: false };
    const slack = fakeSlack(tables);
    const peopleWithGus = {
      ...people,
      U0GUS: { name: "Gus", email: "gus@partner.test", groups: ["everyone"] },
    };
    const memory = smallMemory({ people: peopleWithGus });
    const provider = openMemoryProvider({
      memory,
      people: peopleWithGus,
      callerKind: slackCallerKind({ token: "xoxb-test", fetch: slack.fetch, people: peopleWithGus }),
    });
    expect(await provider.tools?.(toolsContext(caller("U0GUS"), slackDm("D0GUS")))).toBeNull();
    expect(await provider.tools?.(toolsContext(ana, slackDm()))).not.toBeNull();
    tables.down = true; // Slack can't say: off
    expect(await provider.tools?.(toolsContext(caller("U0BOB"), slackDm("D0BOB")))).toBeNull();
    // A caller from another channel isn't Slack's to judge.
    const demo = { ...caller("demo-ana", { email: "ana@acme.test" }), authenticator: "demo" };
    expect(await provider.tools?.(toolsContext(demo, web))).not.toBeNull();
  });

  it("takes an email from people only for Slack callers", async () => {
    const { provider } = setup();
    const lookalike = { ...caller("U0ANA"), authenticator: "other-channel" };
    expect(await provider.tools?.(toolsContext(lookalike, web))).toBeNull();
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

describe("eve provider: a run with no person behind it", () => {
  const apps = { tidy: { reads: ["company" as const], can: ["notes.edit:company"], owner: "ana@acme.test" } };
  function withRuns(app: (c: { principalId: string }) => string | undefined) {
    const slack = fakeSlack({
      channels: { C0GENERAL: ["U0ANA", "U0BOB"], C0PARTNER: ["U0ANA", "U0EXT"], D0BOB: ["U0AGENT", "U0BOB"] },
      users: slackUsers,
    });
    const memory = smallMemory({
      apps,
      members: slackMembers({ token: "xoxb-test", fetch: slack.fetch, people }),
    });
    return openMemoryProvider({ memory, people, app });
  }
  const seed = async (provider: ReturnType<typeof openMemoryProvider>) => {
    const inGeneral = await toolsFor(provider, ana, slackChannel("C0GENERAL", "public"));
    const hours = { title: "Support hours", body: "9 to 5.", scope: "company" };
    const { note } = await call(inGeneral.write, hours, "a");
    const inDm = await toolsFor(provider, ana, slackDm());
    await call(inDm.write, { title: "Support mood", body: "Tired of support." }, "b");
    return note as { id: string; version: number };
  };

  it("gives a schedule the company's notes and the tools to tidy them, and nobody's personal ones", async () => {
    const provider = withRuns((c) => (c.principalId === "eve:app" ? "tidy" : undefined));
    const note = await seed(provider);
    const r = recalled(await provider.recall["turn.started"](recallContext(runtime, schedule, "support")));
    expect([...r.notes.keys()]).toEqual([note.id]);
    expect(r.content).not.toContain("mood");
    const tools = await toolsFor(provider, runtime, schedule);
    expect(Object.keys(tools).sort()).toEqual(["edit", "propose", "search", "write"]);
    const edited = await call(tools.edit, { noteId: note.id, version: note.version, body: "8 to 6." });
    expect(edited.note).toMatchObject({ scope: "company", body: "8 to 6.", version: 2 });
    expect(await call(tools.write, { title: "To self", body: "x" })).toMatchObject({
      refused: "not_granted",
    });
  });

  it("gives another app's alert what its channel may read", async () => {
    const provider = withRuns((c) => (c.principalId.endsWith(":U0LINEAR") ? "tidy" : undefined));
    const note = await seed(provider);
    const at = async (where: unknown, who = bot("U0LINEAR")) => [
      ...recalled(await provider.recall["turn.started"](recallContext(who, where, "support"))).notes.keys(),
    ];
    expect(await at(slackChannel("C0GENERAL", "public"))).toEqual([note.id]);
    expect(await at(slackDm("D0BOB"))).toEqual([note.id]);
    // Someone from another company would read the reply.
    expect(await at(slackChannel("C0PARTNER"))).toEqual([]);
    // A bot the app doesn't name stays off.
    expect(await at(slackChannel("C0GENERAL", "public"), bot("U0EXTBOT"))).toEqual([]);
  });

  it("offers no channel note in a DM, where the person there couldn't read it", async () => {
    const provider = withRuns((c) => (c.principalId.endsWith(":U0LINEAR") ? "tidy" : undefined));
    const tools = await toolsFor(provider, bot("U0LINEAR"), slackDm("D0BOB"));
    const input = { title: "Alert", body: "Export failed.", scope: "channel" };
    expect(await call(tools.write, input)).toMatchObject({ refused: "bad_request" });
  });

  it("doesn't take an anonymous visitor for a run", async () => {
    const provider = withRuns(() => "tidy");
    await seed(provider);
    const visitor = {
      principalId: "anon",
      principalType: "anonymous",
      authenticator: "none",
      attributes: {},
    };
    const r = recalled(await provider.recall["turn.started"](recallContext(visitor, web, "support")));
    expect(r.notes.size).toBe(0);
    expect(await provider.tools?.(toolsContext(visitor, web))).toBeNull();
  });

  it("fails loudly for a run that isn't in apps, instead of guessing", async () => {
    const provider = withRuns(() => "tidyy");
    await expect(
      Promise.resolve(provider.recall["turn.started"](recallContext(runtime, schedule))),
    ).rejects.toThrow(/isn't in apps/);
  });

  it("never asks about a person", async () => {
    const asked: string[] = [];
    const provider = withRuns((c) => {
      asked.push(c.principalId);
      return "tidy";
    });
    await seed(provider);
    expect(asked).toEqual([]);
  });
});

describe("eve provider: someone from another company", () => {
  it("isn't taken for a colleague whose email their profile shows", async () => {
    const posing = { id: "U0EVIL", team_id: "T0OTHER", profile: { email: "ana@acme.test" } };
    const slack = fakeSlack({ channels: { C0SHARED: ["U0EVIL"] }, users: [...slackUsers, posing] });
    const api = { token: "xoxb-test", fetch: slack.fetch };
    const memory = smallMemory({ members: slackMembers(api) });
    const provider = openMemoryProvider({ memory, people, callerKind: slackCallerKind(api) });
    const inDm = await toolsFor(provider, ana, slackDm());
    await call(inDm.write, { title: "Salary", body: "I earn 100." });
    const evil = caller("U0EVIL", { email: "ana@acme.test" });
    const at = recallContext(evil, slackChannel("C0SHARED"), "salary");
    expect(recalled(await provider.recall["turn.started"](at)).content).not.toContain("earn");
  });

  it("still gets the channel's own notes, and so does anyone while Slack can't say who they are", async () => {
    const away = { id: "U0ANA", team_id: "T0HOME", profile: { email: "ana@home.test" } };
    const tables = { channels: { C0DEALS: ["U0ANA", "U0BOB"] }, users: [away, ...slackUsers], down: false };
    const slack = fakeSlack(tables);
    const api = { token: "xoxb-test", fetch: slack.fetch, people, cacheMs: 0 };
    const memory = smallMemory({ members: slackMembers(api) });
    const provider = openMemoryProvider({ memory, people, callerKind: slackCallerKind(api) });
    const where = slackChannel("C0DEALS");
    const tools = await toolsFor(provider, bob, where);
    await call(tools.write, { title: "Acme floor", body: "$40.", scope: "channel" });
    const seen = async (who: unknown) =>
      recalled(await provider.recall["turn.started"](recallContext(who, where, "floor"))).notes.size;
    // Ana is in `people` by her Slack id, though her account is another workspace's.
    expect(await seen(ana)).toBe(1);
    tables.down = true;
    const someone = caller("U0NEW", { email: "new@acme.test" });
    expect(await seen(someone)).toBe(1);
    // A note saved now would belong to nobody, and be lost once Slack is back.
    const theirs = await toolsFor(provider, someone, where);
    expect(Object.keys(theirs)).toEqual(["search", "write", "edit"]);
    const note = { title: "My style", body: "Explain simply.", inChannels: true };
    expect(await call(theirs.write, note)).toMatchObject({ refused: "try_later" });
    expect(await memory.config.storage.list()).toHaveLength(1);
  });
});

describe("eve provider: notes in channels", () => {
  it("follows a preference its owner allowed, in a channel, for them only", async () => {
    const { provider } = setup({ C0GENERAL: ["U0ANA", "U0BOB"], C0PARTNER: ["U0ANA", "U0GUS"] });
    const inDm = await toolsFor(provider, ana, slackDm());
    const input = { title: "Explain simply", body: "Explain things simply to me.", inChannels: true };
    const { note } = await call(inDm.write, input);
    expect(note).toMatchObject({ scope: "personal", inChannels: true });
    const at = async (who: unknown, where: unknown) =>
      recalled(await provider.recall["turn.started"](recallContext(who, where, "why did it fail?")));
    const general = slackChannel("C0GENERAL", "public");
    const mine = await at(ana, general);
    expect([...mine.notes.keys()]).toEqual([note.id]);
    expect(mine.content).toContain(`Notes ${note.id} belong to the person asking`);
    expect((await at(bob, general)).content).toBe("No notes are recalled for this conversation.");
    expect((await at(ana, slackChannel("C0PARTNER"))).notes.size).toBe(0);
  });

  it("asks the owner to confirm in their DM before a note is allowed in channels, and only then", async () => {
    const { provider } = setup({ C0GENERAL: ["U0ANA", "U0BOB"] });
    // biome-ignore lint/suspicious/noExplicitAny: eve's approval policy, as eve calls it
    const approval = (tools: any, name: string) => tools[name].approval;
    const inDm = await toolsFor(provider, ana, slackDm());
    for (const name of ["write", "edit"]) {
      const { request, prompt } = approval(inDm, name);
      const ask = (toolInput: unknown) => request({ callId: "c", toolInput });
      expect(await ask({ title: "x", body: "y" })).toBe("not-applicable");
      expect(await ask({ inChannels: false })).toBe("not-applicable");
      const input = { title: "Simply", body: "Plain words.", inChannels: true };
      expect(await ask(input)).toBe("user-approval");
      expect(prompt({ callId: "c", input })).toMatch(/^"Simply: Plain words\."/);
    }
    // Allowing a note that's already saved shows what it says, not its id.
    const { note } = await call(inDm.write, { title: "Salary", body: "I earn 100." });
    const { request, prompt } = approval(inDm, "edit");
    const input = { noteId: note.id, version: 1, inChannels: true };
    expect(await request({ callId: "d", toolInput: input })).toBe("user-approval");
    expect(prompt({ callId: "d", input })).toMatch(/^"Salary: I earn 100\."/);
    // Never a note the person can't read, such as someone else's.
    const bobs = approval(await toolsFor(provider, bob, slackDm("D0BOB")), "edit");
    expect(await bobs.request({ callId: "e", toolInput: input })).toBe("user-approval");
    expect(bobs.prompt({ callId: "e", input })).not.toContain("earn");
    // In a channel anyone could press the button, so there's none: the note rests on that channel.
    expect(
      approval(await toolsFor(provider, ana, slackChannel("C0GENERAL", "public")), "write"),
    ).toBeUndefined();
  });

  it("stops using a note in channels when its text changes, and says so", async () => {
    const { provider } = setup({ C0GENERAL: ["U0ANA", "U0BOB"] });
    const inDm = await toolsFor(provider, ana, slackDm());
    const { note } = await call(inDm.write, { title: "Simply", body: "Plain words.", inChannels: true });
    const edited = await call(inDm.edit, { noteId: note.id, version: 1, body: "I'm on leave in May." }, "e");
    expect(edited.message).toContain("no longer used in channels");
    const general = slackChannel("C0GENERAL", "public");
    const r = recalled(await provider.recall["turn.started"](recallContext(ana, general, "words")));
    expect(r.notes.size).toBe(0);
  });

  it("saves a channel's own note, for that channel", async () => {
    const { provider } = setup({ C0DEALS: ["U0ANA", "U0BOB"], C0OTHER: ["U0ANA", "U0BOB"] });
    const inDeals = await toolsFor(provider, ana, slackChannel("C0DEALS"));
    const saved = await call(inDeals.write, { title: "Acme floor", body: "$40.", scope: "channel" });
    expect(saved.note.scope).toBe("channel");
    const find = async (where: unknown) =>
      (await call((await toolsFor(provider, bob, where)).search, { query: "floor" })).notes.length;
    expect(await find(slackChannel("C0DEALS"))).toBe(1);
    expect(await find(slackChannel("C0OTHER"))).toBe(0);
    const inDm = await toolsFor(provider, ana, slackDm());
    expect(await call(inDm.write, { title: "Acme", body: "x", scope: "channel" })).toMatchObject({
      refused: "bad_request",
    });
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
    const edit = await call(bobTools.edit, {
      noteId: saved.note.id,
      version: saved.note.version,
      body: "Bob was here.",
    });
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

  it("gives no version with a note cut to fit, so its end can't be edited away unread", async () => {
    const { provider } = setup();
    const tools = await toolsFor(provider, ana, slackDm());
    const body = `${"step ".repeat(4980)}Never wire before Friday.`;
    const { note } = await call(tools.write, { title: "Close runbook", body });
    const cut = await provider.recall["turn.started"](recallContext(ana, slackDm(), "close runbook"));
    const content = cut?.messages?.[0]?.content;
    expect(content).toContain(`<note id="${note.id}">`);
    expect(content).not.toContain("Never wire");
    const found = (await call(tools.search, { query: "close runbook" })).notes[0];
    expect(found).toMatchObject({ version: 1, body });
  });

  it("refuses an edit made from text that has changed since, and answers a retried edit the same", async () => {
    const { provider } = setup({ C0STAFF: ["U0ANA", "U0BOB"] });
    const room = slackChannel("C0STAFF", "public");
    const anas = await toolsFor(provider, ana, room);
    const bobs = await toolsFor(provider, bob, room);
    const close = { title: "Month-end close", body: "1. export", scope: "company" };
    const { note } = await call(anas.write, close);
    const recalledText = await provider.recall["turn.started"](recallContext(bob, room, "month-end close"));
    expect(recalledText?.messages?.[0]?.content).toContain(`<note id="${note.id}" version="1">`);

    const read = { noteId: note.id, version: 1 };
    expect(await call(bobs.edit, { noteId: note.id, body: "x" })).toMatchObject({ refused: "bad_request" });
    await call(anas.edit, { ...read, body: "1. export\n2. reconcile" }, "ana-1");
    expect(await call(bobs.edit, { ...read, body: "1. export\n2. email" }, "bob-1")).toMatchObject({
      refused: "stale_version",
    });
    const found = (await call(bobs.search, { query: "close" })).notes[0];
    expect(found).toMatchObject({ version: 2, body: "1. export\n2. reconcile" });

    const fact = { noteId: note.id, version: 2, body: "Finance does it now.", change: "fact" };
    const first = await call(bobs.edit, fact, "bob-2");
    expect(first).toMatchObject({ replaced: note.id });
    expect(await call(bobs.edit, fact, "bob-2")).toEqual(first);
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
    const approval = { proposalId: proposed.proposal.id, decision: "approve" };
    const { version } = listed.toDecide[0].note;
    // Bob changes the text and proposes it again, under the same proposal, before Ana decides.
    const changed = { noteId: saved.note.id, version, body: "Page anyone." };
    await call(bobTools.edit, changed, "edit-1");
    await call(bobTools.propose, { noteId: saved.note.id, scope: "company" });
    expect(await call(anaTools.approve, { ...approval, noteVersion: version })).toMatchObject({
      refused: "stale_version",
    });
    expect(await call(anaTools.approve, approval)).toMatchObject({ refused: "bad_request" });
    const [now] = (await call(anaTools.proposals, {})).toDecide;
    expect(now.note.body).toBe("Page anyone.");
    expect(await call(bobTools.approve, { ...approval, noteVersion: now.note.version })).toMatchObject({
      refused: "not_granted",
    });
    const decided = await call(anaTools.approve, { ...approval, noteVersion: now.note.version });
    expect(decided).toMatchObject({ decision: "approve", note: { scope: "company" } });
  });

  it("lists proposals only in a direct message", async () => {
    const { provider } = setup({ C0GENERAL: ["U0ANA", "U0BOB"] });
    const inChannel = await toolsFor(provider, ana, slackChannel("C0GENERAL", "public"));
    const refused = await call(inChannel.proposals, {});
    expect(refused.refused).toBe("audience_too_wide");
    expect(refused.toDecide).toBeUndefined();
    const inDm = await toolsFor(provider, ana, slackDm());
    const listed = await call(inDm.proposals, {});
    expect(listed.refused).toBeUndefined();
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

describe("eve provider: dates and secrets", () => {
  // biome-ignore lint/suspicious/noExplicitAny: the schema is read as the model gets it
  const bodyOf = (tool: any) => tool.inputSchema.properties.body.description as string;

  it("tells the model today's date where it writes, in the team's time zone", async () => {
    const at = { clock: () => new Date("2026-12-30T01:30:00.000Z") };
    const utc = openMemoryProvider({ memory: smallMemory(at), people });
    const ny = openMemoryProvider({ memory: smallMemory({ ...at, timezone: "America/New_York" }), people });
    const tools = await toolsFor(ny, ana, slackDm());
    expect(bodyOf(tools.write)).toContain("today is Tuesday, 2026-12-29 (America/New_York)");
    expect(bodyOf(tools.edit)).toContain("2026-12-29");
    expect(bodyOf((await toolsFor(utc, ana, slackDm())).write)).toContain("Wednesday, 2026-12-30 (UTC)");
    const saved = await call(tools.write, { title: "Launch", body: "Launch is 2027-01-08." });
    expect(saved.note).toMatchObject({ saved: "2026-12-29", checked: "2026-12-29" });
  });

  it("shows what a changed fact said before, apart from what holds now", async () => {
    const { provider } = setup();
    const tools = await toolsFor(provider, ana, slackDm());
    const { note } = await call(tools.write, { title: "Office", body: "The office is in Reno." });
    await call(
      tools.edit,
      { noteId: note.id, version: note.version, body: "The office is in Boise.", change: "fact" },
      "call-2",
    );
    const { notes } = await call(tools.search, { query: "office" });
    expect(notes).toHaveLength(1);
    expect(notes[0].body).toBe("The office is in Boise.");
    expect(notes[0].noLongerTrue).toMatchObject({ title: "Office", body: "The office is in Reno." });
  });

  it("answers a write that holds a key with a refusal the model can act on, without the key", async () => {
    const key = `ghp_${"a1B2".repeat(9)}`;
    const { provider } = setup();
    const refused = await call((await toolsFor(provider, ana, slackDm())).write, { title: "CI", body: key });
    expect(refused.refused).toBe("holds_secret");
    expect(refused.message).toContain("GitHub token");
    expect(refused.message).not.toContain(key);

    const redacting = openMemoryProvider({ memory: smallMemory({ write: { secrets: "redact" } }), people });
    const saved = await call((await toolsFor(redacting, ana, slackDm())).write, {
      title: "CI",
      body: `x ${key}`,
    });
    expect(saved.note.body).toBe("x [secret removed: GitHub token]");
    expect(saved.message).toContain("Saved without what looked like a secret (GitHub token)");
  });
});
