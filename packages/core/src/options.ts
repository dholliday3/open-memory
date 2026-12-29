import { randomBytes } from "node:crypto";
import { OpenMemoryError } from "./errors.js";
import type {
  Assistant,
  AudienceResolver,
  ChangeFeed,
  ChannelsResolver,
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
  TokensResolver,
  Tracer,
} from "./interfaces.js";
import { compileSecrets, SECRET_PATTERNS, type SecretPattern } from "./secrets.js";
import type { Note, Principal, Room } from "./types.js";

/** One person in the shared access config (the shape an eve agent's `config/access.ts` uses, plus a required email). */
export interface Person {
  name?: string;
  email: string;
  groups: string[];
}

/**
 * What a run with no person behind it (a schedule, a bot's alert) may do: exactly what's listed here, never more.
 * It has no personal notes and never decides a proposal.
 */
export interface AppRun {
  /** The shared notes it reads: `"company"`, `"department:<name>"`. In a channel it also reads that channel's. */
  reads: Array<"company" | `department:${string}`>;
  /** What it may do besides reading, as capabilities (`notes.edit:company`). Default nothing. */
  can?: string[];
  /** The email of the person who answers for what it writes, and gets lint's findings about it. */
  owner: string;
}

const APP_DOMAIN = "@app.invalid";

/** An email in the shape `appPrincipal` makes. One that isn't in `apps` is nobody, whatever a resolver says. */
export const namesApp = (email: string): boolean => email.toLowerCase().endsWith(APP_DOMAIN);

/** The principal for a run listed in `apps`. */
export const appPrincipal = (id: string): Principal => ({ id, email: `${id}${APP_DOMAIN}`, kind: "app" });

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
  /**
   * Tokens a person holds in a system notes' sources come from, such as Quarry's ACL tokens
   * (`group:slack:C0123`, `domain:acme.com`). They let a note whose audience came from a document's ACL be
   * read by the people who can read that document. Never `public` or `group:memory:…`, which only the access
   * config grants; those are dropped. A lookup that fails gives no extra tokens.
   */
  tokens?: TokensResolver;
  /** Runs with no person behind them, by id. Call open-memory for one with `appPrincipal(id)`. */
  apps?: Record<string, AppRun>;
  grants?: Grants;
  tier?: Tier;
  departments?: string[];
  members?: MembersResolver;
  /**
   * The channels a person is in now, by room id, so a member can also find a channel's notes in their DM.
   * Without it, or when it fails, a channel's notes are read only in that channel.
   */
  channelsOf?: ChannelsResolver;
  audience?: AudienceResolver;
  search?: Search;
  changes?: ChangeFeed;
  sources?: SourceReader;
  models?: { assist?: Assistant };
  clock?: () => Date;
  /** The time zone dates are shown to the model in, such as `"America/New_York"`. Default `"UTC"`. */
  timezone?: string;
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
    /**
     * Shared scopes a grant holder may write into without a proposal. A scope left out always needs one,
     * whatever the grants say. Personal notes need only their grant, listed or not.
     */
    directScopes?: DirectScope[];
    /**
     * What happens to text that looks like a key, token or password. `"refuse"`: nothing is saved
     * (`holds_secret`). `"redact"`: it's saved with `[secret removed: …]` in its place. `"off"`: it's saved.
     */
    secrets?: "refuse" | "redact" | "off";
    /** What counts as a secret. To add your own kind: `[...SECRET_PATTERNS, { name, pattern }]`. */
    secretPatterns?: readonly SecretPattern[];
    beforeWrite?: BeforeWrite;
  };
  recall?: {
    /** Characters of searched notes per recall, after the always-loaded layer. */
    budget?: number;
    alwaysLoaded?: { lines: number; bytes: number };
    k?: number;
    rank?: Ranker | { weights: Partial<RankWeights> };
    includeStale?: "exclude" | "flagged";
    /**
     * Where to show what a note said before the fact changed, to people who could read the earlier note.
     * `"search"`: in search results. `"always"`: in recall too. `"off"`: nowhere.
     */
    previous?: "search" | "always" | "off";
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
  };
}

