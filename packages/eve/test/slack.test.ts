import { type Finding, memoryStorage } from "@dholliday3/open-memory";
import { describe, expect, it, vi } from "vitest";
import { slackChannelId, slackFindings, slackMembers } from "../extension/lib/runtime.js";
import { SLACK_TIMEOUT_MS } from "../extension/lib/slack.js";
import { fakeSlack, people, slackUsers } from "./fakes.js";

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
