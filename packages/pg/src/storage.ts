import { createHash } from "node:crypto";
import {
  type LogEntry,
  type Note,
  OpenMemoryError,
  type Proposal,
  type SearchHit,
  type SearchQuery,
  type SourceRef,
  type Storage,
  terms,
} from "@dholliday3/open-memory-core";
import type { Pool, PoolClient } from "pg";
import { checkSchemaName } from "./schema.js";
import { transaction } from "./transaction.js";

export interface PostgresOptions {
  /** The schema holding open-memory's tables. Default `open_memory`. Create it with `migrate`. */
  schema?: string;
}

type Db = Pick<Pool, "query" | "connect">;

interface NoteRow {
  id: string;
  scope: string;
  title: string;
  body: string;
  entity: string | null;
  tags: string[];
  audience: string[];
  owner: string;
  status: string;
  pinned: boolean;
  valid_from: string;
  invalid_at: string | null;
  superseded_by: string | null;
  checked_at: string | null;
  version: number;
  created_by: string;
  origin: Note["origin"] | null;
  in_channels: string | null;
}

interface SourceRow {
  note_id: string;
  uri: string;
  cited_at: string;
  excerpt: string | null;
  untrusted: boolean | null;
  audience: SourceRef["audience"] | null;
  seen: string | null;
}

const NOTE_COLUMNS =
  "id, scope, title, body, entity, tags, audience, owner, status, pinned, valid_from, invalid_at, superseded_by, checked_at, version, created_by, origin, in_channels";

function toNote(row: NoteRow, sources: SourceRow[]): Note {
  const note: Note = {
    id: row.id,
    title: row.title,
    scope: row.scope as Note["scope"],
    audience: row.audience,
    owner: row.owner,
    sources: sources.map(toSource),
    tags: row.tags,
    validFrom: row.valid_from,
    status: row.status as Note["status"],
    pinned: row.pinned,
    createdBy: row.created_by,
    version: row.version,
    body: row.body,
  };
  if (row.entity !== null) note.entity = row.entity;
  if (row.invalid_at !== null) note.invalidAt = row.invalid_at;
  if (row.superseded_by !== null) note.supersededBy = row.superseded_by;
  if (row.checked_at !== null) note.checkedAt = row.checked_at;
  if (row.origin !== null) note.origin = row.origin;
  if (row.in_channels !== null && row.in_channels === allowedText(note)) note.inChannels = true;
  return note;
}

function toSource(row: SourceRow): SourceRef {
  const s: SourceRef = { uri: row.uri, citedAt: row.cited_at };
  if (row.excerpt !== null) s.excerpt = row.excerpt;
  if (row.untrusted !== null) s.untrusted = row.untrusted;
  if (row.audience !== null) s.audience = row.audience;
  if (row.seen !== null) s.seen = row.seen;
  return s;
}

function noteParams(n: Note): unknown[] {
  return [
    n.id,
    n.scope,
    n.title,
    n.body,
    n.entity ?? null,
    n.tags,
    n.audience,
    n.owner,
    n.status,
    n.pinned,
    n.validFrom,
    n.invalidAt ?? null,
    n.supersededBy ?? null,
    n.checkedAt ?? null,
    n.version,
    n.createdBy,
    n.origin === undefined ? null : JSON.stringify(n.origin),
    n.inChannels === true ? allowedText(n) : null,
  ];
}

function toProposal(row: Record<string, unknown>): Proposal {
  const p: Proposal = {
    id: row.id as string,
    noteId: row.note_id as string,
    targetScope: row.target_scope as Proposal["targetScope"],
    proposedBy: row.proposed_by as string,
    proposedAt: row.proposed_at as string,
  };
  if (row.proposed_for !== null) p.proposedFor = row.proposed_for as string;
  if (row.note_version !== null) p.noteVersion = row.note_version as number;
  if (row.decision !== null) p.decision = row.decision as Proposal["decision"];
  if (row.decided_by !== null) p.decidedBy = row.decided_by as string;
  if (row.decided_at !== null) p.decidedAt = row.decided_at as string;
  if (row.reason !== null) p.reason = row.reason as string;
  return p;
}

