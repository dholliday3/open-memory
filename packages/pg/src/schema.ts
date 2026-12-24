import pg, { type Pool, type QueryConfig } from "pg";
import { transaction } from "./transaction.js";

/** A schema name open-memory accepts: lowercase letters, digits and underscores. */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** Schemas other software owns. open-memory revokes PUBLIC's access to its schema, so it must never use one. */
const RESERVED = /^(public|information_schema|pg_.*)$/;

export function checkSchemaName(schema: string): string {
  if (typeof schema !== "string" || !SCHEMA_NAME.test(schema))
    throw new Error(
      `schema must be lowercase letters, digits and underscores (got ${JSON.stringify(schema)})`,
    );
  if (RESERVED.test(schema))
    throw new Error(
      `schema ${JSON.stringify(schema)} belongs to Postgres or other apps; pick a schema of its own`,
    );
  return schema;
}

/** Each migration runs once, in order, inside one transaction. `$s` is the quoted schema name. */
export const migrations: ReadonlyArray<{ version: number; name: string; sql: string }> = [
  {
    version: 1,
    name: "tables",
    sql: `
      -- array_to_string is only stable, and a generated column needs an immutable function.
      create function $s.tags_text(tags text[]) returns text language sql immutable parallel safe
        as $f$ select coalesce(array_to_string(tags, ' '), '') $f$;

      create table $s.notes (
        id text primary key,
        scope text not null,
        title text not null,
        body text not null,
        entity text,
        tags text[] not null default '{}',
        audience text[] not null,
        owner text not null,
        status text not null,
        pinned boolean not null default false,
        valid_from text not null,
        invalid_at text,
        superseded_by text,
        checked_at text,
        version integer not null,
        created_by text not null,
        origin jsonb,
        search tsvector generated always as (
          setweight(to_tsvector('simple', coalesce(title, '')), 'A') ||
          setweight(to_tsvector('simple', coalesce(entity, '')), 'A') ||
          setweight(to_tsvector('simple', $s.tags_text(tags)), 'A') ||
          setweight(to_tsvector('simple', coalesce(body, '')), 'B')
        ) stored
      );
      create index notes_search on $s.notes using gin (search);
      create index notes_scope on $s.notes (scope);

      create table $s.note_sources (
        note_id text not null references $s.notes (id) on delete cascade,
        position integer not null,
        uri text not null,
        cited_at text not null,
        excerpt text,
        untrusted boolean,
        audience jsonb,
        seen text,
        primary key (note_id, position)
      );
      create index note_sources_uri on $s.note_sources (uri);

      create table $s.note_versions (
        note_id text not null references $s.notes (id) on delete cascade,
        version integer not null,
        note jsonb not null,
        edited_at timestamptz not null default now(),
        primary key (note_id, version)
      );

      create table $s.proposals (
        seq bigserial,
        id text primary key,
        note_id text not null,
        target_scope text not null,
        proposed_by text not null,
        proposed_at text not null,
        note_version integer,
        decision text,
        decided_by text,
        decided_at text,
        reason text
      );
      create index proposals_note on $s.proposals (note_id);

      create table $s.log (
        seq bigserial primary key,
        at text not null,
        principal text not null,
        action text not null,
        note_id text,
        detail jsonb
      );

      create table $s.operations (
        key text primary key,
        result text not null,
        at timestamptz not null default now()
      );

      -- Nobody reads memory unless granted: not even roles that can connect to the database.
      revoke all on schema $s from public;
    `,
  },
  {
    version: 2,
    name: "all-of audience tokens",
    sql: `
      -- The parts of an all-of audience token (all:["user:…","group:memory:…"]): a reader must hold every
      -- one. Parts are normalized as single tokens are. Anything malformed, or with no parts, comes back as
      -- itself, a token nobody holds.
      create function $s.om_all_parts(token text) returns text[] language plpgsql immutable as $fn$
      declare
        parts text[];
        list jsonb;
      begin
        list := substr(token, 5)::jsonb;
        -- As core: a list of strings, none of them all-of tokens themselves.
        if jsonb_typeof(list) <> 'array'
           or exists (select 1 from jsonb_array_elements(list) e
                      where jsonb_typeof(e) <> 'string' or e #>> '{}' like 'all:%') then
          return array[token];
        end if;
        parts := array(
          select case when p = 'group:memory:everyone' then 'public'
                      when p like 'user:%' then 'user:' || lower(substr(p, 6))
                      else p end
          from jsonb_array_elements_text(list) p);
        if coalesce(array_length(parts, 1), 0) = 0 then return array[token]; end if;
        -- As core: whoever holds a group:memory: token holds public anyway.
        if exists (select 1 from unnest(parts) p where p like 'group:memory:%') then
          parts := array_remove(parts, 'public');
        end if;
        return parts;
      exception when others then
        return array[token];
      end $fn$;
    `,
  },
  {
    version: 3,
    name: "search splits words at punctuation",
    sql: `
      -- Postgres keeps status.acme.com, billing@stripe.com and a/path as one word each, but core's search
      -- splits them, and so does the query. Not regexp_replace: its letter classes depend on the locale.
      create function $s.om_words(txt text) returns text language sql immutable parallel safe
        as $f$ select translate(coalesce(txt, ''), $p$!"#$%&'()*+,-./:;<=>?@[]^_{|}~$p$ || chr(96), repeat(' ', 32)) $f$;

      -- An existing column's expression can't be changed before Postgres 17. Its index goes with it.
      alter table $s.notes drop column search;
      alter table $s.notes add column search tsvector generated always as (
        setweight(to_tsvector('simple', $s.om_words(title)), 'A') ||
        setweight(to_tsvector('simple', $s.om_words(entity)), 'A') ||
        setweight(to_tsvector('simple', $s.om_words($s.tags_text(tags))), 'A') ||
        setweight(to_tsvector('simple', $s.om_words(body)), 'B')
      ) stored;
      create index notes_search on $s.notes using gin (search);
    `,
  },
  {
    version: 4,
    name: "the person a proposal was made for",
    sql: `alter table $s.proposals add column proposed_for text;`,
  },
  {
    version: 5,
    name: "search finds a word's other English forms",
    sql: `
      -- Every word as it's written, and its English stem beside it: "billed" finds "billing", and a name, a code
      -- or a word in another language still matches as it did. Words as written are weighted A
      -- (title, entity, tags) and B (body), stems C and D, so a query can ask for one or the other.
      alter table $s.notes drop column search;
      alter table $s.notes add column search tsvector generated always as (
        setweight(to_tsvector('simple', $s.om_words(title)), 'A') ||
        setweight(to_tsvector('simple', $s.om_words(entity)), 'A') ||
        setweight(to_tsvector('simple', $s.om_words($s.tags_text(tags))), 'A') ||
        setweight(to_tsvector('simple', $s.om_words(left(body, 200000))), 'B') ||
        setweight(to_tsvector('pg_catalog.english', $s.om_words(title)), 'C') ||
        setweight(to_tsvector('pg_catalog.english', $s.om_words(entity)), 'C') ||
        setweight(to_tsvector('pg_catalog.english', $s.om_words($s.tags_text(tags))), 'C') ||
        setweight(to_tsvector('pg_catalog.english', $s.om_words(left(body, 200000))), 'D')
      ) stored;
      create index notes_search on $s.notes using gin (search);
    `,
  },
  {
    version: 6,
    name: "personal notes their owner allows in channels",
    // What the owner allowed, as a digest of the text: a version from before this one leaves the column alone when it
    // edits a note, and the new text wasn't allowed.
    sql: `alter table $s.notes add column in_channels text;`,
  },
];