export const LINT_CHECKS: readonly LintCheck[] = [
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
  tokens: TokensResolver | undefined;
  /** What a run with no person may do, when the principal is one (`appPrincipal(id)` with `id` in `apps`). */
  appOf: (principal: Principal) => Required<AppRun> | undefined;
  /** The `people` key of the person with this email, when `people` is given. */
  personIdByEmail: (email: string) => string | undefined;
  /** Everyone in `people`, as `[key, person]`; empty with a `groups` function. */
  peopleList: ReadonlyArray<readonly [string, Readonly<Person>]>;
  grants: Grants;
  tier: Tier;
  departments: string[];
  members: MembersResolver | undefined;
  channelsOf: ChannelsResolver | undefined;
  audience: AudienceResolver | undefined;
  search: Search | undefined;
  changes: ChangeFeed | undefined;
  sources: SourceReader | undefined;
  assist: Assistant | undefined;
  clock: () => Date;
  timezone: string;
  ids: (title: string) => string;
  logger: Logger;
  tracer: Tracer | undefined;
  write: {
    requireSources: boolean | "shared";
    dedupe: "update-on-write" | "off";
    dedupeThreshold: number | undefined;
    maxNoteChars: number;
    directScopes: DirectScope[];
    secrets: "refuse" | "redact" | "off";
    secretPatterns: readonly SecretPattern[];
    beforeWrite: BeforeWrite | undefined;
  };
  recall: {
    budget: number;
    alwaysLoaded: { lines: number; bytes: number };
    k: number;
    rank: Ranker | { weights: RankWeights };
    includeStale: "exclude" | "flagged";
    previous: "search" | "always" | "off";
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
  };
}

/** Defaults not yet measured; each cites where its value comes from in docs/defaults.md. */
export const DEFAULTS = Object.freeze({
  recallBudget: 25_000,
  alwaysLoaded: Object.freeze({ lines: 200, bytes: 25_000 }),
  k: 20,
  maxNoteChars: 25_000,
  weights: Object.freeze({ relevance: 1, recency: 0.25, pinned: 1, nearerScope: 0.1 } satisfies RankWeights),
});

const TOP_KEYS = [
  "storage",
  "people",
  "groups",
  "tokens",
  "apps",
  "grants",
  "tier",
  "departments",
  "members",
  "channelsOf",
  "audience",
  "search",
  "changes",
  "sources",
  "models",
  "clock",
  "timezone",
  "ids",
  "logger",
  "tracer",
  "write",
  "recall",
  "lint",
  "index",
];
const SECTION_KEYS: Record<string, string[]> = {
  models: ["assist"],
  write: [
    "requireSources",
    "dedupe",
    "dedupeThreshold",
    "maxNoteChars",
    "directScopes",
    "secrets",
    "secretPatterns",
    "beforeWrite",
  ],
  recall: ["budget", "alwaysLoaded", "k", "rank", "includeStale", "previous", "format", "filter"],
  lint: ["checks", "consolidate", "autoApply", "contradictions", "onFinding"],
  index: ["keys"],
};

