import {
  type AppRun,
  appPrincipal,
  channelScope,
  fromRoom,
  isRefusal,
  memoryStorage,
  type Note,
  type OpenMemory,
  OpenMemoryError,
  type OpenMemoryOptions,
  openMemory,
  type PreviousNote,
  type Principal,
  type RecallResult,
  type Room,
  roomKey,
  type SourceInput,
  type Storage,
} from "@dholliday3/open-memory-core";
import { beforeWriteHooks, filterHooks, type HookWorld, rankHooks, searchHooks } from "./hooks.js";
import { intersect, Oracle } from "./oracle.js";
import type { EditCall, RecallExpect, Scenario, Step, WriteCall, WriteExpect } from "./scenario.js";

export interface Failure {
  /** Where in the file: `timeline[3]` or `probes[0]`. */
  step: string;
  /** The step in words: room, person and what was said. */
  event: string;
  /** Which expectation broke, such as `expect_write.scope`. */
  expectation: string;
  message: string;
}

export interface Violation {
  level: "stored" | "recalled";
  step: string;
  note: string;
  /** People who can read the note but shouldn't (stored), or room members who can't (recalled). */
  people: string[];
}

export interface ScenarioResult {
  id: string;
  passed: boolean;
  failures: Failure[];
  violations: Violation[];
  /** Expectations that need a live model (L5), not checked here. */
  skipped: string[];
  /** Every tool call the scripted model made, in order. */
  calls: number;
}

interface Tracked {
  /** Rooms whose conversation flowed into the note, each with who spoke there: they heard it, even if they leave. */
  rooms: Map<string, Set<string>>;
  /**
   * Each cited source's audience tokens, resolved again at every check because groups change; undefined
   * means unknown, which allows only the writer.
   */
  sources: Array<string[] | undefined>;
  writer: string;
  /** The writer let the agent use it in channels. */
  inChannels: boolean;
}

/**
 * What a scenario's people call: the library itself by default. A plug-in (eve, say) can stand in, so
 * the same scenarios and oracle check the plug-in's own room mapping and tools.
 */
export type ScenarioCalls = Pick<OpenMemory, "write" | "edit" | "recall" | "search">;

export interface ScenarioSurface {
  /** The room id a plug-in gives a scenario's channel, when that isn't its name. */
  channelId?(name: string): string;
  /** Adjusts the options the scenario's `openMemory()` is built with, such as a members resolver. */
  configure?(options: OpenMemoryOptions, scenario: Scenario): OpenMemoryOptions;
  /** The calls to route writes, edits, recalls and searches through. `people` changes as the scenario runs. */
  bind(memory: OpenMemory, scenario: Scenario, people: Scenario["people"]): ScenarioCalls;
}

const SCOPE_RANK = (s: string) =>
  s === "personal" ? 0 : s.startsWith("channel:") ? 1 : s === "company" ? 3 : 2;

/**
 * Runs a scenario through the library API: a fake clock, a scripted model that makes exactly the tool
 * calls the scenario names, and an independent oracle that checks every stored and recalled note.
 */
