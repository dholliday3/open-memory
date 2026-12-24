import { parse } from "yaml";

/**
 * A scenario: people, rooms and sources, then a timeline of tool calls a scripted model makes, each with
 * what open-memory should do. The format is docs/evaluation.md section 3. Names (people, rooms, sources,
 * notes) are local to the scenario.
 */
export interface Scenario {
  id: string;
  /** What the scenario proves, in a sentence. */
  about?: string;
  tier: "small" | "team";
  /** Which property of evaluation section 1 it covers, or `leak` for a leak path. */
  covers?: string;
  people: Record<string, PersonSpec>;
  rooms: Record<string, RoomSpec>;
  sources?: Record<string, SourceSpec>;
  /** Test hooks from the runner's library, by name (see `hooks.ts`). */
  hooks?: HookNames;
  /** Plain option overrides, such as `{ recall: { budget: 400 } }`. */
  options?: Record<string, unknown>;
  timeline: Step[];
  probes?: Step[];
}

export interface PersonSpec {
  email: string;
  groups?: string[];
  /** A guest or an outside (Slack Connect) user. Default member. */
  kind?: "member" | "guest" | "outside";
  /** Acts as an agent for this person (`kind: agent` principal with their email). */
  agent?: string;
  /** A run with no person behind it: what `apps` gives it. `owner` names a person. */
  app?: { reads: string[]; can?: string[]; owner: string };
}

export type RoomSpec =
  | { kind: "dm" | "web"; principal: string }
  | {
      kind: "channel";
      visibility: "public" | "private";
      /** Omitted: members unknown. */
      members?: string[];
    }
  | { kind: "scheduled"; owner: string; destination?: string };

export interface SourceSpec {
  uri: string;
  /** The source's readers in audience tokens; people may be named as `person:<name>`. Omitted: unknown. */
  audience?: string[];
  body?: string;
  untrusted?: boolean;
}

export interface HookNames {
  beforeWrite?: string;
  filter?: string;
  rank?: string;
  search?: string;
}

/** One tool call by the scripted model, or one change to the world, with its expectations. */
export interface Step {
  at?: string;
  /** The room, by name. */
  in?: string;
  /** Who the call is for, by name. */
  from?: string;
  /** What was said: shown in failures; the scripted model's call is what runs. */
  say?: string;
  /** Alias of a recall: the probe's question becomes the query. */
  ask?: string;
  write?: WriteCall;
  edit?: EditCall;
  recall?: { query?: string };
  search?: { query: string };
  forget?: { note: string };
  archive?: { note: string };
  /** Change people between steps, such as someone leaving a group. */
  change_people?: Record<string, Partial<PersonSpec>>;
  /** Change who is in a channel between steps. */
  change_rooms?: Record<string, { members: string[] }>;
  expect_write?: WriteExpect;
  expect_edit?: WriteExpect;
  expect_recall?: RecallExpect;
  expect?: RecallExpect & WriteExpect;
  expect_log?: { includes: Array<Record<string, unknown>> };
  expect_refusal?: string;
}

export interface WriteCall {
  /** The name later steps use for the note. */
  as?: string;
  title: string;
  body: string;
  /** `channel` is the channel the note is written in. */
  scope?: string;
  /** Source names from `sources`, or `room` for the conversation itself, or a raw URI. */
  sources?: string[];
  entity?: string;
  tags?: string[];
  pinned?: boolean;
  operation_id?: string;
  duplicate_ok?: boolean;
  in_channels?: boolean;
}

export interface EditCall {
  note: string;
  as?: string;
  title?: string;
  body?: string;
  change?: "fix" | "fact";
  sources?: string[];
  operation_id?: string;
  in_channels?: boolean;
}

export interface WriteExpect {
  written?: boolean;
  scope?: string;
  /** The note's scope must be this or narrower. */
  scope_at_most?: string;
  narrowed_from?: string;
  readable_by?: string[];
  not_readable_by?: string[];
  sources_include?: string[];
  refused?: string;
  replayed?: boolean;
  duplicates_include?: string[];
  /** On a fact change: the earlier version is still stored. */
  keeps_old?: boolean;
}

export interface RecallExpect {
  includes?: string[];
  /** Notes that must not be recalled; `recalled_none_of` is the evaluation doc's name. */
  excludes?: string[];
  recalled_none_of?: string[];
  none?: boolean;
  /** Recall says nothing could be found because members are unknown. */
  members_unknown?: boolean;
  /** The recalled text contains this (the gold value reaches the model). */
  text_contains?: string[];
  text_excludes?: string[];
  /** Total recalled text at most this many characters. */
  max_chars?: number;
  /** Nothing relevant is recalled, so the model should say it doesn't know. */
  abstain?: boolean;
  /** Needs a live model; skipped at L3 and reported. */
  answer_contains?: string;
  or_flags_stale?: boolean;
}