function presetGrants(tier: Tier): Grants {
  const channel = { "notes.write:channel": ["everyone"], "notes.edit:channel": ["everyone"] };
  return tier === "small"
    ? {
        ...channel,
        "notes.write:personal": ["everyone"],
        "notes.write:company": ["everyone"],
        "notes.edit:company": ["everyone"],
      }
    : {
        ...channel,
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
  for (const key of Object.keys(o))
    if (!TOP_KEYS.includes(key)) fail(key, "isn't an openMemory() option; check the spelling");
  for (const [section, keys] of Object.entries(SECTION_KEYS)) {
    const v = o[section];
    if (isObj(v))
      for (const key of Object.keys(v))
        if (!keys.includes(key)) fail(`${section}.${key}`, `isn't a ${section} option; check the spelling`);
  }

  if (!isObj(o.storage)) fail("storage", "is required: pass files(...), postgres(...) or memoryStorage()");
  else for (const m of STORAGE_METHODS) if (!isFn(o.storage[m])) fail(`storage.${m}`, "must be a function");

  const tier = o.tier ?? "small";
  if (tier !== "small" && tier !== "team") fail("tier", 'must be "small" or "team"');

  let departments: string[] = o.departments ?? [];
  if (!Array.isArray(departments) || departments.some((d) => typeof d !== "string" || !NAME.test(d))) {
    fail("departments", "must be a list of lowercase names, such as sales or cx");
    departments = [];
  } else if (tier === "small" && departments.length > 0)
    fail("departments", 'are a team-tier feature; set tier: "team" or remove them');
  else if (new Set(departments).size !== departments.length) fail("departments", "lists a name twice");

  if (o.people === undefined && o.groups === undefined)
    fail("people", "or groups is required: pass the access config's people, or a groups(principal) function");
  if (o.people !== undefined && o.groups !== undefined)
    fail("groups", "can't be set together with people; pick one");
  if (o.people !== undefined) {
    if (!isObj(o.people)) fail("people", "must map a person id to { email, groups }");
    else {
      const seen = new Map<string, string>();
      for (const [id, p] of Object.entries(o.people)) {
        if (!isObj(p)) {
          fail(`people.${id}`, "must be { email, groups }");
          continue;
        }
        if (typeof p.email !== "string" || !/^[^\s@]+@[^\s@]+$/.test(p.email))
          fail(`people.${id}.email`, "is required: Quarry and audiences name people by email");
        else {
          if (namesApp(p.email))
            fail(`people.${id}.email`, `can't end in ${APP_DOMAIN}, which names runs with no person`);
          const other = seen.get(p.email.toLowerCase());
          if (other)
            fail(`people.${id}.email`, `is also people.${other}'s email; each person needs their own`);
          seen.set(p.email.toLowerCase(), id);
        }
        if (!Array.isArray(p.groups) || p.groups.some((g) => typeof g !== "string"))
          fail(`people.${id}.groups`, "must be a list of group names");
        else {
          const wrong = p.groups.find((g) => !NAME.test(g));
          if (wrong !== undefined)
            fail(
              `people.${id}.groups`,
              `names group ${JSON.stringify(wrong)}; use bare lowercase names, such as sales-leads`,
            );
        }
      }
    }
  }
  if (o.groups !== undefined && !isFn(o.groups)) fail("groups", "must be a function principal → group names");

  if (o.apps !== undefined) {
    if (!isObj(o.apps)) fail("apps", "must map a run's id to { reads, can, owner }");
    else
      for (const [id, a] of Object.entries(o.apps)) {
        const at = `apps.${id}`;
        if (!NAME.test(id)) fail(at, "needs a lowercase name, such as memory-tidy");
        if (!isObj(a)) {
          fail(at, "must be { reads, can, owner }");
          continue;
        }
        for (const key of Object.keys(a))
          if (!["reads", "can", "owner"].includes(key)) fail(`${at}.${key}`, "isn't an option of a run");
        if (!Array.isArray(a.reads)) fail(`${at}.reads`, 'must list what it reads, such as ["company"]');
        else
          for (const s of a.reads as unknown[])
            if (s !== "company" && !departments.some((d) => s === `department:${d}`))
              fail(`${at}.reads`, `lists ${JSON.stringify(s)}; use "company" or "department:<name>"`);
        if (a.can !== undefined && !Array.isArray(a.can)) fail(`${at}.can`, "must list capabilities");
        else
          for (const cap of (a.can ?? []) as unknown[]) {
            const why =
              typeof cap !== "string"
                ? "must list capabilities"
                : cap === "notes.write:personal"
                  ? "can't hold notes.write:personal: a run with no person has no personal notes"
                  : cap.startsWith("notes.approve:")
                    ? `can't hold ${cap}: a person decides proposals (use notes.edit:dept:<name> to edit)`
                    : checkCapability(cap, departments);
            if (why) fail(`${at}.can`, why.startsWith("isn't") ? `${String(cap)} ${why}` : why);
          }
        const known = isObj(o.people)
          ? Object.values(o.people).some(
              (p) => isObj(p) && String(p.email).toLowerCase() === String(a.owner).toLowerCase(),
            )
          : /^[^\s@]+@[^\s@]+$/.test(String(a.owner));
        if (!known)
          fail(`${at}.owner`, "must be the email of the person in people who answers for its notes");
      }
  }

  if (o.grants !== undefined) {
    if (!isObj(o.grants)) fail("grants", "must map a capability to a list of group names");
    else
      for (const [cap, groups] of Object.entries(o.grants)) {
        if (!Array.isArray(groups) || groups.some((g) => typeof g !== "string" || g.length === 0)) {
          fail(`grants.${cap}`, "must be a list of group names");
          continue;
        }
        const prefixed = groups.find((g) => g.includes(":"));
        const wrong = groups.find((g) => !NAME.test(g));
        if (prefixed)
          fail(
            `grants.${cap}`,
            `names groups bare, as the shared access config does: "${prefixed.split(":").pop()}"`,
          );
        else if (wrong !== undefined)
          fail(
            `grants.${cap}`,
            `names group ${JSON.stringify(wrong)}; use bare lowercase names, such as sales-leads`,
          );
        if (!cap.startsWith("notes.")) continue;
        const why = checkCapability(cap, departments);
        if (why) fail(`grants.${cap}`, why);
      }
  }

  for (const key of ["members", "channelsOf", "ids", "clock", "tokens"] as const)
    if (o[key] !== undefined && !isFn(o[key])) fail(key, "must be a function");
  if (o.timezone !== undefined && !isTimezone(o.timezone))
    fail("timezone", 'must be a time zone name, such as "America/New_York" or "UTC"');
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
        "must have a complete({ system, prompt }) method that calls your model and returns its text",
      );
  }
  if (o.logger !== undefined) {
    if (!isObj(o.logger)) fail("logger", "must be an object with debug/info/warn/error");
    else
      for (const level of ["debug", "info", "warn", "error"] as const)
        if (o.logger[level] !== undefined && !isFn(o.logger[level]))
          fail(`logger.${level}`, "must be a function");
  }
  if (isObj(o.storage) && o.storage.search !== undefined && !isFn(o.storage.search))
    fail("storage.search", "must be a function: (query) → hits");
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
  else if (tier === "small" && w.directScopes?.includes("department"))
    fail("write.directScopes", 'can\'t include "department" in the small tier, which has no departments');
  if (w.secrets !== undefined && !["refuse", "redact", "off"].includes(w.secrets))
    fail("write.secrets", 'must be "refuse", "redact" or "off"');
  if (
    w.secretPatterns !== undefined &&
    !(
      Array.isArray(w.secretPatterns) &&
      w.secretPatterns.every(
        (p) => isObj(p) && typeof p.name === "string" && p.name.trim() !== "" && p.pattern instanceof RegExp,
      )
    )
  )
    fail("write.secretPatterns", "must be a list of { name, pattern } with a RegExp");
  else {
    const loose = compileSecrets(w.secretPatterns ?? []).find((p) => "".search(p.pattern) !== -1);
    if (loose)
      fail("write.secretPatterns", `"${loose.name}" matches empty text, so it would match every note`);
  }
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
        if (!Object.hasOwn(DEFAULTS.weights, k) || typeof v !== "number" || !Number.isFinite(v))
          fail(
            `recall.rank.weights.${k}`,
            `must be a number, and one of ${Object.keys(DEFAULTS.weights).join(", ")}`,
          );
  }
  if (r.includeStale !== undefined && !["exclude", "flagged"].includes(r.includeStale))
    fail("recall.includeStale", 'must be "exclude" or "flagged"');
  if (r.previous !== undefined && !["search", "always", "off"].includes(r.previous))
    fail("recall.previous", 'must be "search", "always" or "off"');
  if (r.format !== undefined && !isFn(r.format)) fail("recall.format", "must be a function");
  if (r.filter !== undefined && !isFn(r.filter)) fail("recall.filter", "must be a function");

  const l = (o.lint ?? {}) as NonNullable<OpenMemoryOptions["lint"]>;
  if (!isObj(o.lint ?? {})) fail("lint", "must be an object");
  for (const key of ["checks", "autoApply"] as const) {
    const v = l[key];
    if (v !== undefined && !(Array.isArray(v) && v.every((c) => LINT_CHECKS.includes(c))))
      fail(`lint.${key}`, `must list checks from ${LINT_CHECKS.join(", ")}`);
  }
  if (Array.isArray(l.autoApply) && l.autoApply.some((c) => c !== "duplicates"))
    fail("lint.autoApply", 'can only apply "duplicates" (archiving the copy); other fixes go to the owner');
  if (l.consolidate !== undefined && l.consolidate !== "propose" && l.consolidate !== "off")
    fail("lint.consolidate", 'must be "propose" or "off"');
  if (l.contradictions !== undefined && !isFn(l.contradictions))
    fail("lint.contradictions", "must be a function");
  if (l.onFinding !== undefined && !isFn(l.onFinding)) fail("lint.onFinding", "must be a function");

  const ix = (o.index ?? {}) as NonNullable<OpenMemoryOptions["index"]>;
  if (!isObj(o.index ?? {})) fail("index", "must be an object");
  if (ix.keys !== undefined && !isFn(ix.keys)) fail("index.keys", "must be a function");

  if (bad.length > 0) {
    throw new OpenMemoryError(
      "config_error",
      `openMemory() options are invalid:\n- ${bad.join("\n- ")}`,
      bad.map((b) => b.split(": ")[0] as string),
    );
  }

  // People are matched by email only: a principal's id comes from the chat platform and can't vouch for them.
  const byEmail = new Map<string, Readonly<Person>>();
  const idByEmail = new Map<string, string>();
  for (const [id, p] of Object.entries(o.people ?? {})) {
    byEmail.set(p.email.toLowerCase(), deepFreeze(structuredClone(p)));
    idByEmail.set(p.email.toLowerCase(), id);
  }
  const groupsFn = o.groups;
  const groupsOf: GroupsResolver = o.people
    ? (principal) => {
        const p = byEmail.get(principal.email.toLowerCase());
        return p ? ["everyone", ...p.groups.filter((g) => g !== "everyone")] : [];
      }
    : async (principal) => {
        // The function decides who is a company member: return "everyone" for them, and leave it out
        // for guests and outside users, who then hold only their own user token.
        const groups = await (groupsFn as GroupsResolver)(principal);
        if (!Array.isArray(groups) || groups.some((g) => typeof g !== "string"))
          throw new OpenMemoryError("config_error", "groups(principal) must return a list of group names", [
            "groups",
          ]);
        return [...new Set(groups)];
      };

  const apps = new Map(
    Object.entries(o.apps ?? {}).map(
      ([id, a]) => [id, deepFreeze(structuredClone({ can: [], ...a }))] as const,
    ),
  );

  const t = tier as Tier;
  const weights = { ...DEFAULTS.weights, ...(isObj(r.rank) ? r.rank.weights : {}) };
  return Object.freeze<ResolvedOptions>({
    storage: o.storage,
    groupsOf,
    tokens: o.tokens,
    // By id and reserved email both, so an app principal acting for a person is never one of these.
    appOf: (p) => (p.kind === "app" && p.email === appPrincipal(p.id).email ? apps.get(p.id) : undefined),
    personIdByEmail: (email) => idByEmail.get(email.toLowerCase()),
    peopleList: Object.freeze(
      [...idByEmail].map(([email, id]) => [id, byEmail.get(email) as Readonly<Person>] as const),
    ),
    // Explicit grants override the preset key by key; set a key to [] to take a preset grant away.
    grants: deepFreeze(structuredClone({ ...presetGrants(t), ...(o.grants ?? {}) })),
    tier: t,
    departments: Object.freeze([...departments]) as string[],
    members: o.members,
    channelsOf: o.channelsOf,
    audience: o.audience,
    search: o.search,
    changes: o.changes,
    sources: o.sources,
    assist: o.models?.assist,
    clock: o.clock ?? (() => new Date()),
    timezone: o.timezone ?? "UTC",
    ids: o.ids ?? slugId,
    logger: o.logger ?? {},
    tracer: o.tracer,
    write: Object.freeze({
      requireSources: w.requireSources ?? (t === "team" ? true : "shared"),
      dedupe: w.dedupe ?? "update-on-write",
      dedupeThreshold: w.dedupeThreshold,
      maxNoteChars: w.maxNoteChars ?? DEFAULTS.maxNoteChars,
      directScopes: Object.freeze([
        ...(w.directScopes ?? ["personal", "company", ...(t === "team" ? ["department" as const] : [])]),
      ]) as DirectScope[],
      secrets: w.secrets ?? "refuse",
      secretPatterns: deepFreeze(compileSecrets(w.secretPatterns ?? SECRET_PATTERNS)),
      beforeWrite: w.beforeWrite,
    }),
    recall: Object.freeze({
      budget: r.budget ?? DEFAULTS.recallBudget,
      alwaysLoaded: Object.freeze({ ...(r.alwaysLoaded ?? DEFAULTS.alwaysLoaded) }),
      k: r.k ?? DEFAULTS.k,
      rank: isFn(r.rank) ? (r.rank as Ranker) : deepFreeze({ weights }),
      includeStale: r.includeStale ?? "flagged",
      previous: r.previous ?? "search",
      format: r.format,
      filter: r.filter,
    }),
    lint: Object.freeze({
      checks: Object.freeze([...(l.checks ?? LINT_CHECKS)]) as LintCheck[],
      consolidate: l.consolidate ?? "propose",
      autoApply: Object.freeze([...(l.autoApply ?? [])]) as LintCheck[],
      contradictions: l.contradictions,
      onFinding: l.onFinding,
    }),
    index: Object.freeze({ keys: ix.keys }),
  });
}

function isTimezone(value: unknown): boolean {
  if (typeof value !== "string" || value === "") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Freezes plain objects and arrays all the way down. Only for values this library made itself. */
function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) value.forEach(deepFreeze);
  else if (isObj(value) && Object.getPrototypeOf(value) === Object.prototype)
    for (const v of Object.values(value)) deepFreeze(v);
  else return value;
  return Object.freeze(value);
}

function checkCapability(cap: string, departments: string[]): string | undefined {
  const known = [
    "notes.write:personal",
    "notes.write:company",
    "notes.write:channel",
    "notes.propose:dept",
    "notes.propose:company",
    "notes.edit:company",
    "notes.edit:channel",
  ];
  if (known.includes(cap)) return undefined;
  const m = /^notes\.(approve|edit|propose):dept:(.+)$/.exec(cap);
  if (m) {
    const dept = m[2] as string;
    return departments.includes(dept) ? undefined : `names department "${dept}", which isn't in departments`;
  }
  return `isn't a notes capability; use one of ${known.join(", ")}, notes.propose:dept:<name>, notes.approve:dept:<name> or notes.edit:dept:<name>`;
}
