import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fromRoom, isRefusal, openMemory, type Storage } from "@dholliday3/open-memory-core";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { checkSchemaName, migrate, migrations, postgres } from "../src/index.js";
import { databaseUrl, direct, freshSchema, pool } from "./helpers.js";

const ana = { id: "U-ana", email: "ana@acme.test", kind: "user" as const };
const people = { "U-ana": { name: "Ana", email: "ana@acme.test", groups: ["admins"] } };

/** A schema as an earlier version left it, with no notes yet. */
async function schemaAt(db: pg.Pool, schema: string, version: number) {
  await db.query(`create schema "${schema}"`);
  await db.query(
    `create table "${schema}".schema_migrations (version integer primary key, name text not null)`,
  );
  for (const m of migrations.filter((m) => m.version <= version)) {
    await db.query(m.sql.replaceAll("$s", `"${schema}"`));
    await db.query(`insert into "${schema}".schema_migrations values ($1, $2)`, [m.version, m.name]);
  }
}

/** A note as an earlier version wrote it, before later ones added columns. */
const insertOld = (db: pg.Pool, schema: string, note: { id: string; title: string; body: string }) =>
  db.query(
    `insert into "${schema}".notes
       (id, scope, title, body, audience, owner, status, valid_from, version, created_by)
     values ($1, 'company', $2, $3, '{public}', 'user:ana@acme.test', 'approved', '2026-01-01T00:00:00.000Z', 1,
       'user:ana@acme.test')`,
    [note.id, note.title, note.body],
  );

describe("schema names", () => {
  it("accepts only plain lowercase names", () => {
    expect(checkSchemaName("open_memory")).toBe("open_memory");
    for (const bad of ['x"; drop table y; --', "Open", "1abc", "", "a".repeat(64)])
      expect(() => checkSchemaName(bad)).toThrow();
    expect(() => postgres({} as pg.Pool, { schema: 'a"b' })).toThrow();
    for (const reserved of ["public", "information_schema", "pg_catalog", "pg_anything"])
      expect(() => checkSchemaName(reserved)).toThrow(/pick a schema of its own/);
  });
});

