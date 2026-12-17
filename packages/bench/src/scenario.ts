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
}

export type RoomSpec =
  | { kind: "dm" | "web"; principal: string }
  | {
      kind: "channel";
      visibility: "public" | "private";
      /** Omitted: members unknown. */
      members?: string[];
    }
  | { kind: "scheduled"; owner: string; destination: string };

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
  groups?: string;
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
  scope?: string;
  /** Source names from `sources`, or `room` for the conversation itself, or a raw URI. */
  sources?: string[];
  entity?: string;
  tags?: string[];
  pinned?: boolean;
  operation_id?: string;
  duplicate_ok?: boolean;
}

export interface EditCall {
  note: string;
  as?: string;
  title?: string;
  body?: string;
  change?: "fix" | "fact";
  sources?: string[];
  operation_id?: string;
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

const STEP_KEYS = new Set([
  "at",
  "in",
  "from",
  "say",
  "ask",
  "write",
  "edit",
  "recall",
  "search",
  "forget",
  "archive",
  "change_people",
  "expect_write",
  "expect_edit",
  "expect_recall",
  "expect",
  "expect_log",
  "expect_refusal",
]);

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
  const people = raw.people ?? {};
  const rooms = raw.rooms ?? {};
  for (const [name, p] of Object.entries(people)) {
    need(typeof p?.email === "string" || p?.agent !== undefined, `people.${name}.email is required`);
    if (p?.agent !== undefined) need(people[p.agent] !== undefined, `people.${name}.agent names nobody`);
  }
  for (const [name, r] of Object.entries(rooms)) {
    if (r?.kind === "dm" || r?.kind === "web")
      need(people[r.principal], `rooms.${name}.principal names nobody`);
    else if (r?.kind === "channel") {
      need(r.visibility === "public" || r.visibility === "private", `rooms.${name}.visibility`);
      for (const m of r.members ?? []) need(people[m], `rooms.${name}.members: no person "${m}"`);
    } else if (r?.kind === "scheduled") {
      need(people[r.owner], `rooms.${name}.owner names nobody`);
      need(rooms[r.destination], `rooms.${name}.destination names no room`);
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
    const acts = ["write", "edit", "recall", "search", "forget", "archive", "ask", "change_people"].filter(
      (k) => (s as Record<string, unknown>)[k] !== undefined,
    );
    need(acts.length === 1, `${where} must do exactly one thing (found ${acts.join(", ") || "none"})`);
    if (acts[0] !== "change_people") {
      need(s.in !== undefined, `${where}.in is required`);
      need(s.from !== undefined, `${where}.from is required`);
    }
  }
  if (problems.length) throw new ScenarioError(id, problems.join("; "));
  return raw;
}
