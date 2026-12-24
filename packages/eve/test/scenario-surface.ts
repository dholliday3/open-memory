import {
  type OpenMemory,
  OpenMemoryError,
  type OpenMemoryErrorCode,
  type Principal,
  Refusal,
  type RefusalCode,
  type Room,
  type SourceInput,
} from "@dholliday3/open-memory";
import type { Scenario, ScenarioCalls, ScenarioSurface } from "@dholliday3/open-memory-bench";
import { openMemoryProvider, RECALL_ID } from "../extension/lib/provider.js";
import { slackChannels, slackMembers } from "../extension/lib/slack.js";
import {
  bot,
  caller,
  fakeSlack,
  recallContext,
  runtime,
  schedule,
  slackChannel,
  slackDm,
  TEAM,
  toolsContext,
  web,
} from "./fakes.js";

/** A Slack id for a scenario name: `U` + name for people, `C` + name for channels. */
const slackId = (prefix: "U" | "C", name: string) =>
  `${prefix}${name.toUpperCase().replace(/[^A-Z0-9]/g, "")}`;
const OM_CODES: readonly string[] = ["config_error", "invalid_note", "bad_request"];

// biome-ignore lint/suspicious/noExplicitAny: tools are called the way eve calls them
type AnyTool = any;

/**
 * Runs scenario steps through the eve provider instead of the library: each person is a Slack user,
 * each channel a Slack channel whose members come from a fake Slack API, each DM a Slack DM and each web
 * chat eve's own channel. Writes, edits and searches go through the provider's tools, recalls through
 * its `turn.started` handler. What the library returned underneath is handed back to the runner, after
 * checking that the provider showed the model the same notes.
 *
 * Steps eve doesn't make go straight to the library and are counted in `direct`: an agent acting as a
 * person (eve has no such caller), a scheduled run that belongs to a person (in eve a schedule has no person,
 * so it's one of `apps`), pinning, which the tools don't offer, and a write with no sources at all, which eve can't make
 * because it always cites the conversation.
 */
