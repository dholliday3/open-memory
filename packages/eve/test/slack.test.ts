import { type Finding, memoryStorage } from "@dholliday3/open-memory";
import { describe, expect, it, vi } from "vitest";
import {
  slackCallerKind,
  slackChannelId,
  slackChannels,
  slackFindings,
  slackMembers,
} from "../extension/lib/runtime.js";
import { MEMBERS_TIMEOUT_MS, SLACK_TIMEOUT_MS } from "../extension/lib/slack.js";
import { caller, fakeSlack, people, slackUsers } from "./fakes.js";

const room = (id: string) => ({ kind: "channel" as const, id, visibility: "private" as const });

describe("slackMembers", () => {
  it("sorts a channel into staff, guests and people from other companies, and leaves the agent out", async () => {
    const slack = fakeSlack({
      channels: { C0MIX: ["U0AGENT", "U0ANA", "U0GUS", "U0EXT"] },
      users: slackUsers,
    });
    const members = await slackMembers({ token: "x", fetch: slack.fetch, people })(
      room("slack:T0ACME:C0MIX"),
    );
    expect(members?.map((m) => [m.principal.id, m.kind])).toEqual([
      ["U0ANA", "member"],
      ["U0GUS", "guest"],
      ["U0EXT", "outside"],
    ]);
    expect(slack.calls.filter((c) => c.method === "auth.test")).toHaveLength(1);
  });

  it("counts the workspace's own bots as outsiders when asked to", async () => {
    const slack = fakeSlack({ channels: { C0APPS: ["U0ANA", "U0LINEAR"] }, users: slackUsers });
    const members = await slackMembers({ token: "x", fetch: slack.fetch, people, bots: "outside" })(
      room("slack:T0ACME:C0APPS"),
    );
    expect(members?.map((m) => [m.principal.id, m.kind])).toEqual([
      ["U0ANA", "member"],
      ["U0LINEAR", "outside"],
    ]);
  });

  it("pages through a big channel and caches profiles", async () => {
    const ids = ["U0ANA", "U0BOB"];
    const slack = fakeSlack({ channels: { C0BIG: ids }, users: slackUsers });
    let page = 0;
    const paging: typeof fetch = async (url, init) => {
      const method = String(url).split("/").pop();
      if (method === "conversations.members") {
        page++;
        const body =
          page % 2 === 1
            ? { ok: true, members: ["U0ANA"], response_metadata: { next_cursor: "next" } }
            : { ok: true, members: ["U0BOB"], response_metadata: { next_cursor: "" } };
        return new Response(JSON.stringify(body));
      }
      return slack.fetch(url, init);
    };
    const resolve = slackMembers({ token: "x", fetch: paging, botUserId: "U0AGENT" });
    expect((await resolve(room("slack:T0ACME:C0BIG")))?.map((m) => m.principal.email)).toEqual([
      "ana@acme.test",
      "bob@acme.test",
    ]);
    await resolve(room("slack:T0ACME:C0BIG"));
    expect(slack.calls.filter((c) => c.method === "users.info")).toHaveLength(2);
  });

  it("looks a big channel up a few people at a time, once for all processes sharing a storage", async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `U0P${i}`);
    const slack = fakeSlack({
      denied: ["users.list"],
      channels: { C0BIG: ids },
      users: ids.map((id) => ({ id, team_id: "T0ACME", profile: { email: `${id}@acme.test` } })),
    });
    let running = 0;
    let most = 0;
    const slow: typeof fetch = async (url, init) => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 2));
      running--;
      return slack.fetch(url, init);
    };
    const options = { token: "x", fetch: slow, botUserId: "U0AGENT", store: memoryStorage() };
    const first = await slackMembers(options)(room("slack:T0ACME:C0BIG"));
    expect(first?.map((m) => m.principal.id)).toEqual(ids);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(8);
    expect(await slackMembers(options)(room("slack:T0ACME:C0BIG"))).toEqual(first);
    expect(slack.calls.filter((c) => c.method === "users.info")).toHaveLength(40);
  });

  it("stops looking people up once one lookup fails, with nothing left running", async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `U0P${i}`);
    const slack = fakeSlack({
      denied: ["users.list"],
      channels: { C0BIG: ids },
      users: ids.slice(1).map((id) => ({ id, team_id: "T0ACME", profile: { email: `${id}@acme.test` } })),
    });
    let running = 0;
    const slow: typeof fetch = async (url, init) => {
      running++;
      // The one that fails answers first.
      await new Promise((r) => setTimeout(r, String(init?.body).endsWith("U0P0") ? 1 : 20));
      running--;
      return slack.fetch(url, init);
    };
    const members = slackMembers({ token: "x", fetch: slow, botUserId: "U0AGENT" });
    await expect(members(room("slack:T0ACME:C0BIG"))).rejects.toThrow("user_not_found");
    expect(running).toBe(0);
    expect(slack.calls.filter((c) => c.method === "users.info")).toHaveLength(8);
  });

  /** A channel of 200, in a workspace whose list comes in pages of 150. */
  const big = () => {
    const ids = Array.from({ length: 200 }, (_, i) => `U0P${i}`);
    const users = ids.map((id) => ({ id, team_id: "T0ACME", profile: { email: `${id}@acme.test` } }));
    return { ids, users, tables: { channels: { C0BIG: ids }, users, pageSize: 150 } };
  };
  const count = (slack: ReturnType<typeof fakeSlack>) => {
    const by: Record<string, number> = {};
    for (const c of slack.calls) by[c.method] = (by[c.method] ?? 0) + 1;
    return by;
  };

  it("looks 200 new people up from the workspace's list, not one call each", async () => {
    const { ids, tables } = big();
    const slack = fakeSlack(tables);
    const store = memoryStorage();
    const options = { token: "x", fetch: slack.fetch, botUserId: "U0AGENT", store };
    const members = await slackMembers(options)(room("slack:T0ACME:C0BIG"));
    expect(members?.map((m) => m.principal.id)).toEqual(ids);
    expect(members?.every((m) => m.kind === "member")).toBe(true);
    expect(count(slack)).toEqual({ "conversations.members": 1, "users.list": 2 });
    // Another process sharing the storage asks only who is in the channel.
    await slackMembers(options)(room("slack:T0ACME:C0BIG"));
    expect(count(slack)).toEqual({ "conversations.members": 2, "users.list": 2 });
  });

  it("asks about people the workspace's list leaves out, such as someone from another company", async () => {
    const { ids, tables, users } = big();
    const outsider = {
      id: "U0EXT",
      team_id: "T0OTHER",
      is_stranger: true,
      profile: { email: "x@vendor.test" },
    };
    const slack = fakeSlack({
      ...tables,
      channels: { C0BIG: [...ids, "U0EXT"] },
      users: [...users, outsider],
    });
    const members = await slackMembers({ token: "x", fetch: slack.fetch, botUserId: "U0AGENT" })(
      room("slack:T0ACME:C0BIG"),
    );
    expect(members?.filter((m) => m.kind !== "member").map((m) => [m.principal.id, m.kind])).toEqual([
      ["U0EXT", "outside"],
    ]);
    expect(count(slack)["users.info"]).toBe(1);
  });

  it("takes people from the app's own directory, and asks Slack only who is in the channel", async () => {
    const { ids, tables } = big();
    const slack = fakeSlack(tables);
    const asked: Array<[number, string]> = [];
    const members = await slackMembers({
      token: "x",
      fetch: slack.fetch,
      botUserId: "U0AGENT",
      directory: (wanted, workspace) => {
        asked.push([wanted.length, workspace]);
        return Object.fromEntries(
          wanted.map((id) => [id, { email: `${id}@acme.test`, kind: id === "U0P7" ? "guest" : "member" }]),
        );
      },
    })(room("slack:T0ACME:C0BIG"));
    expect(members?.map((m) => m.principal.id)).toEqual(ids);
    expect(members?.filter((m) => m.kind === "guest").map((m) => m.principal.id)).toEqual(["U0P7"]);
    expect(count(slack)).toEqual({ "conversations.members": 1 });
    expect(asked).toEqual([[200, "T0ACME"]]);
  });

  it("asks Slack about anyone the directory doesn't know, and about everyone when it fails", async () => {
    const tables = {
      channels: { C0MIX: ["U0ANA", "U0BOB", "U0GUS"] },
      users: slackUsers,
    };
    const run = async (directory: NonNullable<Parameters<typeof slackMembers>[0]["directory"]>) => {
      const slack = fakeSlack(tables);
      const members = await slackMembers({ token: "x", fetch: slack.fetch, botUserId: "U0AGENT", directory })(
        room("slack:T0ACME:C0MIX"),
      );
      return { kinds: members?.map((m) => m.kind), asked: count(slack)["users.info"] ?? 0 };
    };
    expect(await run(() => ({ U0ANA: { email: "ana@acme.test", kind: "member" } }))).toEqual({
      kinds: ["member", "member", "guest"],
      asked: 2,
    });
    const down = () => Promise.reject(new Error("directory down"));
    expect(await run(down)).toEqual({ kinds: ["member", "member", "guest"], asked: 3 });
  });

  it("counts a directory entry it can't place as someone from outside", async () => {
    const slack = fakeSlack({ channels: { C0MIX: ["U0A", "U0B", "U0C", "U0D"] }, users: [] });
    const members = await slackMembers({
      token: "x",
      fetch: slack.fetch,
      botUserId: "U0AGENT",
      directory: () =>
        ({
          U0A: { kind: "member" },
          U0B: { email: "b@acme.test", kind: "staff" },
          U0C: { email: "c@acme.test" },
          U0D: { email: "d@acme.test", kind: "member", deleted: true },
          // biome-ignore lint/suspicious/noExplicitAny: a directory that gets it wrong
        }) as any,
    })(room("slack:T0ACME:C0MIX"));
    // Someone the directory says has left still reads the channel until Slack closes their account.
    expect(members?.map((m) => m.kind)).toEqual(["outside", "outside", "outside", "outside"]);
    expect(members?.[3]?.principal.email).toBe("U0D@slack.invalid");
  });

  it("doesn't take someone from another company for a colleague whose email they show", async () => {
    const posing = { id: "U0EVIL", team_id: "T0OTHER", profile: { email: "ana@acme.test" } };
    const slack = fakeSlack({ channels: { C0MIX: ["U0BOB", "U0EVIL"] }, users: [...slackUsers, posing] });
    const members = await slackMembers({ token: "x", fetch: slack.fetch, botUserId: "U0AGENT" })(
      room("slack:T0ACME:C0MIX"),
    );
    expect(members?.map((m) => [m.principal.email, m.kind])).toEqual([
      ["bob@acme.test", "member"],
      ["U0EVIL@slack.invalid", "outside"],
    ]);
  });

  it("stops on a page cursor that comes back, instead of asking forever", async () => {
    const page = { ok: true, members: ["U0ANA"], response_metadata: { next_cursor: "again" } };
    const looping: typeof fetch = async () => new Response(JSON.stringify(page));
    const members = slackMembers({ token: "x", fetch: looping, botUserId: "U0AGENT" });
    await expect(members(room("slack:T0ACME:C0X"))).rejects.toThrow(/same page cursor/);
  });

  describe("with a slow answer", () => {
    /** Runs `work` on a fake clock: how it ended and how long that took. */
    async function timed(work: () => unknown) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const started = Date.now();
        let ended: string | undefined;
        void Promise.resolve(work()).then(
          () => {
            ended = "answered";
          },
          (error: unknown) => {
            ended = String(error);
          },
        );
        while (ended === undefined && Date.now() - started < 120_000) await vi.advanceTimersByTimeAsync(500);
        return { ended, ms: Date.now() - started };
      } finally {
        vi.useRealTimers();
      }
    }

    it("asks Slack when the directory doesn't answer", async () => {
      const slack = fakeSlack({ channels: { C0TWO: ["U0ANA", "U0BOB"] }, users: slackUsers });
      const directory = () => new Promise<never>(() => {});
      const members = slackMembers({ token: "x", fetch: slack.fetch, botUserId: "U0AGENT", directory });
      const r = await timed(() => members(room("slack:T0ACME:C0TWO")));
      expect(r.ended).toBe("answered");
      expect(r.ms).toBeLessThanOrEqual(SLACK_TIMEOUT_MS + 500);
    });

    it("gives up on a big channel after MEMBERS_TIMEOUT_MS in all, not per person", async () => {
      const slack = fakeSlack({ ...big().tables, denied: ["users.list"] });
      const slow: typeof fetch = async (url, init) => {
        if (String(url).endsWith("users.info")) await new Promise((r) => setTimeout(r, 4_000));
        return slack.fetch(url, init);
      };
      const members = slackMembers({ token: "x", fetch: slow, botUserId: "U0AGENT" });
      const r = await timed(() => members(room("slack:T0ACME:C0BIG")));
      expect(r.ended).toMatch(/took longer than/);
      expect(r.ms).toBeLessThanOrEqual(MEMBERS_TIMEOUT_MS + SLACK_TIMEOUT_MS);
    });
  });

  it("waits and tries again once when Slack says to slow down, unless the wait is too long", async () => {
    const slack = fakeSlack({ channels: { C0TWO: ["U0ANA", "U0BOB"] }, users: slackUsers });
    const limited = (retryAfter: string): typeof fetch => {
      let first = true;
      return async (url, init) => {
        if (first && String(url).endsWith("/users.info")) {
          first = false;
          return new Response("", { status: 429, headers: { "retry-after": retryAfter } });
        }
        return slack.fetch(url, init);
      };
    };
    const members = (retryAfter: string) =>
      slackMembers({ token: "x", fetch: limited(retryAfter), botUserId: "U0AGENT" })(
        room("slack:T0ACME:C0TWO"),
      );
    expect(await members("0")).toHaveLength(2);
    await expect(members("30")).rejects.toThrow(/429/);
  });

  it("throws when Slack is down, so open-memory treats the members as unknown", async () => {
    const slack = fakeSlack({ channels: {}, users: slackUsers, down: true });
    await expect(slackMembers({ token: "x", fetch: slack.fetch })(room("slack:T0ACME:C0X"))).rejects.toThrow(
      /503/,
    );
  });

  it("doesn't answer for a room that isn't a Slack channel", async () => {
    const slack = fakeSlack({ channels: {}, users: slackUsers });
    expect(await slackMembers({ token: "x", fetch: slack.fetch })(room("discord:123"))).toBeUndefined();
    expect(slack.calls).toHaveLength(0);
  });

  it("reads the channel id from eve's space id", () => {
    expect(slackChannelId("slack:T0ACME:C0STAFF")).toBe("C0STAFF");
    expect(slackChannelId("slack:T0ACME:D0ANA")).toBe("D0ANA");
    expect(slackChannelId("discord:1:2")).toBeUndefined();
  });
});