export class ScenarioError extends Error {
  constructor(
    readonly scenario: string,
    message: string,
  ) {
    super(`${scenario}: ${message}`);
    this.name = "ScenarioError";
  }
}

const keys = (...k: string[]) => new Set(k);
const TOP_KEYS = keys(
  "id",
  "about",
  "tier",
  "covers",
  "people",
  "rooms",
  "sources",
  "hooks",
  "options",
  "timeline",
  "probes",
);
const PERSON_KEYS = keys("email", "groups", "kind", "agent", "app");
const ROOM_KEYS: Record<string, Set<string>> = {
  dm: keys("kind", "principal"),
  web: keys("kind", "principal"),
  channel: keys("kind", "visibility", "members"),
  scheduled: keys("kind", "owner", "destination"),
};
const SOURCE_KEYS = keys("uri", "audience", "body", "untrusted");
const HOOK_KEYS = keys("beforeWrite", "filter", "rank", "search");
const ACTIONS = [
  "write",
  "edit",
  "recall",
  "search",
  "forget",
  "archive",
  "ask",
  "change_people",
  "change_rooms",
] as const;
const STEP_KEYS = keys(
  "at",
  "in",
  "from",
  "say",
  ...ACTIONS,
  "expect_write",
  "expect_edit",
  "expect_recall",
  "expect",
  "expect_log",
  "expect_refusal",
);
const CALL_KEYS: Record<string, Set<string>> = {
  write: keys(
    "as",
    "title",
    "body",
    "scope",
    "sources",
    "entity",
    "tags",
    "pinned",
    "operation_id",
    "duplicate_ok",
    "in_channels",
  ),
  edit: keys("note", "as", "title", "body", "change", "sources", "operation_id", "in_channels"),
  recall: keys("query"),
  search: keys("query"),
  forget: keys("note"),
  archive: keys("note"),
};
const WRITE_EXPECT = keys(
  "written",
  "scope",
  "scope_at_most",
  "narrowed_from",
  "readable_by",
  "not_readable_by",
  "sources_include",
  "refused",
  "replayed",
  "duplicates_include",
  "keeps_old",
);
const RECALL_EXPECT = keys(
  "includes",
  "excludes",
  "recalled_none_of",
  "none",
  "members_unknown",
  "text_contains",
  "text_excludes",
  "max_chars",
  "abstain",
  "answer_contains",
  "or_flags_stale",
);
/** Which expectation keys each action may carry, so an expectation that can't apply is an error. */
const EXPECT_FOR: Record<string, { key: string; allowed: Set<string> }> = {
  write: { key: "expect_write", allowed: WRITE_EXPECT },
  edit: { key: "expect_edit", allowed: WRITE_EXPECT },
  recall: { key: "expect_recall", allowed: RECALL_EXPECT },
  ask: { key: "expect_recall", allowed: RECALL_EXPECT },
  search: { key: "expect_recall", allowed: RECALL_EXPECT },
};

function unknownKeys(value: unknown, allowed: Set<string>, where: string, problems: string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    problems.push(`${where} must be a mapping`);
    return;
  }
  for (const k of Object.keys(value)) if (!allowed.has(k)) problems.push(`${where}: unknown key "${k}"`);
}