describe.skipIf(!databaseUrl)("postgres storage", () => {
  const db = databaseUrl ? pool() : (undefined as unknown as pg.Pool);

  it("migrates once, and two processes migrating at once apply each step once", async () => {
    const schema = `om_test_${randomBytes(5).toString("hex")}`;
    const [a, b] = await Promise.all([migrate(pool(), { schema }), migrate(pool(), { schema })]);
    expect([...a, ...b].sort()).toEqual(migrations.map((m) => m.version));
    expect(await migrate(db, { schema })).toEqual([]);
    await db.query(`drop schema "${schema}" cascade`);
  });

  it.skipIf(!direct)(
    "migrates a schema made for a role that can't create schemas, and starts on it again",
    async () => {
      const schema = `om_test_${randomBytes(5).toString("hex")}`;
      const role = `om_own_${randomBytes(4).toString("hex")}`;
      const url = new URL(databaseUrl as string);
      url.username = role;
      url.password = randomBytes(12).toString("hex");
      await db.query(`create role ${role} login password '${url.password}'`);
      await db.query(`create schema "${schema}" authorization ${role}`);
      const own = new pg.Pool({ connectionString: url.toString(), max: 1 });
      try {
        expect(await migrate(own, { schema })).toContain(1);
        expect(await migrate(own, { schema })).toEqual([]);
        await expect(migrate(own, { schema: `${schema}_x` })).rejects.toThrow(/can't create it/);
        // A role that may only use the tables starts on a schema that is already up to date.
        await db.query(`alter schema "${schema}" owner to current_user`);
        await db.query(`grant usage on schema "${schema}" to ${role}`);
        expect(await migrate(own, { schema })).toEqual([]);
      } finally {
        await own.end();
        await db.query(`drop schema "${schema}" cascade`);
        await db.query(`drop owned by ${role}`);
        await db.query(`drop role ${role}`);
      }
    },
  );

  it.skipIf(!direct)("fails the call, not the process, when Postgres drops a connection in use", async () => {
    const schema = await freshSchema(db);
    const script = fileURLToPath(new URL("fixtures/lost-connection.mjs", import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--experimental-transform-types",
      "--no-warnings",
      "--conditions=@dholliday3/open-memory-source",
      script,
      databaseUrl as string,
      schema,
    ]);
    expect(JSON.parse(stdout)).toEqual({
      read: "rejected",
      "after read": 0,
      write: "rejected",
      "after write": 0,
      migrate: "rejected",
      "after migrate": 0,
    });
  });

  it("refuses a schema another app already keeps tables in", async () => {
    const schema = `om_test_${randomBytes(5).toString("hex")}`;
    await db.query(`create schema "${schema}"`);
    await db.query(`create table "${schema}".orders (id int)`);
    await db.query(`grant usage on schema "${schema}" to public`);
    try {
      await expect(migrate(db, { schema })).rejects.toThrow(/didn't make/);
      const { rows } = await db.query("select has_schema_privilege('pg_monitor', $1, 'usage') as usage", [
        schema,
      ]);
      expect(rows[0].usage).toBe(true);
    } finally {
      await db.query(`drop schema "${schema}" cascade`);
    }
  });

  it("makes notes written before an upgrade findable by the words the upgrade splits", async () => {
    const schema = `om_test_${randomBytes(5).toString("hex")}`;
    try {
      await schemaAt(db, schema, 2);
      await insertOld(db, schema, { id: "old", title: "Billing/Invoices", body: "Sent on the 1st." });
      const s = postgres(db, { schema });
      const find = () => s.search?.({ text: "invoices", readers: [["public"]], limit: 10 });
      const { rows } = await db.query(
        `select id from "${schema}".notes where search @@ to_tsquery('simple', 'invoices')`,
      );
      expect(rows).toEqual([]);
      await migrate(db, { schema });
      expect(await find()).toHaveLength(1);
    } finally {
      await db.query(`drop schema "${schema}" cascade`);
    }
  });

  it("upgrades a database with notes in it, which then finds a word's other forms", async () => {
    const schema = `om_test_${randomBytes(5).toString("hex")}`;
    try {
      await schemaAt(db, schema, 4);
      await insertOld(db, schema, {
        id: "bill",
        title: "Billing errors",
        body: "Refund the second charge. Kundin Müller, code INV-2207.",
      });
      expect(await migrate(db, { schema })).toEqual([5, 6]);
      const s = postgres(db, { schema });
      const find = async (text: string) =>
        (await s.search?.({ text, readers: [["public"]], limit: 10 }))?.map((h) => h.id);
      for (const words of ["double billed", "charges", "refunded", "billing", "müller", "INV-2207", "bill"])
        expect([words, await find(words)]).toEqual([words, ["bill"]]);
      const note = await s.get("bill");
      expect(note?.version).toBe(1);
      expect(note?.audience).toEqual(["public"]);
      expect(note?.inChannels).toBeUndefined();
    } finally {
      await db.query(`drop schema "${schema}" cascade`);
    }
  });

  it("drops the permission for channels when a version from before it edits the note", async () => {
    const schema = await freshSchema(db);
    const s = postgres(db, { schema });
    const r = await openMemory({ storage: s, people }).write({
      principal: ana,
      room: { kind: "dm", principal: ana },
      title: "Simply",
      body: "Plain words.",
      inChannels: true,
      sources: [{ uri: "conversation:dm:ana@acme.test/m1" }],
    });
    if (!r.written) throw new Error("not written");
    expect((await s.get(r.note.id))?.inChannels).toBe(true);
    await db.query(`update "${schema}".notes set body = 'On leave in May.', version = 2`);
    expect((await s.get(r.note.id))?.inChannels).toBeUndefined();
  });

  it("ranks the word itself above a look-alike, however often that one appears", async () => {
    const schema = await freshSchema(db);
    const s = postgres(db, { schema });
    const add = (id: string, title: string, body: string) => s.create({ ...base, id, title, body });
    for (let i = 0; i < 6; i++) {
      await add(`bill-${i}`, "Bill's desk", "Bill has Bill's key, and billed Bill for it. ".repeat(5));
      await add(`striped-${i}`, "Striped tape", "Striped tape, stripes and striped cones. ".repeat(5));
    }
    await add("billing", "Refunds", "Billing errors go back the same day.");
    await add("stripe", "Payouts", "They run through Stripe.");
    const first = async (text: string) =>
      (await s.search?.({ text, readers: [["public"]], limit: 1 }))?.map((h) => h.id);
    expect(await first("billing")).toEqual(["billing"]);
    expect(await first("stripe")).toEqual(["stripe"]);
    // Nor does a note with many longer words that start with it.
    const starts =
      "project product process problem profit promise proof proper protect provide prove prompt program";
    await add("starts", "Processes", `${starts} progress proceed produce profile prototype.`);
    await add("pro", "Plans", "The Pro tier has audit logs.");
    expect(await first("What does Pro include?")).toEqual(["pro"]);
  });

  it("refuses a schema newer than it knows, unless told a rollback is fine", async () => {
    const schema = await freshSchema(db);
    await db.query(`insert into "${schema}".schema_migrations (version, name) values (999, 'future')`);
    await expect(migrate(db, { schema })).rejects.toThrow(/newer than this open-memory knows/);
    await expect(migrate(db, { schema, allowNewer: true })).resolves.toEqual([]);
  });

  it("gives the second of two concurrent edits stale_version", async () => {
    const schema = await freshSchema(db);
    const options = {
      people,
      audience: fromRoom({
        known: (uri: string) => (uri.startsWith("doc:public/") ? ["public"] : undefined),
      }),
    };
    // Both edits read version 1 before either writes: each instance's update waits for the other to arrive.
    let arrived = 0;
    let release: () => void = () => {};
    const bothReady = new Promise<void>((r) => {
      release = r;
    });
    let racing = false;
    const gated = (storage: Storage): Storage => ({
      ...storage,
      async update(note, expected) {
        if (racing) {
          arrived += 1;
          if (arrived === 2) release();
          await bothReady;
        }
        return storage.update(note, expected);
      },
    });
    const one = openMemory({ ...options, storage: gated(postgres(pool(), { schema })) });
    const two = openMemory({ ...options, storage: gated(postgres(pool(), { schema })) });
    const room = {
      kind: "channel" as const,
      id: "C-general",
      visibility: "public" as const,
      members: [{ principal: ana, kind: "member" as const }],
    };
    const r = await one.write({
      principal: ana,
      room,
      title: "Refund window",
      body: "30 days.",
      scope: "company",
      sources: [{ uri: "doc:public/refunds" }],
    });
    if (!r.written) throw new Error("not written");
    racing = true;
    const results = await Promise.allSettled([
      one.edit({ principal: ana, room, noteId: r.note.id, body: "45 days." }),
      two.edit({ principal: ana, room, noteId: r.note.id, body: "60 days." }),
    ]);
    const failed = results.filter((x) => x.status === "rejected") as PromiseRejectedResult[];
    expect(failed).toHaveLength(1);
    expect(isRefusal(failed[0]?.reason) && failed[0]?.reason.code).toBe("stale_version");
    const stored = await postgres(db, { schema }).get(r.note.id);
    expect(stored?.version).toBe(2);
    expect((await postgres(db, { schema }).versions(r.note.id)).map((v) => v.body)).toEqual(["30 days."]);
  });

  it("writes one note when a retry overlaps the first try, and answers both with it", async () => {
    const schema = await freshSchema(db);
    const instances = [0, 1].map(() => openMemory({ people, storage: postgres(pool(), { schema }) }));
    const room = { kind: "dm" as const, principal: ana };
    for (let i = 0; i < 10; i++) {
      const input = { principal: ana, room, title: `Note ${i}`, body: "Once.", operationId: `op-${i}` };
      const [a, b] = await Promise.all(instances.map((m) => m.write(input)));
      expect(a?.written && b?.written && a.note.id === b.note.id).toBe(true);
    }
    expect(await instances[0]?.config.storage.list()).toHaveLength(10);
  });

  it.skipIf(!direct)(
    "keeps the schema from a role without a grant, and lets one in once granted",
    async () => {
      const schema = await freshSchema(db);
      await postgres(db, { schema }).appendLog({
        at: "2026-12-17T00:00:00.000Z",
        principal: "user:a",
        action: "write",
      });
      const role = `om_ro_${randomBytes(4).toString("hex")}`;
      const password = randomBytes(12).toString("hex");
      await db.query(`create role ${role} login password '${password}'`);
      const url = new URL(databaseUrl as string);
      url.username = role;
      url.password = password;
      const ro = new pg.Pool({ connectionString: url.toString(), max: 1 });
      try {
        for (const table of ["notes", "note_versions", "note_sources", "proposals", "log", "operations"])
          await expect(ro.query(`select * from "${schema}".${table}`)).rejects.toMatchObject({
            code: "42501",
          });
        await expect(postgres(ro, { schema }).readLog()).rejects.toMatchObject({ code: "42501" });
        await db.query(`grant usage on schema "${schema}" to ${role}`);
        await db.query(`grant select on all tables in schema "${schema}" to ${role}`);
        expect(await postgres(ro, { schema }).readLog()).toHaveLength(1);
      } finally {
        await ro.end();
        await db.query(`drop owned by ${role}`);
        await db.query(`drop role ${role}`);
      }
    },
  );

  it("ranks title matches first and finds words by prefix", async () => {
    const schema = await freshSchema(db);
    const s = postgres(db, { schema });
    const base = {
      scope: "company" as const,
      audience: ["public"],
      owner: "user:ana@acme.test",
      sources: [],
      tags: [],
      validFrom: "2026-12-17T00:00:00.000Z",
      status: "approved" as const,
      pinned: false,
      createdBy: "user:ana@acme.test",
      version: 1,
    };
    await s.create({ ...base, id: "a", title: "Office hours", body: "Mentions refunds once." });
    await s.create({ ...base, id: "b", title: "Refunds policy", body: "Refunds within 30 days." });
    const hits = await s.search?.({ text: "refund", readers: [["public"]], limit: 10 });
    expect(hits?.map((h) => h.id)).toEqual(["b", "a"]);
    expect(await s.search?.({ text: "!!! ''' &|", readers: [["public"]], limit: 10 })).toEqual([]);
  });

  const base = {
    scope: "company" as const,
    audience: ["public"],
    owner: "user:ana@acme.test",
    sources: [],
    tags: [] as string[],
    validFrom: "2026-12-17T00:00:00.000Z",
    status: "approved" as const,
    pinned: false,
    createdBy: "user:ana@acme.test",
    version: 1,
  };

  it("finds notes by tag, and doesn't match every note on short or common words", async () => {
    const s = postgres(db, { schema: await freshSchema(db) });
    await s.create({ ...base, id: "t", title: "Discounts", body: "Ask Sam.", tags: ["pricing"] });
    await s.create({ ...base, id: "u", title: "A note", body: "It is what it is." });
    expect(
      (await s.search?.({ text: "pricing", readers: [["public"]], limit: 10 }))?.map((h) => h.id),
    ).toEqual(["t"]);
    expect(await s.search?.({ text: "what is a", readers: [["public"]], limit: 10 })).toEqual([]);
    // A fractional limit is rounded down rather than sent to Postgres.
    expect(await s.search?.({ text: "pricing", readers: [["public"]], limit: 1.5 })).toHaveLength(1);
    expect(await s.search?.({ text: "pricing", readers: [["public"]], limit: Number.NaN })).toEqual([]);
  });

  it("doesn't let archived notes crowd live ones out of search", async () => {
    const schema = await freshSchema(db);
    const storage = postgres(db, { schema });
    for (const id of ["old-1", "old-2", "old-3"])
      await storage.create({ ...base, id, title: "Refund", body: "Old refund rule.", status: "archived" });
    await storage.create({ ...base, id: "live", title: "Refund policy", body: "30 days." });
    expect(
      (await storage.search?.({ text: "refund", readers: [["public"]], limit: 2 }))?.map((h) => h.id),
    ).toEqual(["live"]);
    const om = openMemory({ people, storage });
    const room = {
      kind: "channel" as const,
      id: "C-general",
      visibility: "public" as const,
      members: [{ principal: ana, kind: "member" as const }],
    };
    expect(
      (await om.search({ principal: ana, room, query: "refund", limit: 1 })).map((r) => r.note.id),
    ).toEqual(["live"]);
    await expect(om.search({ principal: ana, room, query: "refund", limit: 2.5 })).rejects.toMatchObject({
      code: "bad_request",
    });
  });

  it("searches all-of tokens by their normalized parts, and lets nobody read a malformed one", async () => {
    const schema = await freshSchema(db);
    const s = postgres(db, { schema });
    const parts = async (token: string) =>
      (await db.query<{ p: string[] }>(`select "${schema}".om_all_parts($1) as p`, [token])).rows[0]?.p;
    expect(await parts('all:["user:Ben@Acme.test","group:memory:everyone","group:slack:C0Eng"]')).toEqual([
      "user:ben@acme.test",
      "public",
      "group:slack:C0Eng",
    ]);
    for (const bad of [
      "all:nope",
      "all:[]",
      'all:{"a":"public"}',
      "all:[",
      'all:[1,"public"]',
      'all:["all:x","public"]',
    ])
      expect(await parts(bad)).toEqual([bad]);
    // Storage doesn't check tokens; a hand-edited row with broken ones still searches without error.
    for (const [id, audience] of [
      ["mixed", ['all:["user:Ben@Acme.test","group:memory:sales"]']],
      ["broken", ["all:nope", "all:[]", 'all:[1,"public"]']],
      // Whitespace JSON allows reads the same as in core.
      ["spaced", ['all: ["user:ben@acme.test", "group:memory:sales"]']],
    ] as const)
      await s.create({ ...base, id, audience: [...audience], title: `Floor ${id}`, body: "Floor." });
    const ids = async (readers: string[][]) =>
      (await s.search?.({ text: "floor", readers, limit: 10 }))?.map((h) => h.id).sort();
    expect(await ids([["user:ben@acme.test", "public", "group:memory:sales"]])).toEqual(["mixed", "spaced"]);
    expect(await ids([["user:ben@acme.test", "public"]])).toEqual([]);
    expect(await ids([["public", "1"]])).toEqual([]);
  });

  it("refuses NUL as bad input, and keeps every version's history", async () => {
    const s = postgres(db, { schema: await freshSchema(db) });
    await expect(s.create({ ...base, id: "n", title: "T", body: "a\u0000b" })).rejects.toMatchObject({
      code: "bad_request",
    });
    await s.create({ ...base, id: "v", title: "T", body: "one" });
    // Two updates that don't bump the version would both snapshot version 1: the second fails rather than
    // overwriting the first one's history.
    expect(await s.update({ ...base, id: "v", title: "T", body: "two" }, 1)).toBe(true);
    await expect(s.update({ ...base, id: "v", title: "T", body: "three" }, 1)).rejects.toThrow();
    expect((await s.versions("v")).map((n) => n.body)).toEqual(["one"]);
    expect((await s.get("v"))?.body).toBe("two");
  });
});
