import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll } from "vitest";
import { migrate } from "../src/index.js";

/** Set by CI; locally, point it at a throwaway database. The Postgres tests skip without it. */
export const databaseUrl = process.env.OPEN_MEMORY_TEST_DATABASE_URL;

/**
 * False when the tests run through a pooler (CI does both), for the few that need Postgres itself: a pooler
 * knows only the roles in its own list, and its connections aren't the ones Postgres ends.
 */
export const direct = databaseUrl !== undefined && databaseUrl !== process.env.OPEN_MEMORY_TEST_POOLER_URL;

const pools: pg.Pool[] = [];
const schemas: string[] = [];

export function pool(url = databaseUrl as string): pg.Pool {
  const p = new pg.Pool({ connectionString: url, max: 4 });
  pools.push(p);
  return p;
}

/** A fresh, migrated schema with a random name; dropped when the file's tests finish. */
export async function freshSchema(db: pg.Pool): Promise<string> {
  const schema = `om_test_${randomBytes(5).toString("hex")}`;
  schemas.push(schema);
  await migrate(db, { schema });
  return schema;
}

afterAll(async () => {
  if (databaseUrl && schemas.length > 0) {
    const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    for (const s of schemas) await admin.query(`drop schema if exists "${s}" cascade`);
    await admin.end();
  }
  await Promise.all(pools.map((p) => p.end()));
});
