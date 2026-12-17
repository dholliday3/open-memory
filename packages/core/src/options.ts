import { randomBytes } from "node:crypto";
import { OpenMemoryError } from "./errors.js";
import type {
  Assistant,
  AudienceResolver,
  ChangeFeed,
  ContradictionChecker,
  Finding,
  Formatter,
  GroupsResolver,
  LintCheck,
  Logger,
  MembersResolver,
  Ranker,
  Search,
  SourceReader,
  Storage,
  Tracer,
} from "./interfaces.js";
import type { Note, Principal, Room } from "./types.js";

/** One person in the shared access config (Dwight's `config/access.ts` shape, plus a required email). */
export interface Person {
  name?: string;
  email: string;
  groups: string[];
}

/** Capability → bare group names, for example `{ "notes.approve:dept:sales": ["sales-leads"] }`. */
export type Grants = Record<string, string[]>;

export type Tier = "small" | "team";

export type DirectScope = "personal" | "company" | "department";

export interface WriteContext {
  principal: Principal;
  room: Room;
}

/** Redact, classify or refuse a note before it's stored. May narrow its audience, never widen it. */
export type BeforeWrite = (note: Note, context: WriteContext) => Note | Error | Promise<Note | Error>;

export interface RankWeights {
  relevance: number;
  recency: number;
  pinned: number;
  nearerScope: number;
}

export interface OpenMemoryOptions {
  storage: Storage;
  people?: Record<string, Person>;
  groups?: GroupsResolver;
  grants?: Grants;
  tier?: Tier;
  departments?: string[];
  members?: MembersResolver;
  audience?: AudienceResolver;
  search?: Search;
  changes?: ChangeFeed;
  sources?: SourceReader;
  models?: { assist?: Assistant };
  clock?: () => Date;
  ids?: (title: string) => string;
  logger?: Logger;
  tracer?: Tracer;
  write?: {
    /** `true`: every write needs a source. `"shared"`: department and company notes need one. */
    requireSources?: boolean | "shared";
    dedupe?: "update-on-write" | "off";
    /** Title-word overlap (0–1) that counts as a duplicate. Unset: same entity or same title only. */
    dedupeThreshold?: number;
    maxNoteChars?: number;
    directScopes?: DirectScope[];
    beforeWrite?: BeforeWrite;
  };
  recall?: {
    /** Characters of searched notes per recall, after the always-loaded layer. */
    budget?: number;
    alwaysLoaded?: { lines: number; bytes: number };
    k?: number;
    rank?: Ranker | { weights: Partial<RankWeights> };
    includeStale?: "exclude" | "flagged" | "include";
    timeAware?: boolean;
    format?: Formatter;
    /** May only drop notes; anything else it returns is ignored and logged. */
    filter?: (note: Note, room: Room) => boolean;
  };
  lint?: {
    checks?: LintCheck[];
    consolidate?: "propose" | "off";
    autoApply?: LintCheck[];
    contradictions?: ContradictionChecker;
    onFinding?: (finding: Finding) => void | Promise<void>;
  };
  index?: {
    keys?: (note: Note) => string[] | Promise<string[]>;
    contextualPrefix?: boolean;
  };
}

const LINT_CHECKS: readonly LintCheck[] = [
  "stale",
  "contradictions",
  "duplicates",
  "orphans",
  "oversize",
  "entity-split",
];
const NAME = /^[a-z0-9][a-z0-9_-]*$/;

export interface ResolvedOptions {
  storage: Storage;
  groupsOf: GroupsResolver;
  /** Looks a person up by email in `people`, when given. */
  personByEmail: (email: string) => Person | undefined;
  grants: Grants;
  tier: Tier;
  departments: string[];
  members: MembersResolver | undefined;
  audience: AudienceResolver | undefined;
  search: Search | undefined;
  changes: ChangeFeed | undefined;
  sources: SourceReader | undefined;
  assist: Assistant | undefined;
  clock: () => Date;
  ids: (title: string) => string;
  logger: Logger;
  tracer: Tracer | undefined;
  write: {
    requireSources: boolean | "shared";
    dedupe: "update-on-write" | "off";
    dedupeThreshold: number | undefined;
    maxNoteChars: number;
    directScopes: DirectScope[];
    beforeWrite: BeforeWrite | undefined;
  };
  recall: {
    budget: number;
    alwaysLoaded: { lines: number; bytes: number };
    k: number;
    rank: Ranker | { weights: RankWeights };
    includeStale: "exclude" | "flagged" | "include";
    timeAware: boolean;
    format: Formatter | undefined;
    filter: ((note: Note, room: Room) => boolean) | undefined;
  };
  lint: {
    checks: LintCheck[];
    consolidate: "propose" | "off";
    autoApply: LintCheck[];
    contradictions: ContradictionChecker | undefined;
    onFinding: ((finding: Finding) => void | Promise<void>) | undefined;
  };
  index: {
    keys: ((note: Note) => string[] | Promise<string[]>) | undefined;
    contextualPrefix: boolean;
  };
}