function proposalParams(p: Proposal): unknown[] {
  return [
    p.id,
    p.noteId,
    p.targetScope,
    p.proposedBy,
    p.proposedAt,
    p.noteVersion ?? null,
    p.decision ?? null,
    p.decidedBy ?? null,
    p.decidedAt ?? null,
    p.reason ?? null,
    p.proposedFor ?? null,
  ];
}

/**
 * unmeasured beyond `open-memory-bench search`: how much another form of a word counts, beside notes that have the
 * word itself. The same as core's search.
 */
const BESIDE_THE_WORD = 0.1;
/**
 * Weights in the order D, C, B, A: title, entity and tags count more than the body, among the words as written (A, B)
 * or among their stems (C, D). `ts_rank` ignores which weights a query asks for, so the others are zero here.
 */
const WEIGHTS = { AB: "{0, 0, 0.4, 1}", CD: "{0.4, 1, 0, 0}" };

/** How well a note matches one of `q`'s queries: the sum over its words, which `ts_rank` averages. */
const rank = (query: string, words: keyof typeof WEIGHTS): string =>
  `(numnode(q.${query}) + 1) / 2 * ts_rank('${WEIGHTS[words]}', n.search, q.${query})`;

/** The words `keywordSearch` looks for, each also as the start of a longer word when it has three or more letters. */
function searchWords(text: string): { words: string[]; starts: string[] } | undefined {
  const words = terms(text).slice(0, 32);
  if (words.length === 0) return undefined;
  return { words, starts: words.map((w) => (w.length >= 3 ? `${w}:*AB` : `${w}:AB`)) };
}

/** The text a note's owner saw when they allowed it in channels. */
const allowedText = (n: Pick<Note, "title" | "body">): string =>
  createHash("sha256")
    .update(JSON.stringify([n.title, n.body]))
    .digest("hex");

/** An audience token as `canRead` compares it: `user:` lowercased, `group:memory:everyone` is `public`. */
function normalizeToken(t: string): string {
  if (t === "group:memory:everyone") return "public";
  return t.startsWith("user:") ? `user:${t.slice(5).toLowerCase()}` : t;
}

/** Postgres refuses NUL in text, so refuse it here as the bad input it is rather than as a driver error. */
function refuseNul(note: Note): void {
  const texts = [
    note.id,
    note.title,
    note.body,
    note.entity ?? "",
    ...note.tags,
    ...note.audience,
    ...note.sources.flatMap((src) => [src.uri, src.excerpt ?? ""]),
  ];
  if (texts.some((t) => typeof t === "string" && t.includes("\u0000")))
    throw new OpenMemoryError("bad_request", "Text can't contain the NUL character.", ["body"]);
}

/**
 * Keeps notes in Postgres, in the tables `migrate` creates. Updates take a row lock, so of two edits from
 * the same version exactly one wins and the other is told to read again. Its search is Postgres full-text
 * search, filtered in the query to what every reader may read.
 */