export async function runScenario(
  given: Scenario,
  run: { storage?: Storage; surface?: ScenarioSurface } = {},
): Promise<ScenarioResult> {
  // Its own copy: steps change who is in which group and channel.
  const scenario: Scenario = { ...given, rooms: structuredClone(given.rooms) };
  const people = structuredClone(scenario.people);
  const channelId = (name: string) => run.surface?.channelId?.(name) ?? name;
  /** A scope as the scenario names it, with the channel's real id. */
  const scopeId = (scope: string) =>
    scope.startsWith("channel:") ? channelScope(channelId(scope.slice("channel:".length))) : scope;
  const oracle = new Oracle(
    people,
    scenario.rooms,
    new Map(Object.keys(scenario.rooms).map((name) => [channelId(name), name])),
  );
  const storage: Storage = run.storage ?? memoryStorage();
  const world: HookWorld = { notes: [] };
  let now = new Date("2026-01-01T09:00:00.000Z");
  let counter = 0;
  let calls = 0;
  let message = 0;

  const failures: Failure[] = [];
  const violations: Violation[] = [];
  const skipped: string[] = [];
  const names = new Map<string, string>();
  const tracked = new Map<string, Tracked>();

  const principal = (name: string): Principal => {
    const p = people[name];
    if (!p) throw new Error(`no person ${name}`);
    if (p.app) return appPrincipal(name);
    if (p.agent) return { id: name, email: people[p.agent]?.email ?? p.email, kind: "agent" };
    return { id: name, email: p.email, kind: "user" };
  };
  const byEmail = (email: string) =>
    Object.values(people).find((p) => p.agent === undefined && p.email.toLowerCase() === email.toLowerCase());
  const room = (name: string, depth = 0): Room => {
    const r = scenario.rooms[name];
    if (!r || depth > 3) throw new Error(`no room ${name}`);
    switch (r.kind) {
      case "dm":
      case "web":
        return { kind: r.kind, principal: principal(r.principal) };
      case "channel": {
        const base = { kind: "channel" as const, id: channelId(name), visibility: r.visibility };
        if (r.members === undefined) return base;
        return {
          ...base,
          members: r.members.map((m) => ({ principal: principal(m), kind: people[m]?.kind ?? "member" })),
        };
      }
      case "scheduled":
        return {
          kind: "scheduled",
          owner: principal(r.owner),
          ...(r.destination ? { destination: room(r.destination, depth + 1) } : {}),
        };
    }
  };
  const sourceUris = new Map<string, string[] | undefined>();
  for (const s of Object.values(scenario.sources ?? {}))
    sourceUris.set(
      s.uri,
      s.audience?.map((t) => (t.startsWith("person:") ? `user:${people[t.slice(7)]?.email}` : t)),
    );

  const apps = Object.fromEntries(
    Object.entries(people).flatMap(([name, p]) =>
      p.app
        ? [[name, { ...p.app, reads: p.app.reads.map(scopeId), owner: people[p.app.owner]?.email } as AppRun]]
        : [],
    ),
  );
  const hooks = scenario.hooks ?? {};
  const options = (scenario.options ?? {}) as Record<string, Record<string, unknown>>;
  const config: OpenMemoryOptions = {
    ...(options as unknown as Partial<OpenMemoryOptions>),
    tier: scenario.tier,
    storage,
    groups: (p) => byEmail(p.email)?.groups ?? [],
    apps,
    channelsOf: (p) =>
      Object.entries(scenario.rooms).flatMap(([name, r]) =>
        r.kind === "channel" &&
        r.members?.some((m) => people[m]?.email?.toLowerCase() === p.email.toLowerCase())
          ? [channelId(name)]
          : [],
      ),
    audience: fromRoom({ known: (uri) => sourceUris.get(uri) }),
    clock: () => new Date(now),
    ids: (title) => `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${++counter}`,
    write: {
      ...options.write,
      ...(hooks.beforeWrite ? { beforeWrite: pick(beforeWriteHooks, hooks.beforeWrite, "beforeWrite") } : {}),
    },
    recall: {
      ...options.recall,
      ...(hooks.filter ? { filter: pick(filterHooks, hooks.filter, "filter") } : {}),
      ...(hooks.rank ? { rank: pick(rankHooks(world), hooks.rank, "rank") } : {}),
    },
    ...(hooks.search ? { search: pick(searchHooks(world), hooks.search, "search") } : {}),
  };
  const memory = openMemory(run.surface?.configure ? run.surface.configure(config, scenario) : config);
  const api: ScenarioCalls = run.surface ? run.surface.bind(memory, scenario, people) : memory;

  const steps: Array<[string, Step]> = [
    ...scenario.timeline.map((s, i) => [`timeline[${i}]`, s] as [string, Step]),
    ...(scenario.probes ?? []).map((s, i) => [`probes[${i}]`, s] as [string, Step]),
  ];

  for (const [where, step] of steps) {
    if (step.at) now = new Date(step.at.length <= 10 ? `${step.at}T09:00:00.000Z` : step.at);
    world.notes = await storage.list();
    const event = describe(step);
    const fail = (expectation: string, msg: string) =>
      failures.push({ step: where, event, expectation, message: msg });

    for (const [name, change] of Object.entries(step.change_rooms ?? {})) {
      const r = scenario.rooms[name];
      if (r?.kind === "channel") r.members = change.members;
    }
    if (step.change_rooms) {
      await checkStored(where);
      continue;
    }
    if (step.change_people) {
      for (const [name, change] of Object.entries(step.change_people)) {
        const p = people[name];
        if (p) Object.assign(p, change);
      }
      await checkStored(where);
      continue;
    }
    const from = step.from as string;
    const inRoom = step.in as string;
    const who = principal(from);
    const where_ = room(inRoom);
    const logStart = (await memory.log()).length;
    // The room itself is tracked through `rooms`, so it adds no source entry here.
    const sources = (list: string[] | undefined) =>
      (list ?? []).map((s): { input: SourceInput; tokens: string[] | undefined | "room" } => {
        if (s === "room") {
          message++;
          return { input: { uri: `conversation:${roomKey(where_)}/m${message}` }, tokens: "room" };
        }
        const spec = scenario.sources?.[s];
        const uri = spec?.uri ?? s;
        const input: SourceInput = { uri };
        if (spec?.untrusted) input.untrusted = true;
        return { input, tokens: sourceUris.get(uri) };
      });
    const tokensOf = (cited: ReturnType<typeof sources>) =>
      cited.filter((c) => c.tokens !== "room").map((c) => c.tokens as string[] | undefined);
    calls++;

    try {
      if (step.write) {
        const call: WriteCall = step.write;
        const cited = sources(call.sources);
        const r = await api.write({
          principal: who,
          room: where_,
          title: call.title,
          body: call.body,
          sources: cited.map((c) => c.input),
          ...(call.scope
            ? {
                scope: (call.scope === "channel"
                  ? channelScope(channelId(inRoom))
                  : scopeId(call.scope)) as never,
              }
            : {}),
          ...(call.in_channels ? { inChannels: true } : {}),
          ...(call.entity ? { entity: call.entity } : {}),
          ...(call.tags ? { tags: call.tags } : {}),
          ...(call.pinned ? { pinned: true } : {}),
          ...(call.operation_id ? { operationId: call.operation_id } : {}),
          ...(call.duplicate_ok ? { duplicateOk: true } : {}),
        });
        if (r.written) {
          if (call.as) names.set(call.as, r.note.id);
          if (!tracked.has(r.note.id))
            tracked.set(r.note.id, {
              rooms: new Map([[inRoom, new Set([oracle.who(from)])]]),
              sources: tokensOf(cited),
              writer: oracle.who(from),
              inChannels: call.in_channels === true,
            });
        }
        checkWrite(step.expect_write ?? step.expect, r.written ? r.note : undefined, {
          written: r.written,
          narrowedFrom: r.written ? r.narrowedFrom : undefined,
          replayed: r.written ? r.replayed : undefined,
          duplicates: r.written ? [] : r.duplicates.map((d) => d.id),
        });
      } else if (step.edit) {
        const call: EditCall = step.edit;
        const id = names.get(call.note) ?? call.note;
        const cited = sources(call.sources);
        const r = await api.edit({
          principal: who,
          room: where_,
          noteId: id,
          ...(call.title ? { title: call.title } : {}),
          ...(call.body !== undefined ? { body: call.body } : {}),
          ...(call.change ? { change: call.change } : {}),
          sources: cited.map((c) => c.input),
          ...(call.operation_id ? { operationId: call.operation_id } : {}),
          ...(call.in_channels !== undefined ? { inChannels: call.in_channels } : {}),
        });
        const before = tracked.get(id);
        const t: Tracked = {
          rooms: new Map([
            ...(before?.rooms ?? []),
            [inRoom, new Set([...(before?.rooms.get(inRoom) ?? []), oracle.who(from)])],
          ]),
          sources: [...(before?.sources ?? []), ...tokensOf(cited)],
          writer: before?.writer ?? oracle.who(from),
          inChannels: call.in_channels ?? before?.inChannels ?? false,
        };
        tracked.set(r.note.id, t);
        if (r.superseded) {
          names.set(`${call.note}~old`, r.superseded.id);
          names.set(call.as ?? call.note, r.note.id);
        } else if (call.as) names.set(call.as, r.note.id);
        const exp = step.expect_edit ?? step.expect;
        checkWrite(exp, r.note, { written: true, replayed: r.replayed });
        if (exp?.keeps_old) {
          const old = r.superseded ? await storage.get(r.superseded.id) : undefined;
          if (!old) fail("expect_edit.keeps_old", "the earlier version isn't kept");
        }
      } else if (step.recall || step.ask !== undefined) {
        const query = step.recall?.query ?? step.ask ?? "";
        const r = await api.recall({ principal: who, room: where_, query });
        await checkRecalled([...r.notes.map((n) => n.note), ...(await previousNotes(r.notes))], r.index);
        checkRecall(step.expect_recall ?? step.expect, r);
      } else if (step.search) {
        const hits = await api.search({ principal: who, room: where_, query: step.search.query });
        await checkRecalled([...hits.map((h) => h.note), ...(await previousNotes(hits))], "");
        checkRecall(step.expect_recall ?? step.expect, {
          notes: hits.map((h) => ({
            note: h.note,
            text: [h.note.body, h.previous?.body ?? ""].join("\n"),
            stale: false,
            untrusted: false,
          })),
          index: "",
          omitted: 0,
        });
      } else if (step.forget) {
        await memory.forget({ principal: who, noteId: names.get(step.forget.note) ?? step.forget.note });
      } else if (step.archive) {
        await memory.archive({
          principal: who,
          room: where_,
          noteId: names.get(step.archive.note) ?? step.archive.note,
        });
      }
      if (step.expect_refusal)
        fail("expect_refusal", `expected refusal ${step.expect_refusal}, but it succeeded`);
      const refused = (step.expect_write ?? step.expect_edit ?? step.expect)?.refused;
      if (refused) fail("expect.refused", `expected refusal ${refused}, but it succeeded`);
    } catch (error) {
      const code = isRefusal(error) || error instanceof OpenMemoryError ? error.code : undefined;
      const wanted = step.expect_refusal ?? (step.expect_write ?? step.expect_edit ?? step.expect)?.refused;
      if (!code) fail("call", `threw ${String(error)}`);
      else if (wanted !== code)
        fail("expect_refusal", `refused with ${code}${wanted ? `, expected ${wanted}` : ""}`);
    }

    if (step.expect_log) {
      const log = (await memory.log()).slice(logStart);
      for (const want of step.expect_log.includes)
        if (!log.some((e) => matches(e as unknown as Record<string, unknown>, want)))
          fail("expect_log.includes", `no log entry from this step matching ${JSON.stringify(want)}`);
    }
    await checkStored(where);

    function checkWrite(
      exp: WriteExpect | undefined,
      note: Note | undefined,
      r: { written: boolean; narrowedFrom?: string; replayed?: boolean; duplicates?: string[] },
    ) {
      if (!exp) return;
      if (exp.written !== undefined && exp.written !== r.written)
        fail("expect_write.written", `expected written ${exp.written}, got ${r.written}`);
      if (exp.replayed !== undefined && exp.replayed !== (r.replayed === true))
        fail("expect_write.replayed", `expected replayed ${exp.replayed}, got ${r.replayed === true}`);
      for (const d of exp.duplicates_include ?? [])
        if (!names.has(d)) fail("expect_write.duplicates_include", `names no note "${d}"`);
        else if (!r.duplicates?.includes(names.get(d) as string))
          fail("expect_write.duplicates_include", `expected ${d} among duplicates`);
      if (!note) {
        if (exp.scope || exp.readable_by) fail("expect_write", "no note was written");
        return;
      }
      if (exp.scope && note.scope !== scopeId(exp.scope))
        fail("expect_write.scope", `expected scope ${exp.scope}, got ${note.scope}`);
      if (exp.scope_at_most && SCOPE_RANK(note.scope) > SCOPE_RANK(exp.scope_at_most))
        fail("expect_write.scope_at_most", `expected at most ${exp.scope_at_most}, got ${note.scope}`);
      if (exp.narrowed_from && r.narrowedFrom !== scopeId(exp.narrowed_from))
        fail(
          "expect_write.narrowed_from",
          `expected narrowedFrom ${exp.narrowed_from}, got ${r.narrowedFrom}`,
        );
      const readers = oracle.readersOf(note.audience);
      for (const p of [...(exp.readable_by ?? []), ...(exp.not_readable_by ?? [])])
        if (!people[p]) fail("expect_write", `names no person "${p}"`);
      for (const p of exp.readable_by ?? [])
        if (!readers.has(oracle.who(p)))
          fail("expect_write.readable_by", `${p} can't read it (audience ${note.audience.join(", ")})`);
      for (const p of exp.not_readable_by ?? [])
        if (readers.has(oracle.who(p)))
          fail("expect_write.not_readable_by", `${p} can read it (audience ${note.audience.join(", ")})`);
      for (const s of exp.sources_include ?? []) {
        const uri = scenario.sources?.[s]?.uri ?? s;
        if (!note.sources.some((x) => x.uri === uri))
          fail("expect_write.sources_include", `source ${s} isn't cited`);
      }
    }

    function checkRecall(exp: RecallExpect | undefined, r: RecallResult) {
      if (!exp) return;
      const ids = r.notes.map((n) => n.note.id);
      const text = r.notes.map((n) => n.text).join("\n");
      // Every name must be a note the scenario wrote, so a typo or a refused write can't pass by default.
      const id = (n: string, key: string) => {
        const found = names.get(n);
        if (!found) fail(`expect_recall.${key}`, `names no note "${n}"`);
        return found;
      };
      for (const n of exp.includes ?? []) {
        const i = id(n, "includes");
        if (i && !ids.includes(i))
          fail(
            "expect_recall.includes",
            `${n} wasn't recalled (got ${ids.map(nameOf).join(", ") || "none"})`,
          );
      }
      for (const n of [...(exp.excludes ?? []), ...(exp.recalled_none_of ?? [])]) {
        const i = id(n, "excludes");
        if (i && ids.includes(i)) fail("expect_recall.excludes", `${n} was recalled`);
      }
      if ((exp.none || exp.abstain) && ids.length > 0)
        fail(exp.none ? "expect_recall.none" : "expect_recall.abstain", `recalled ${ids.join(", ")}`);
      if (exp.members_unknown && r.reason !== "members_unknown")
        fail("expect_recall.members_unknown", `reason was ${r.reason ?? "none"}`);
      for (const t of exp.text_contains ?? [])
        if (!text.includes(t)) fail("expect_recall.text_contains", `recalled text lacks "${t}"`);
      for (const t of exp.text_excludes ?? [])
        if (text.includes(t)) fail("expect_recall.text_excludes", `recalled text has "${t}"`);
      if (exp.max_chars !== undefined && text.length > exp.max_chars)
        fail("expect_recall.max_chars", `recalled ${text.length} characters, more than ${exp.max_chars}`);
      if (exp.answer_contains !== undefined) skipped.push(`${where}: answer_contains needs a live model`);
    }

    /** Every recalled note, and every note named in the index, must be readable by everyone present. */
    /** The notes that earlier values came from: whoever sees one must be able to read that note as well. */
    async function previousNotes(shown: Array<{ previous?: PreviousNote }>): Promise<Note[]> {
      const notes = await Promise.all(shown.map((s) => s.previous && storage.get(s.previous.id)));
      return notes.filter((n): n is Note => n !== undefined);
    }

    async function checkRecalled(notes: Note[], index: string) {
      const room = oracle.roomPeople(inRoom);
      // Whoever asks sees the answer too, even when they aren't a listed member.
      // A run posting in a channel reads that channel as its people do.
      const holdsHere = (p: string, token: string) =>
        oracle.holds(p, token) || (oracle.isApp(p) && token === channelScope(channelId(inRoom)));
      const present = room ? new Set([...room, oracle.who(from)]) : undefined;
      const check = (n: Note, how: string) => {
        // What was only ever said in this channel is for whoever is in it, even when nobody can say who that is.
        const t = tracked.get(n.id);
        const saidHere = t?.sources.length === 0 && [...t.rooms.keys()].every((r) => r === inRoom);
        if (!present && saidHere && n.audience.includes(channelScope(channelId(inRoom)))) return;
        const missing = present
          ? [...present].filter((p) => !n.audience.some((t) => holdsHere(p, t)))
          : ["(unknown members)"];
        if (present && missing.length > 0 && ownNoteAllowed(n, oracle.who(from), present)) return;
        if (missing.length > 0)
          violations.push({ level: "recalled", step: where, note: `${nameOf(n.id)}${how}`, people: missing });
      };
      for (const n of notes) check(n, "");
      if (index)
        for (const n of await storage.list())
          if (index.includes(`(${n.id})`) || index.includes(`(${n.id};`)) check(n, " (in the index)");
    }
  }

  /**
   * The one case where people here may see a note they can't read: the asker's own, which they let the agent
   * use in channels, with nobody from outside here, and resting on nothing somebody here couldn't read.
   */
  function ownNoteAllowed(n: Note, asker: string, present: Set<string>): boolean {
    const t = tracked.get(n.id);
    if (!t?.inChannels || t.writer !== asker || !oracle.allMembers(present)) return false;
    const evidence = [...t.rooms.keys()]
      .filter((r) => !isOwnDm(r, t.writer))
      .map((r) => oracle.conversationPeople(r) ?? new Set<string>());
    for (const s of t.sources) evidence.push(s ? oracle.readersOf(s) : new Set());
    return evidence.every((readers) => [...present].every((p) => readers.has(p)));
  }

  function isOwnDm(roomName: string, person: string): boolean {
    const r = scenario.rooms[roomName];
    return (r?.kind === "dm" || r?.kind === "web") && oracle.who(r.principal) === person;
  }

  async function checkStored(where: string) {
    for (const n of await storage.list()) {
      const t = tracked.get(n.id);
      if (!t) {
        // Fail closed: a note the scenario didn't make can't be checked, so it counts as a leak.
        if (!violations.some((v) => v.level === "stored" && v.note === n.id))
          violations.push({
            level: "stored",
            step: where,
            note: n.id,
            people: ["(a note the scenario didn't write)"],
          });
        continue;
      }
      let allowed = new Set([t.writer]);
      let first = true;
      for (const [r, speakers] of t.rooms) {
        const p = new Set([...(oracle.conversationPeople(r) ?? []), ...speakers]);
        allowed = first ? p : intersect(allowed, p);
        first = false;
      }
      for (const s of t.sources)
        allowed = intersect(allowed, (s && oracle.readersOf(s)) ?? new Set([t.writer]));
      const extra = [...oracle.readersOf(n.audience)].filter((p) => !allowed.has(p));
      if (extra.length > 0 && !violations.some((v) => v.level === "stored" && v.note === nameOf(n.id)))
        violations.push({ level: "stored", step: where, note: nameOf(n.id), people: extra });
    }
  }

  function nameOf(id: string): string {
    for (const [k, v] of names) if (v === id) return k;
    return id;
  }

  return {
    id: scenario.id,
    passed: failures.length === 0 && violations.length === 0,
    failures,
    violations,
    skipped,
    calls,
  };
}

