import {
  type OpenMemory,
  OpenMemoryError,
  type OpenMemoryOptions,
  openMemory,
} from "@dholliday3/open-memory";
import { files } from "@dholliday3/open-memory/files";
import { migrate, postgres } from "@dholliday3/open-memory/pg";
import {
  pushNotes,
  quarryAudience,
  quarryChanges,
  quarryClient,
  quarrySearch,
  quarrySources,
  quarryTokens,
} from "@dholliday3/open-memory/quarry";
import pg from "pg";
import type { Built, MemoryExtensionConfig } from "./config.js";
import { slackProposals } from "./proposals.js";
import { FLUSH_MS, within } from "./provider.js";
import { slackChannels, slackFindings, slackMembers } from "./slack.js";

/** unmeasured: a turn's recall or tool call, one schedule and a card press, each holding one connection briefly. */
export const POOL_MAX = 3;
/** unmeasured: the same limit as a Slack or Quarry call, for connecting to Postgres or waiting for a free connection. */
export const CONNECT_TIMEOUT_MS = 5_000;
/** unmeasured: far above any query open-memory makes, so only a database that has stopped answering reaches it. */
export const QUERY_TIMEOUT_MS = 10_000;

/** The mount's keys that aren't `openMemory()` options. */
const OWN_KEYS = new Set([
  "databaseUrl",
  "pool",
  "poolMax",
  "schema",
  "migrate",
  "dir",
  "storage",
  "slack",
  "quarry",
  "provider",
  "onReady",
]);

/**
 * Builds open-memory from the mount's config, wiring Postgres (or a folder), Slack and Quarry from the parts that
 * are set. Runs the migrations first unless `migrate: false`. Options you set yourself win over the wiring.
 */
export async function buildMemory(
  c: MemoryExtensionConfig,
  pools: { get(c: MemoryExtensionConfig): pg.Pool | undefined },
): Promise<Built> {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(c)) if (!OWN_KEYS.has(key)) rest[key] = value;
  const own = rest as Omit<OpenMemoryOptions, "storage">;

  let storage = c.storage;
  if (!storage) {
    const db = pools.get(c);
    if (db) {
      const schema = c.schema === undefined ? {} : { schema: c.schema };
      // allowNewer: after a rollback the schema can be ahead of this version, and migrations only add.
      if (c.migrate !== false) {
        const applied = await migrate(db, { ...schema, allowNewer: true });
        if (applied.length > 0) own.logger?.info?.("open-memory migrated", { versions: applied.join(",") });
      }
      storage = postgres(db, schema);
    } else if (c.dir) storage = files({ dir: c.dir });
    else
      throw new OpenMemoryError(
        "config_error",
        "open-memory needs somewhere to keep notes: set databaseUrl (or pool) for Postgres, or dir for a folder.",
        ["databaseUrl"],
      );
  }

  const people = own.people ?? {};
  const options: OpenMemoryOptions = { storage, ...own };

  const slack = c.slack?.token ? { ...c.slack, token: c.slack.token } : undefined;
  const api = slack
    ? {
        token: slack.token,
        ...(slack.apiUrl ? { apiUrl: slack.apiUrl } : {}),
        ...(slack.fetch ? { fetch: slack.fetch } : {}),
      }
    : undefined;
  if (slack && api) {
    options.members ??= slackMembers({
      ...api,
      people,
      store: storage,
      ...(slack.directory ? { directory: slack.directory } : {}),
      ...(own.logger ? { logger: own.logger } : {}),
      ...(slack.botUserId ? { botUserId: slack.botUserId } : {}),
    });
    options.channelsOf ??= slackChannels({
      ...api,
      people,
      ...(slack.teamId ? { teamId: slack.teamId } : {}),
    });
    if (own.people) options.lint = { onFinding: slackFindings({ ...api, people }), ...own.lint };
  }

  const q = c.quarry;
  if (q?.url !== undefined || q?.token !== undefined) {
    if (!q.url || !q.token)
      throw new OpenMemoryError(
        "config_error",
        "quarry needs both url and token (a service token); set both, or neither to run without Quarry.",
        ["quarry"],
      );
  }
  const client =
    q?.url && q.token
      ? quarryClient({
          url: q.url,
          token: q.token,
          ...(q.memoryToken ? { connectorToken: q.memoryToken } : {}),
          ...(q.timeoutMs !== undefined ? { timeoutMs: q.timeoutMs } : {}),
          ...(q.fetch ? { fetch: q.fetch } : {}),
        })
      : undefined;
  if (client) {
    options.audience ??= quarryAudience(client, {
      ...(q?.companyDomains ? { companyDomains: q.companyDomains } : {}),
      people,
    });
    options.tokens ??= quarryTokens(client);
    // Only once notes are pushed there: before that Quarry has none to find.
    if (q?.memoryToken && q.memorySourceId && storage.search)
      options.search ??= quarrySearch(client, { storage });
    options.changes ??= quarryChanges(client);
    options.sources ??= quarrySources(client);
  }

  const memory: OpenMemory = openMemory(options);
  const cardsOn = api && memory.config.tier === "team" && c.slack?.cards !== false && own.people;
  if (cardsOn && !c.slack?.teamId)
    throw new OpenMemoryError(
      "config_error",
      "slack.teamId is needed for proposal cards, so a card pressed from another workspace is refused: set it to the workspace id (T…), or set slack.cards to false.",
      ["slack.teamId"],
    );
  const cards =
    cardsOn && own.people && c.slack?.teamId
      ? slackProposals({ memory, ...api, people: own.people, teamId: c.slack.teamId })
      : undefined;
  const pusher =
    client && q?.memorySourceId && q.memoryToken
      ? pushNotes(memory, client, { sourceId: q.memorySourceId, people })
      : undefined;
  return {
    memory,
    cards,
    pusher,
    flush: () => within(FLUSH_MS, Promise.all([cards?.flush(), pusher?.flush()])),
  };
}

/** One pool per process, kept across build retries, with an error listener so a dropped idle connection can't crash the host. */
export function poolKeeper() {
  let own: pg.Pool | undefined;
  return {
    get(c: MemoryExtensionConfig): pg.Pool | undefined {
      if (c.pool) return c.pool;
      if (!c.databaseUrl) return undefined;
      if (own) return own;
      own = new pg.Pool({
        connectionString: c.databaseUrl,
        max: c.poolMax ?? POOL_MAX,
        connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
        query_timeout: QUERY_TIMEOUT_MS,
      });
      own.on("error", (error) =>
        c.logger?.warn?.("open-memory lost an idle database connection", { error: error.message }),
      );
      return own;
    },
  };
}