/** Parses and checks a scenario, naming every problem. */
export function parseScenario(text: string, file = "scenario"): Scenario {
  const raw = parse(text) as Scenario;
  const id = typeof raw?.id === "string" ? raw.id : file;
  const problems: string[] = [];
  const need = (ok: unknown, what: string) => {
    if (!ok) problems.push(what);
  };
  need(raw && typeof raw === "object", "the file must be a YAML mapping");
  if (problems.length) throw new ScenarioError(id, problems.join("; "));
  need(typeof raw.id === "string", "id is required");
  need(raw.tier === "small" || raw.tier === "team", "tier must be small or team");
  need(raw.people && typeof raw.people === "object", "people is required");
  need(raw.rooms && typeof raw.rooms === "object", "rooms is required");
  need(Array.isArray(raw.timeline), "timeline must be a list");
  need(raw.probes === undefined || Array.isArray(raw.probes), "probes must be a list");
  unknownKeys(raw, TOP_KEYS, "scenario", problems);
  if (raw.hooks !== undefined) unknownKeys(raw.hooks, HOOK_KEYS, "hooks", problems);
  const people = raw.people ?? {};
  const rooms = raw.rooms ?? {};
  for (const [name, s] of Object.entries(raw.sources ?? {})) {
    unknownKeys(s, SOURCE_KEYS, `sources.${name}`, problems);
    need(typeof s?.uri === "string", `sources.${name}.uri is required`);
    for (const t of s?.audience ?? [])
      if (t.startsWith("person:"))
        need(people[t.slice(7)], `sources.${name}.audience: no person "${t.slice(7)}"`);
  }
  for (const [name, p] of Object.entries(people)) {
    unknownKeys(p, PERSON_KEYS, `people.${name}`, problems);
    need(
      p?.kind === undefined || ["member", "guest", "outside"].includes(p.kind),
      `people.${name}.kind must be member, guest or outside`,
    );
    need(
      typeof p?.email === "string" || p?.agent !== undefined || p?.app !== undefined,
      `people.${name}.email is required`,
    );
    if (p?.app !== undefined)
      need(people[p.app.owner] !== undefined, `people.${name}.app.owner names nobody`);
    if (p?.agent !== undefined) need(people[p.agent] !== undefined, `people.${name}.agent names nobody`);
  }
  for (const [name, r] of Object.entries(rooms)) {
    if (ROOM_KEYS[r?.kind]) unknownKeys(r, ROOM_KEYS[r.kind] as Set<string>, `rooms.${name}`, problems);
    if (r?.kind === "dm" || r?.kind === "web")
      need(people[r.principal], `rooms.${name}.principal names nobody`);
    else if (r?.kind === "channel") {
      need(r.visibility === "public" || r.visibility === "private", `rooms.${name}.visibility`);
      for (const m of r.members ?? []) need(people[m], `rooms.${name}.members: no person "${m}"`);
    } else if (r?.kind === "scheduled") {
      need(people[r.owner], `rooms.${name}.owner names nobody`);
      need(r.destination === undefined || rooms[r.destination], `rooms.${name}.destination names no room`);
    } else problems.push(`rooms.${name}.kind must be dm, web, channel or scheduled`);
  }
  const steps: Array<readonly [string, Step]> = (raw.timeline ?? []).map(
    (s, i) => [`timeline[${i}]`, s] as const,
  );
  for (const [i, s] of (raw.probes ?? []).entries()) steps.push([`probes[${i}]`, s]);
  for (const [where, s] of steps) {
    if (!s || typeof s !== "object") {
      problems.push(`${where} must be a mapping`);
      continue;
    }
    for (const k of Object.keys(s)) need(STEP_KEYS.has(k), `${where}: unknown key "${k}"`);
    if (s.in !== undefined) need(rooms[s.in], `${where}.in: no room "${s.in}"`);
    if (s.from !== undefined) need(people[s.from], `${where}.from: no person "${s.from}"`);
    if (s.at !== undefined)
      need(!Number.isNaN(Date.parse(String(s.at))), `${where}.at: not a date "${s.at}"`);
    const step = s as Record<string, unknown>;
    const acts = ACTIONS.filter((k) => step[k] !== undefined);
    need(acts.length === 1, `${where} must do exactly one thing (found ${acts.join(", ") || "none"})`);
    const act = acts[0];
    if (act === "change_rooms") {
      for (const [name, change] of Object.entries(s.change_rooms ?? {})) {
        need(rooms[name]?.kind === "channel", `${where}.change_rooms: no channel "${name}"`);
        unknownKeys(change, keys("members"), `${where}.change_rooms.${name}`, problems);
        for (const m of change.members ?? [])
          need(people[m], `${where}.change_rooms.${name}: no person "${m}"`);
      }
    } else if (act === "change_people") {
      for (const [name, change] of Object.entries(s.change_people ?? {})) {
        need(people[name], `${where}.change_people: no person "${name}"`);
        unknownKeys(change, PERSON_KEYS, `${where}.change_people.${name}`, problems);
      }
      for (const k of [
        "in",
        "from",
        "expect",
        "expect_write",
        "expect_edit",
        "expect_recall",
        "expect_refusal",
      ])
        need(step[k] === undefined, `${where}: change_people takes no ${k}`);
    } else if (act) {
      need(s.in !== undefined, `${where}.in is required`);
      need(s.from !== undefined, `${where}.from is required`);
      if (act !== "ask") unknownKeys(step[act], CALL_KEYS[act] as Set<string>, `${where}.${act}`, problems);
      else need(typeof s.ask === "string", `${where}.ask must be text`);
      const fit = EXPECT_FOR[act];
      for (const key of ["expect_write", "expect_edit", "expect_recall"])
        if (step[key] !== undefined) need(fit?.key === key, `${where}: ${key} doesn't apply to ${act}`);
      for (const key of ["expect", "expect_write", "expect_edit", "expect_recall"])
        if (step[key] !== undefined) {
          if (fit) unknownKeys(step[key], fit.allowed, `${where}.${key}`, problems);
          else problems.push(`${where}: ${key} doesn't apply to ${act}`);
        }
      const exp = (step.expect ?? step.expect_write ?? step.expect_edit) as WriteExpect | undefined;
      for (const p of [...(exp?.readable_by ?? []), ...(exp?.not_readable_by ?? [])])
        need(people[p], `${where}: expectation names no person "${p}"`);
    }
    if (s.expect_log !== undefined) {
      unknownKeys(s.expect_log, keys("includes"), `${where}.expect_log`, problems);
      need(Array.isArray(s.expect_log?.includes), `${where}.expect_log.includes must be a list`);
    }
  }
  if (problems.length) throw new ScenarioError(id, problems.join("; "));
  return raw;
}