export function eveSurface() {
  const stats = { viaEve: 0, direct: 0, directReasons: new Set<string>() };
  let livePeople: Scenario["people"] = {};

  const users = () => [
    { id: "U0AGENT", team_id: TEAM, is_bot: true },
    ...Object.entries(livePeople)
      .filter(([, p]) => p.agent === undefined && p.app === undefined)
      .map(([name, p]) => ({
        id: slackId("U", name),
        team_id: p.kind === "outside" ? "T0OTHER" : TEAM,
        ...(p.kind === "outside" ? { is_stranger: true } : {}),
        ...(p.kind === "guest" ? { is_restricted: true } : {}),
        profile: { email: p.email },
      })),
  ];

  const surface: ScenarioSurface = {
    channelId: (name) => `slack:${TEAM}:${slackId("C", name)}`,

    configure(options, scenario) {
      const tables = {
        /** Read each time: a scenario changes who is in a channel. */
        get channels() {
          return Object.fromEntries(
            Object.entries(scenario.rooms).flatMap(([name, r]) =>
              r.kind === "channel" && r.members
                ? [[slackId("C", name), ["U0AGENT", ...r.members.map((m) => slackId("U", m))]]]
                : [],
            ),
          );
        },
        get users() {
          return users();
        },
      };
      const slack = fakeSlack(tables);
      const api = { token: "xoxb-test", fetch: slack.fetch };
      return {
        ...options,
        members: slackMembers({ ...api, cacheMs: 0 }),
        channelsOf: slackChannels(api),
      };
    },

    bind(memory, _scenario, people) {
      livePeople = people;
      const last: { write?: unknown; edit?: unknown; recall?: unknown; search?: unknown } = {};
      const recorded = new Proxy(memory, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          if (key === "write" || key === "edit" || key === "recall" || key === "search")
            return async (input: unknown) => {
              const out = await (value as (i: unknown) => Promise<unknown>).call(target, input);
              last[key] = out;
              return out;
            };
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as OpenMemory;

      const slackPeople = () =>
        Object.fromEntries(
          Object.entries(people)
            .filter(([, p]) => p.agent === undefined && p.app === undefined)
            .map(([name, p]) => [slackId("U", name), { email: p.email, groups: p.groups ?? [] }]),
        );
      const runs = Object.keys(people).filter((name) => people[name]?.app);
      const provider = (run?: string) =>
        openMemoryProvider({
          memory: recorded,
          people: slackPeople(),
          app: (c) => run ?? runs.find((name) => slackId("U", name) === c.attributes.user_id),
        });

      const channelOf = (room: Room & { kind: "channel" }) =>
        slackChannel(room.id.split(":").pop() as string, room.visibility);
      /** The eve caller and conversation for a principal in a room, or why eve can't make one. */
      const eveOf = (
        principal: Principal,
        room: Room,
      ): { who: unknown; where: unknown; run?: string } | string => {
        if (principal.kind === "app") {
          if (room.kind === "scheduled") return { who: runtime, where: schedule, run: principal.id };
          if (room.kind !== "channel") return "a run in a person's own room";
          return { who: bot(slackId("U", principal.id)), where: channelOf(room) };
        }
        if (principal.kind !== "user") return "an agent acting for a person";
        const who = caller(slackId("U", principal.id));
        switch (room.kind) {
          case "dm":
            if (room.principal.id !== principal.id) return "someone in another person's DM";
            return { who, where: slackDm(`D${slackId("U", principal.id).slice(1)}`) };
          case "web":
            if (room.principal.id !== principal.id) return "someone in another person's web chat";
            return { who, where: web };
          case "channel":
            return { who, where: channelOf(room) };
          default:
            return "a person's scheduled run";
        }
      };

      const refuse = (out: { refused: string; message: string }): never => {
        if (OM_CODES.includes(out.refused))
          throw new OpenMemoryError(out.refused as OpenMemoryErrorCode, out.message);
        throw new Refusal(out.refused as RefusalCode, out.message);
      };
      const sourcesFor = (sources: SourceInput[] | undefined) =>
        // The provider cites the conversation itself; the runner's own room sources name it the library's way.
        (sources ?? [])
          .filter((s) => !s.uri.startsWith("conversation:"))
          .map((s) => ({
            uri: s.uri,
            ...(s.excerpt ? { excerpt: s.excerpt } : {}),
            ...(s.untrusted ? { untrusted: true } : {}),
          }));
      let calls = 0;
      const toolsFor = async (e: { who: unknown; where: unknown; run?: string }) => {
        const tools = await provider(e.run).tools?.(toolsContext(e.who, e.where));
        if (!tools) throw new Error("eve gave this person no memory tools here");
        return tools as Record<string, AnyTool>;
      };
      const direct = (reason: string) => {
        stats.direct++;
        stats.directReasons.add(reason);
      };
      const sameIds = (shownIds: string[], libraryIds: string[], what: string) => {
        if (shownIds.join(",") !== libraryIds.join(","))
          throw new Error(
            `eve showed ${what} [${shownIds.join(", ")}], the library returned [${libraryIds.join(", ")}]`,
          );
      };

      const calls_: ScenarioCalls = {
        async write(input) {
          const e = eveOf(input.principal, input.room);
          const why =
            typeof e === "string"
              ? e
              : input.pinned
                ? "pinning a note"
                : (input.sources ?? []).length === 0
                  ? "a note with no sources (through eve the conversation is always a source, by design)"
                  : undefined;
          if (why || typeof e === "string") {
            direct(why ?? "");
            return memory.write(input);
          }
          stats.viaEve++;
          const tools = await toolsFor(e);
          const out = await tools.write.execute(
            {
              title: input.title,
              body: input.body,
              ...(input.scope ? { scope: input.scope.startsWith("channel:") ? "channel" : input.scope } : {}),
              ...(input.inChannels ? { inChannels: true } : {}),
              sources: sourcesFor(input.sources),
              ...(input.entity ? { entity: input.entity } : {}),
              ...(input.tags ? { tags: input.tags } : {}),
              ...(input.duplicateOk ? { different: true } : {}),
            },
            { callId: input.operationId ?? `write-${++calls}` },
          );
          if (out.refused) refuse(out);
          const r = last.write as Awaited<ReturnType<OpenMemory["write"]>>;
          if (r.written) sameIds([out.note?.id], [r.note.id], "the written note");
          return r;
        },

        async edit(input) {
          const e = eveOf(input.principal, input.room);
          if (typeof e === "string") {
            direct(e);
            return memory.edit(input);
          }
          stats.viaEve++;
          const tools = await toolsFor(e);
          const version =
            input.expectedVersion ?? (await memory.config.storage.get(input.noteId))?.version ?? 1;
          const out = await tools.edit.execute(
            {
              noteId: input.noteId,
              version,
              ...(input.title ? { title: input.title } : {}),
              ...(input.body !== undefined ? { body: input.body } : {}),
              sources: sourcesFor(input.sources),
              ...(input.change ? { change: input.change } : {}),
              ...(input.inChannels !== undefined ? { inChannels: input.inChannels } : {}),
            },
            { callId: input.operationId ?? `edit-${++calls}` },
          );
          if (out.refused) refuse(out);
          const r = last.edit as Awaited<ReturnType<OpenMemory["edit"]>>;
          sameIds([out.note?.id], [r.note.id], "the edited note");
          return r;
        },

        async recall(input) {
          const e = eveOf(input.principal, input.room);
          if (typeof e === "string") {
            direct(e);
            return memory.recall(input);
          }
          stats.viaEve++;
          last.recall = undefined;
          const out = await provider(e.run).recall?.["turn.started"]?.(
            recallContext(e.who, e.where, input.query ?? ""),
          );
          const r = last.recall as Awaited<ReturnType<OpenMemory["recall"]>> | undefined;
          if (!r) throw new Error("eve recalled nothing for a person it should know");
          const messages = (out?.messages ?? []) as Array<{ id?: string; content: string }>;
          if (messages.length !== 1 || messages[0]?.id !== RECALL_ID)
            throw new Error("eve's recall isn't one record under the recall id");
          const content = messages[0].content;
          const shown = [...content.matchAll(/<note id="([^"]+)" version="\d+">\n([\s\S]*?)\n<\/note>/g)];
          sameIds(
            shown.map((m) => m[1] as string),
            r.notes.map((n) => n.note.id),
            "recalled notes",
          );
          for (const [i, n] of r.notes.entries())
            if (shown[i]?.[2] !== n.text) throw new Error(`eve changed the text of ${n.note.id}`);
          if (Boolean(r.index.trim()) !== content.includes(r.index.trim() || "\u0000"))
            throw new Error("eve's recall doesn't carry the library's index");
          return r;
        },

        async search(input) {
          const e = eveOf(input.principal, input.room);
          if (typeof e === "string") {
            direct(e);
            return memory.search(input);
          }
          stats.viaEve++;
          const tools = await toolsFor(e);
          const out = await tools.search.execute(
            { query: input.query, ...(input.limit ? { limit: input.limit } : {}) },
            { callId: `search-${++calls}` },
          );
          if (out.refused) refuse(out);
          const r = last.search as Awaited<ReturnType<OpenMemory["search"]>>;
          sameIds(
            (out.notes as Array<{ id: string }>).map((n) => n.id),
            r.map((h) => h.note.id),
            "search hits",
          );
          return r;
        },
      };
      return calls_;
    },
  };
  return { surface, stats };
}