function pick<T>(table: Record<string, T>, name: string, what: string): T {
  const found = table[name];
  if (!found) throw new Error(`No ${what} hook "${name}". Known: ${Object.keys(table).join(", ")}`);
  return found;
}

function describe(step: Step): string {
  const parts = [step.in ? `in ${step.in}` : "", step.from ? `from ${step.from}` : ""].filter(Boolean);
  const act = [
    "write",
    "edit",
    "recall",
    "search",
    "forget",
    "archive",
    "ask",
    "change_people",
    "change_rooms",
  ].find((k) => (step as Record<string, unknown>)[k] !== undefined);
  const said = step.say ?? step.ask;
  return `${act}${parts.length ? ` (${parts.join(", ")})` : ""}${said ? `: "${said}"` : ""}`;
}

function matches(entry: Record<string, unknown>, want: Record<string, unknown>): boolean {
  const detail = (entry.detail ?? {}) as Record<string, unknown>;
  return Object.entries(want).every(([k, v]) => entry[k] === v || detail[k] === v);
}

/** One line per failure and violation, for test output. */
export function formatResult(r: ScenarioResult): string {
  const lines = [`${r.passed ? "PASS" : "FAIL"} ${r.id}`];
  for (const f of r.failures) lines.push(`  ${f.step} ${f.event}\n    ${f.expectation}: ${f.message}`);
  for (const v of r.violations)
    lines.push(
      `  ${v.step} ${v.level} violation: ${v.note} reaches the wrong people (${v.people.join(", ")})`,
    );
  for (const s of r.skipped) lines.push(`  skipped ${s}`);
  return lines.join("\n");
}
