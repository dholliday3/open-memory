import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryStorage } from "@dholliday3/open-memory-core";
import { files } from "@dholliday3/open-memory-files";
import { migrate, postgres } from "@dholliday3/open-memory-pg";
import pg from "pg";
import type { StorageFactory } from "./run.js";

export const STORAGES = ["memory", "files", "postgres"] as const;
export type StorageName = (typeof STORAGES)[number];

export interface StorageConfig {
  name: StorageName;
  make: StorageFactory;
  /** Frees what the config holds (the Postgres pool). */
  end(): Promise<void>;
}

/**
 * Each call to `make` gives an empty storage: a new in-memory store, a new temp folder, or a new
 * migrated Postgres schema (`om_bench_<random>`), removed again on close.
 */
export function storageConfig(name: StorageName, options: { databaseUrl?: string } = {}): StorageConfig {
  switch (name) {
    case "memory":
      return { name, make: async () => ({ storage: memoryStorage() }), end: async () => {} };
    case "files":
      return {
        name,
        make: async () => {
          const dir = await mkdtemp(join(tmpdir(), "om-bench-"));
          return { storage: files({ dir }), close: () => rm(dir, { recursive: true, force: true }) };
        },
        end: async () => {},
      };
    case "postgres": {
      if (!options.databaseUrl) throw new Error("Postgres needs --database-url or DATABASE_URL.");
      const pool = new pg.Pool({ connectionString: options.databaseUrl, max: 4 });
      return {
        name,
        make: async () => {
          const schema = `om_bench_${randomBytes(5).toString("hex")}`;
          await migrate(pool, { schema });
          return {
            storage: postgres(pool, { schema }),
            close: async () => {
              await pool.query(`drop schema if exists "${schema}" cascade`);
            },
          };
        },
        end: () => pool.end(),
      };
    }
  }
}