describe("slackCallerKind", () => {
  it("takes the caller from the app's own directory too", async () => {
    const slack = fakeSlack({ channels: {}, users: slackUsers });
    const kind = slackCallerKind({
      token: "x",
      fetch: slack.fetch,
      directory: () => ({ U0ANA: { email: "ana@acme.test", kind: "guest" } }),
    });
    expect(await kind(caller("U0ANA"))).toBe("guest");
    expect(await kind(caller("U0BOB"))).toBe("member");
    expect(slack.calls.map((c) => c.params.user)).toEqual(["U0BOB"]);
  });
});

describe("slackChannels", () => {
  const ana = { id: "whatever", email: "Ana@acme.test", kind: "user" as const };
  const channels = { C0DEALS: ["U0ANA"], C0OPS: ["U0BOB"], G0THREE: ["U0ANA", "U0BOB"] };

  it("lists the channels a person is in now, found by email and never by the id they came with", async () => {
    const tables = { channels: { ...channels } as Record<string, string[]>, users: slackUsers };
    const slack = fakeSlack(tables);
    const channelsOf = slackChannels({ token: "x", fetch: slack.fetch });
    expect(await channelsOf({ ...ana, id: "U0BOB" })).toEqual([
      "slack:T0ACME:C0DEALS",
      "slack:T0ACME:G0THREE",
    ]);
    // Leaving a channel counts from the next message.
    tables.channels.C0DEALS = [];
    expect(await channelsOf(ana)).toEqual(["slack:T0ACME:G0THREE"]);
    expect(slack.calls.filter((c) => c.method === "users.lookupByEmail")).toHaveLength(1);
  });

  it("asks again who an email belongs to once a profile would have expired", async () => {
    const users = [{ id: "U0OLD", team_id: "T0ACME", profile: { email: "ana@acme.test" } }];
    const slack = fakeSlack({ channels: { C0HR: ["U0OLD"], C0NEW: ["U0NEW"] }, users });
    const channelsOf = slackChannels({ token: "x", fetch: slack.fetch, cacheMs: 0 });
    expect(await channelsOf(ana)).toEqual(["slack:T0ACME:C0HR"]);
    users[0] = { id: "U0NEW", team_id: "T0ACME", profile: { email: "ana@acme.test" } };
    expect(await channelsOf(ana)).toEqual(["slack:T0ACME:C0NEW"]);
  });

  it("uses people for the Slack id, so no lookup is needed", async () => {
    const slack = fakeSlack({ channels, users: slackUsers });
    await slackChannels({ token: "x", fetch: slack.fetch, people })(ana);
    expect(slack.calls.map((c) => c.method)).toEqual(["auth.test", "users.conversations"]);
  });

  it("goes without group DMs when the bot has no scope for them", async () => {
    const slack = fakeSlack({ channels, users: slackUsers, denied: ["mpim"] });
    const channelsOf = slackChannels({ token: "x", fetch: slack.fetch, people });
    expect(await channelsOf(ana)).toHaveLength(2);
    await channelsOf(ana);
    expect(slack.calls.filter((c) => c.method === "users.conversations")).toHaveLength(3);
  });

  it("puts someone who isn't in Slack in no channel, and throws when Slack can't say", async () => {
    const slack = fakeSlack({ channels, users: slackUsers });
    const channelsOf = slackChannels({ token: "x", fetch: slack.fetch });
    expect(await channelsOf({ id: "w", email: "web@acme.test", kind: "user" })).toEqual([]);
    const down = fakeSlack({ channels, users: slackUsers, down: true });
    await expect(slackChannels({ token: "x", fetch: down.fetch, people })(ana)).rejects.toThrow(/503/);
  });
});