export function postgres(pool: Db, options: PostgresOptions = {}): Storage {
  const s = `"${checkSchemaName(options.schema ?? "open_memory")}"`;

  async function sourcesOf(
    db: Pick<Pool, "query"> | PoolClient,
    ids: string[],
  ): Promise<Map<string, SourceRow[]>> {
    const by = new Map<string, SourceRow[]>();
    if (ids.length === 0) return by;
    const { rows } = await db.query<SourceRow>(
      `select note_id, uri, cited_at, excerpt, untrusted, audience, seen from ${s}.note_sources where note_id = any($1) order by note_id, position`,
      [ids],
    );
    for (const r of rows) {
      const list = by.get(r.note_id) ?? [];
      list.push(r);
      by.set(r.note_id, list);
    }
    return by;
  }

  async function writeSources(client: PoolClient, note: Note): Promise<void> {
    await client.query(`delete from ${s}.note_sources where note_id = $1`, [note.id]);
    for (const [i, src] of note.sources.entries())
      await client.query(
        `insert into ${s}.note_sources (note_id, position, uri, cited_at, excerpt, untrusted, audience, seen) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          note.id,
          i,
          src.uri,
          src.citedAt,
          src.excerpt ?? null,
          src.untrusted ?? null,
          src.audience === undefined ? null : JSON.stringify(src.audience),
          src.seen ?? null,
        ],
      );
  }

  const inTransaction = <T>(fn: (client: PoolClient) => Promise<T>) => transaction(pool, fn);

  /** Runs reads in one snapshot, so a note and its sources come from the same moment. */
  const inSnapshot = <T>(fn: (client: PoolClient) => Promise<T>) =>
    transaction(pool, fn, "begin isolation level repeatable read read only");

  const insertNote = `insert into ${s}.notes (${NOTE_COLUMNS}) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`;

  return {
    async get(id) {
      return inSnapshot(async (client) => {
        const { rows } = await client.query<NoteRow>(`select ${NOTE_COLUMNS} from ${s}.notes where id = $1`, [
          id,
        ]);
        const row = rows[0];
        if (!row) return undefined;
        return toNote(row, (await sourcesOf(client, [id])).get(id) ?? []);
      });
    },

    async list() {
      return inSnapshot(async (client) => {
        const { rows } = await client.query<NoteRow>(`select ${NOTE_COLUMNS} from ${s}.notes order by id`);
        const sources = await sourcesOf(
          client,
          rows.map((r) => r.id),
        );
        return rows.map((r) => toNote(r, sources.get(r.id) ?? []));
      });
    },

    async create(note, operation) {
      refuseNul(note);
      return inTransaction(async (client) => {
        if (operation) {
          // Waits for another call holding the same key, then finds it taken.
          const { rowCount } = await client.query(
            `insert into ${s}.operations (key, result) values ($1, $2) on conflict (key) do nothing`,
            [operation.key, operation.result],
          );
          if (rowCount === 0) return false;
        }
        await client.query(insertNote, noteParams(note));
        await writeSources(client, note);
        return true;
      });
    },

    async update(note, expectedVersion) {
      refuseNul(note);
      return inTransaction(async (client) => {
        const { rows } = await client.query<NoteRow>(
          `select ${NOTE_COLUMNS} from ${s}.notes where id = $1 for update`,
          [note.id],
        );
        const old = rows[0];
        if (!old || old.version !== expectedVersion) return false;
        const previous = toNote(old, (await sourcesOf(client, [note.id])).get(note.id) ?? []);
        // A plain insert: two updates from one version can't both keep their history, so the second fails.
        await client.query(`insert into ${s}.note_versions (note_id, version, note) values ($1, $2, $3)`, [
          note.id,
          previous.version,
          JSON.stringify(previous),
        ]);
        const params = noteParams(note);
        await client.query(
          `update ${s}.notes set scope = $2, title = $3, body = $4, entity = $5, tags = $6, audience = $7, owner = $8,
             status = $9, pinned = $10, valid_from = $11, invalid_at = $12, superseded_by = $13, checked_at = $14,
             version = $15, created_by = $16, origin = $17, in_channels = $18
           where id = $1`,
          params,
        );
        await writeSources(client, note);
        return true;
      });
    },

    async delete(id) {
      // Versions and sources go with the note (on delete cascade).
      await pool.query(`delete from ${s}.notes where id = $1`, [id]);
    },

    async versions(id) {
      const { rows } = await pool.query<{ note: Note }>(
        `select note from ${s}.note_versions where note_id = $1 order by version`,
        [id],
      );
      return rows.map((r) => r.note);
    },

    async createProposal(p) {
      await pool.query(
        `insert into ${s}.proposals (id, note_id, target_scope, proposed_by, proposed_at, note_version, decision, decided_by, decided_at, reason, proposed_for)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        proposalParams(p),
      );
    },

    async getProposal(id) {
      const { rows } = await pool.query(`select * from ${s}.proposals where id = $1`, [id]);
      return rows[0] ? toProposal(rows[0]) : undefined;
    },

    async listProposals() {
      const { rows } = await pool.query(`select * from ${s}.proposals order by seq`);
      return rows.map(toProposal);
    },

    async updateProposal(p) {
      await pool.query(
        `insert into ${s}.proposals (id, note_id, target_scope, proposed_by, proposed_at, note_version, decision, decided_by, decided_at, reason, proposed_for)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         on conflict (id) do update set note_id = excluded.note_id, target_scope = excluded.target_scope,
           proposed_by = excluded.proposed_by, proposed_at = excluded.proposed_at, note_version = excluded.note_version,
           decision = excluded.decision, decided_by = excluded.decided_by, decided_at = excluded.decided_at,
           reason = excluded.reason, proposed_for = excluded.proposed_for`,
        proposalParams(p),
      );
    },

    async appendLog(entry: LogEntry) {
      await pool.query(
        `insert into ${s}.log (at, principal, action, note_id, detail) values ($1, $2, $3, $4, $5)`,
        [
          entry.at,
          entry.principal,
          entry.action,
          entry.noteId ?? null,
          entry.detail === undefined ? null : JSON.stringify(entry.detail),
        ],
      );
    },

    async readLog() {
      const { rows } = await pool.query(
        `select at, principal, action, note_id, detail from ${s}.log order by seq`,
      );
      return rows.map((r) => {
        const e: LogEntry = { at: r.at, principal: r.principal, action: r.action };
        if (r.note_id !== null) e.noteId = r.note_id;
        if (r.detail !== null) e.detail = r.detail;
        return e;
      });
    },

    async getOperation(key) {
      const { rows } = await pool.query<{ result: string }>(
        `select result from ${s}.operations where key = $1`,
        [key],
      );
      return rows[0]?.result;
    },

    async putOperation(key, result) {
      await pool.query(
        `insert into ${s}.operations (key, result) values ($1, $2) on conflict (key) do update set result = excluded.result`,
        [key, result],
      );
    },

    async search(query: SearchQuery): Promise<SearchHit[]> {
      const asked = searchWords(query.text);
      const limit = Math.floor(Number(query.limit));
      if (!asked || query.readers.length === 0 || !Number.isFinite(limit) || limit <= 0) return [];
      const params: unknown[] = [asked.words, Math.min(limit, 1000), asked.starts];
      // Each reader must hold one of the note's audience tokens, compared as canRead compares them. Readers
      // with the same tokens need only one check.
      const readerSets = new Map<string, string[]>();
      for (const reader of query.readers) {
        const tokens = [...new Set(reader.map(normalizeToken))].sort();
        readerSets.set(JSON.stringify(tokens), tokens);
      }
      const filters = [...readerSets.values()].map((tokens) => {
        params.push(tokens);
        // An all-of token (`all:["user:…","group:memory:…"]`, written normalized by core) needs every part.
        return `exists (select 1 from unnest(n.audience) a
                  where case when a like 'all:%' then ${s}.om_all_parts(a) <@ $${params.length}::text[]
                             else (case when a = 'group:memory:everyone' then 'public'
                                        when a like 'user:%' then 'user:' || lower(substr(a, 6))
                                        else a end) = any($${params.length}::text[]) end)`;
      });
      const readable = `n.superseded_by is null and n.status in ('approved', 'proposed', 'stale')
              and ${filters.join(" and ")}`;
      const { rows } = await pool.query<{ id: string; score: number }>(
        // A word some readable note has as written counts by its other forms only a little; otherwise they count in
        // full, so "billed" finds billing, and "billing" isn't lost among notes about Bill.
        `with word as (
           select word, start, exists (
                    select 1 from ${s}.notes n where n.search @@ to_tsquery('simple', word || ':AB') and ${readable}
                  ) as seen
             from unnest($1::text[], $3::text[]) as w (word, start)
         ), q as (
           select to_tsquery('simple', coalesce(string_agg(case when seen then word || ':AB' else start end, ' | '), ''))
                    as written,
                  to_tsquery('pg_catalog.english', coalesce(string_agg(word || ':CD', ' | ') filter (where not seen), ''))
                    as stems,
                  to_tsquery('simple', coalesce(string_agg(start, ' | ') filter (where seen), '')) as longer,
                  to_tsquery('pg_catalog.english', coalesce(string_agg(word || ':CD', ' | ') filter (where seen), ''))
                    as forms
             from word
         )
         select n.id, ${rank("written", "AB")} + ${rank("stems", "CD")}
                        + ${BESIDE_THE_WORD} * (least(${rank("longer", "AB")}, 1) + ${rank("forms", "CD")}) as score
           from ${s}.notes n, q
          where n.search @@ (to_tsquery('simple', array_to_string($3::text[], ' | ')) ||
                             to_tsquery('pg_catalog.english', array_to_string($1::text[], ':CD | ') || ':CD'))
            and ${readable}
          order by score desc, n.id
          limit $2`,
        params,
      );
      return rows.map((r) => ({ id: r.id, score: Number(r.score) }));
    },
  };
}