/** unmeasured: how long one migration may run. */
const MIGRATION_TIMEOUT_MS = 10 * 60_000;

const quote = (schema: string) => `"${checkSchemaName(schema)}"`;

export interface MigrateOptions {
  /** Default `open_memory`. */
  schema?: string;
  /**
   * Accept a schema newer than this version knows, instead of refusing. Migrations only add, so an older
   * deploy (a rollback) still works on it. Default false.
   */
  allowNewer?: boolean;
}

/**
 * Creates the schema if it's missing and applies the migrations it hasn't had, in order. Safe to run from
 * several processes at once: they queue on an advisory lock. Returns the versions it applied.
 */
export async function migrate(pool: Pool, options: MigrateOptions = {}): Promise<number[]> {
  const schema = checkSchemaName(options.schema ?? "open_memory");
  const s = quote(schema);
  return transaction(pool, async (client) => {
    const applied: number[] = [];
    // One key per schema, so migrating two schemas in one database doesn't serialise them.
    await client.query("select pg_advisory_xact_lock(hashtext($1))", [`open-memory:${schema}`]);
    // Refuse a schema some other app already uses: migrate revokes PUBLIC's access to it below.
    const existing = await client.query<{ tables: string; ours: string; made: boolean }>(
      `select (select count(*) from pg_tables where schemaname = $1) as tables,
              (select count(*) from pg_tables where schemaname = $1 and tablename = 'schema_migrations') as ours,
              exists (select 1 from pg_namespace where nspname = $1) as made`,
      [schema],
    );
    const row = existing.rows[0] as { tables: string; ours: string; made: boolean };
    if (Number(row.tables) > 0 && Number(row.ours) === 0)
      throw new Error(
        `schema ${schema} already has tables that open-memory didn't make; pick a schema of its own`,
      );
    // "if not exists" still needs the right to create, so ask only for what is missing.
    if (!row.made)
      await client.query(`create schema if not exists ${s}`).catch((error: unknown) => {
        if ((error as { code?: string }).code !== "42501") throw error;
        throw new Error(
          `schema ${schema} doesn't exist and this database role can't create it; grant the role CREATE on the database, or create the schema for it (create schema ${schema} authorization <role>)`,
        );
      });
    await client.query(`revoke all on schema ${s} from public`);
    if (Number(row.ours) === 0)
      await client.query(
        `create table ${s}.schema_migrations (version integer primary key, name text not null, applied_at timestamptz not null default now())`,
      );
    const done = new Set(
      (await client.query<{ version: number }>(`select version from ${s}.schema_migrations`)).rows.map(
        (r) => r.version,
      ),
    );
    const newest = Math.max(0, ...done);
    const known = Math.max(...migrations.map((m) => m.version));
    if (newest > known && !options.allowNewer)
      throw new Error(
        `schema ${schema} is at version ${newest}, newer than this open-memory knows (${known}); upgrade open-memory`,
      );
    for (const m of migrations) {
      if (done.has(m.version)) continue;
      // Rewriting a big table may take longer than the pool's query_timeout allows.
      await client.query({
        text: m.sql.replaceAll("$s", s),
        query_timeout: MIGRATION_TIMEOUT_MS,
      } as QueryConfig);
      await client.query(`insert into ${s}.schema_migrations (version, name) values ($1, $2)`, [
        m.version,
        m.name,
      ]);
      applied.push(m.version);
    }
    return applied;
  });
}

/** `migrate` over a connection string, with its own short-lived pool. What `open-memory migrate` runs. */
export async function migrateDatabase(
  connectionString: string,
  options: { schema?: string } = {},
): Promise<number[]> {
  checkSchemaName(options.schema ?? "open_memory");
  const pool = new pg.Pool({ connectionString, max: 1 });
  try {
    return await migrate(pool, options);
  } finally {
    await pool.end();
  }
}