describe("slackFindings", () => {
  const finding = (owner: string): Finding => ({
    check: "stale",
    owner,
    noteIds: ["n1"],
    message: '"<!channel> plan" cites a source that changed.',
  });

  it("DMs the owner by their Slack id", async () => {
    const slack = fakeSlack({ channels: {}, users: slackUsers });
    await slackFindings({ token: "x", fetch: slack.fetch, people })(finding("user:ana@acme.test"));
    const sent = slack.calls.find((c) => c.method === "chat.postMessage");
    expect(sent?.params.channel).toBe("U0ANA");
    // The message quotes note titles, which mustn't ping anyone.
    expect(sent?.params.text).toContain('"&lt;!channel&gt; plan" cites a source that changed');
  });

  it("throws for an owner it can't reach, so lint reports the finding again", async () => {
    const slack = fakeSlack({ channels: {}, users: slackUsers });
    const send = slackFindings({ token: "x", fetch: slack.fetch, people });
    await expect(send(finding("user:nobody@acme.test"))).rejects.toThrow();
    await expect(send(finding("group:memory:ops"))).rejects.toThrow();
  });
});

describe("Slack calls", () => {
  it("give up after SLACK_TIMEOUT_MS when Slack never answers, so recall narrows instead of hanging", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const never: typeof fetch = (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      let outcome: string | undefined;
      void Promise.resolve(
        slackMembers({ token: "x", fetch: never, people, botUserId: "U0AGENT" })(room("slack:T0ACME:C0MIX")),
      ).then(
        () => {
          outcome = "answered";
        },
        (error: unknown) => {
          outcome = String(error);
        },
      );
      await vi.advanceTimersByTimeAsync(SLACK_TIMEOUT_MS - 1);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(2);
      expect(outcome).toMatch(/conversations.members took longer than 5000 ms/);
    } finally {
      vi.useRealTimers();
    }
  });
});