/** Defaults not yet measured; each cites where its value comes from in docs/defaults.md. */
export const DEFAULTS = {
  recallBudget: 25_000,
  alwaysLoaded: { lines: 200, bytes: 25_000 },
  k: 20,
  maxNoteChars: 25_000,
  weights: { relevance: 1, recency: 0.25, pinned: 1, nearerScope: 0.1 } satisfies RankWeights,
};

function presetGrants(tier: Tier): Grants {
  return tier === "small"
    ? {
        "notes.write:personal": ["everyone"],
        "notes.write:company": ["everyone"],
        "notes.edit:company": ["everyone"],
      }
    : {
        "notes.write:personal": ["everyone"],
        "notes.propose:dept": ["everyone"],
        "notes.propose:company": ["everyone"],
      };
}

export function slugId(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return `${slug || "note"}-${randomBytes(3).toString("hex")}`;
}

const isFn = (v: unknown): boolean => typeof v === "function";
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const STORAGE_METHODS = [
  "get",
  "list",
  "create",
  "update",
  "delete",
  "versions",
  "createProposal",
  "getProposal",
  "listProposals",
  "updateProposal",
  "appendLog",
  "readLog",
  "getOperation",
  "putOperation",
] as const;

/** Validates options and applies the tier preset. Throws one `OpenMemoryError` naming every bad field. */
export function resolveOptions(input: OpenMemoryOptions): ResolvedOptions {
  const bad: string[] = [];
  const fail = (field: string, why: string) => bad.push(`${field}: ${why}`);
  const o = (isObj(input) ? input : {}) as OpenMemoryOptions & Record<string, unknown>;
  if (!isObj(input)) fail("options", "must be an object");

  if (!isObj(o.storage)) fail("storage", "is required: pass files(...), postgres(...) or memoryStorage()");
  else for (const m of STORAGE_METHODS) if (!isFn(o.storage[m])) fail(`storage.${m}`, "must be a function");

  const tier = o.tier ?? "small";
  if (tier !== "small" && tier !== "team") fail("tier", 'must be "small" or "team"');

  const departments = o.departments ?? [];
  if (!Array.isArray(departments) || departments.some((d) => typeof d !== "string" || !NAME.test(d)))
    fail("departments", "must be a list of lowercase names, such as sales or cx");
  else if (tier === "small" && departments.length > 0)
    fail("departments", 'are a team-tier feature; set tier: "team" or remove them');

  if (o.people === undefined && o.groups === undefined)
    fail("people", "or groups is required: pass the access config's people, or a groups(principal) function");
  if (o.people !== undefined && o.groups !== undefined)
    fail("groups", "can't be set together with people; pick one");
  if (o.people !== undefined) {
    if (!isObj(o.people)) fail("people", "must map a person id to { email, groups }");
    else
      for (const [id, p] of Object.entries(o.people)) {
        if (!isObj(p)) {
          fail(`people.${id}`, "must be { email, groups }");
          continue;
        }
        if (typeof p.email !== "string" || !p.email.includes("@"))
          fail(`people.${id}.email`, "is required: Quarry and audiences name people by email");
        if (!Array.isArray(p.groups) || p.groups.some((g) => typeof g !== "string"))
          fail(`people.${id}.groups`, "must be a list of group names");
      }
  }
  if (o.groups !== undefined && !isFn(o.groups)) fail("groups", "must be a function principal → group names");

  if (o.grants !== undefined) {
    if (!isObj(o.grants)) fail("grants", "must map a capability to a list of group names");
    else
      for (const [cap, groups] of Object.entries(o.grants)) {
        if (!Array.isArray(groups) || groups.some((g) => typeof g !== "string" || g.length === 0)) {
          fail(`grants.${cap}`, "must be a list of group names");
          continue;
        }
        const prefixed = groups.find((g) => g.includes(":"));
        if (prefixed)
          fail(
            `grants.${cap}`,
            `names groups bare, as Dwight's access config does: "${prefixed.split(":").pop()}"`,
          );
        if (!cap.startsWith("notes.")) continue;
        const why = checkCapability(cap, departments);
        if (why) fail(`grants.${cap}`, why);
      }
  }

  for (const key of ["members", "ids", "clock"] as const)
    if (o[key] !== undefined && !isFn(o[key])) fail(key, "must be a function");
  if (o.audience !== undefined && !(isObj(o.audience) && isFn(o.audience.audienceOf)))
    fail("audience", "must have an audienceOf(sources, context) method");
  if (o.search !== undefined && !(isObj(o.search) && isFn(o.search.search)))
    fail("search", "must have a search(query) method");
  if (o.changes !== undefined && !(isObj(o.changes) && isFn(o.changes.changes)))
    fail("changes", "must have a changes(cursor) method");
  if (o.sources !== undefined && !(isObj(o.sources) && isFn(o.sources.read)))
    fail("sources", "must have a read(uri, context) method");
  if (o.models !== undefined) {
    if (!isObj(o.models)) fail("models", "must be { assist }");
    else if (o.models.assist !== undefined && !(isObj(o.models.assist) && isFn(o.models.assist.complete)))
      fail(
        "models.assist",
        "must have a complete(request) method; wrap an AI SDK model with aiSdkAssistant(model)",
      );
  }
  if (o.logger !== undefined && !isObj(o.logger))
    fail("logger", "must be an object with debug/info/warn/error");
  if (o.tracer !== undefined && !(isObj(o.tracer) && isFn(o.tracer.startSpan)))
    fail("tracer", "must be an OpenTelemetry tracer");

  const w = (o.write ?? {}) as NonNullable<OpenMemoryOptions["write"]>;
  if (!isObj(o.write ?? {})) fail("write", "must be an object");
  if (
    w.requireSources !== undefined &&
    typeof w.requireSources !== "boolean" &&
    w.requireSources !== "shared"
  )
    fail("write.requireSources", 'must be true, false or "shared"');
  if (w.dedupe !== undefined && w.dedupe !== "update-on-write" && w.dedupe !== "off")
    fail("write.dedupe", 'must be "update-on-write" or "off"');
  if (
    w.dedupeThreshold !== undefined &&
    !(typeof w.dedupeThreshold === "number" && w.dedupeThreshold > 0 && w.dedupeThreshold <= 1)
  )
    fail("write.dedupeThreshold", "must be a number above 0 and at most 1");
  if (w.maxNoteChars !== undefined && !(Number.isInteger(w.maxNoteChars) && w.maxNoteChars > 0))
    fail("write.maxNoteChars", "must be a whole number above 0");
  if (
    w.directScopes !== undefined &&
    !(
      Array.isArray(w.directScopes) &&
      w.directScopes.every((s) => ["personal", "company", "department"].includes(s))
    )
  )
    fail("write.directScopes", 'must list "personal", "company" or "department"');
  if (w.beforeWrite !== undefined && !isFn(w.beforeWrite)) fail("write.beforeWrite", "must be a function");

  const r = (o.recall ?? {}) as NonNullable<OpenMemoryOptions["recall"]>;
  if (!isObj(o.recall ?? {})) fail("recall", "must be an object");
  if (r.budget !== undefined && !(Number.isInteger(r.budget) && r.budget > 0))
    fail("recall.budget", "must be a whole number of characters above 0");
  if (
    r.alwaysLoaded !== undefined &&
    !(
      isObj(r.alwaysLoaded) &&
      Number.isInteger(r.alwaysLoaded.lines) &&
      r.alwaysLoaded.lines >= 0 &&
      Number.isInteger(r.alwaysLoaded.bytes) &&
      r.alwaysLoaded.bytes >= 0
    )
  )
    fail("recall.alwaysLoaded", "must be { lines, bytes } with whole numbers ≥ 0");
  if (r.k !== undefined && !(Number.isInteger(r.k) && r.k > 0))
    fail("recall.k", "must be a whole number above 0");
  if (r.rank !== undefined && !isFn(r.rank)) {
    if (!(isObj(r.rank) && isObj(r.rank.weights))) fail("recall.rank", "must be a function or { weights }");
    else
      for (const [k, v] of Object.entries(r.rank.weights))
        if (!(k in DEFAULTS.weights) || typeof v !== "number" || !Number.isFinite(v))
          fail(
            `recall.rank.weights.${k}`,
            `must be a number, and one of ${Object.keys(DEFAULTS.weights).join(", ")}`,
          );
  }
  if (r.includeStale !== undefined && !["exclude", "flagged", "include"].includes(r.includeStale))
    fail("recall.includeStale", 'must be "exclude", "flagged" or "include"');
  if (r.timeAware !== undefined && typeof r.timeAware !== "boolean")
    fail("recall.timeAware", "must be true or false");
  if (r.timeAware === true && o.models?.assist === undefined)
    fail("recall.timeAware", "needs models.assist to parse time ranges");
  if (r.format !== undefined && !isFn(r.format)) fail("recall.format", "must be a function");
  if (r.filter !== undefined && !isFn(r.filter)) fail("recall.filter", "must be a function");

  const l = (o.lint ?? {}) as NonNullable<OpenMemoryOptions["lint"]>;
  if (!isObj(o.lint ?? {})) fail("lint", "must be an object");
  for (const key of ["checks", "autoApply"] as const) {
    const v = l[key];
    if (v !== undefined && !(Array.isArray(v) && v.every((c) => LINT_CHECKS.includes(c))))
      fail(`lint.${key}`, `must list checks from ${LINT_CHECKS.join(", ")}`);
  }
  if (l.autoApply?.some((c) => c !== "duplicates"))
    fail("lint.autoApply", 'can only apply "duplicates" (archiving the copy); other fixes go to the owner');
  if (l.consolidate !== undefined && l.consolidate !== "propose" && l.consolidate !== "off")
    fail("lint.consolidate", 'must be "propose" or "off"');
  if (l.contradictions !== undefined && !isFn(l.contradictions))
    fail("lint.contradictions", "must be a function");
  if (l.onFinding !== undefined && !isFn(l.onFinding)) fail("lint.onFinding", "must be a function");

  const ix = (o.index ?? {}) as NonNullable<OpenMemoryOptions["index"]>;
  if (!isObj(o.index ?? {})) fail("index", "must be an object");
  if (ix.keys !== undefined && !isFn(ix.keys)) fail("index.keys", "must be a function");
  if (ix.contextualPrefix !== undefined && typeof ix.contextualPrefix !== "boolean")
    fail("index.contextualPrefix", "must be true or false");
  if (ix.contextualPrefix === true && o.models?.assist === undefined)
    fail("index.contextualPrefix", "needs models.assist to write the prefix");

  if (bad.length > 0) {
    throw new OpenMemoryError(
      "config_error",
      `openMemory() options are invalid:\n- ${bad.join("\n- ")}`,
      bad.map((b) => b.split(": ")[0] as string),
    );
  }

  const people = o.people ? structuredClone(o.people) : undefined;
  const byEmail = new Map<string, Person>();
  if (people) for (const p of Object.values(people)) byEmail.set(p.email.toLowerCase(), p);
  const groupsFn = o.groups;
  const groupsOf: GroupsResolver = people
    ? (principal) => {
        const p = people[principal.id] ?? byEmail.get(principal.email.toLowerCase());
        return p ? ["everyone", ...p.groups] : [];
      }
    : (groupsFn as GroupsResolver);

  const t = tier as Tier;
  const weights = { ...DEFAULTS.weights, ...(isObj(r.rank) ? r.rank.weights : {}) };
  return {
    storage: o.storage,
    groupsOf,
    personByEmail: (email) => byEmail.get(email.toLowerCase()),
    grants: structuredClone(o.grants ?? presetGrants(t)),
    tier: t,
    departments: [...departments],
    members: o.members,
    audience: o.audience,
    search: o.search,
    changes: o.changes,
    sources: o.sources,
    assist: o.models?.assist,
    clock: o.clock ?? (() => new Date()),
    ids: o.ids ?? slugId,
    logger: o.logger ?? {},
    tracer: o.tracer,
    write: {
      requireSources: w.requireSources ?? (t === "team" ? true : "shared"),
      dedupe: w.dedupe ?? "update-on-write",
      dedupeThreshold: w.dedupeThreshold,
      maxNoteChars: w.maxNoteChars ?? DEFAULTS.maxNoteChars,
      directScopes: [...(w.directScopes ?? (t === "small" ? ["personal", "company"] : ["personal"]))],
      beforeWrite: w.beforeWrite,
    },
    recall: {
      budget: r.budget ?? DEFAULTS.recallBudget,
      alwaysLoaded: { ...(r.alwaysLoaded ?? DEFAULTS.alwaysLoaded) },
      k: r.k ?? DEFAULTS.k,
      rank: isFn(r.rank) ? (r.rank as Ranker) : { weights },
      includeStale: r.includeStale ?? "flagged",
      timeAware: r.timeAware ?? o.models?.assist !== undefined,
      format: r.format,
      filter: r.filter,
    },
    lint: {
      checks: [...(l.checks ?? LINT_CHECKS)],
      consolidate: l.consolidate ?? "propose",
      autoApply: [...(l.autoApply ?? [])],
      contradictions: l.contradictions,
      onFinding: l.onFinding,
    },
    index: { keys: ix.keys, contextualPrefix: ix.contextualPrefix ?? false },
  };
}

function checkCapability(cap: string, departments: string[]): string | undefined {
  const known = [
    "notes.write:personal",
    "notes.write:company",
    "notes.propose:dept",
    "notes.propose:company",
    "notes.edit:company",
  ];
  if (known.includes(cap)) return undefined;
  const m = /^notes\.(approve|edit):dept:(.+)$/.exec(cap);
  if (m) {
    const dept = m[2] as string;
    return departments.includes(dept) ? undefined : `names department "${dept}", which isn't in departments`;
  }
  return `isn't a notes capability; use one of ${known.join(", ")}, notes.approve:dept:<name> or notes.edit:dept:<name>`;
}
