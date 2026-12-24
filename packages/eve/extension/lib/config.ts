import type { OpenMemory, OpenMemoryOptions, Storage } from "@dholliday3/open-memory";
import type { NotePusher } from "@dholliday3/open-memory/quarry";
import type { Pool } from "pg";
import type { SlackProposals } from "./proposals.js";
import type { OpenMemoryProviderOptions } from "./provider.js";
import type { SlackOptions } from "./slack.js";

export interface MemoryExtensionConfig extends Omit<OpenMemoryOptions, "storage"> {
  /** The agent's Postgres. Unset at build time is fine; it's read on first use. A transaction-mode pooler URL works. */
  databaseUrl?: string | undefined;
  /** A pool you already have, instead of `databaseUrl`. */
  pool?: Pool | undefined;
  /** Connections in the pool open-memory makes from `databaseUrl`. Default 3. */
  poolMax?: number | undefined;
  /** The Postgres schema. Default `open_memory`. */
  schema?: string | undefined;
  /** Create or upgrade the tables on first use. Default true. Turn off if a deploy step runs `npx @dholliday3/open-memory migrate`. */
  migrate?: boolean | undefined;
  /** The small tier's folder of Markdown notes, instead of Postgres. Self-hosted only, on a persistent volume. */
  dir?: string | undefined;
  /** Any other storage, for tests. */
  storage?: Storage | undefined;
  /** Slack: who is in a channel, cards for proposals, lint findings as DMs. Left out while the token is unset. */
  slack?:
    | {
        /** The bot token (`xoxb-…`). */
        token?: string | undefined;
        /** The workspace id (`T…`). Required while cards are on: a card pressed from another workspace is refused. */
        teamId?: string | undefined;
        /** The agent's own Slack user id; looked up with `auth.test` when unset. */
        botUserId?: string | undefined;
        /** Who your Slack users are, from a directory you already keep, so Slack isn't asked about each one. */
        directory?: SlackOptions["directory"] | undefined;
        /** Send proposals to deciders as Slack cards. Default true on the team tier. */
        cards?: boolean | undefined;
        /** For tests: Slack's API root and a fetch. */
        apiUrl?: string | undefined;
        fetch?: typeof fetch | undefined;
      }
    | undefined;
  /** Quarry: audiences from document ACLs, search, the change feed, and notes pushed back. Left out while url and token are unset. */
  quarry?:
    | {
        url?: string | undefined;
        /** A service token, for search and access checks. */
        token?: string | undefined;
        /** The `memory` push source's connector token. With `memorySourceId`, notes are pushed into Quarry. */
        memoryToken?: string | undefined;
        memorySourceId?: string | undefined;
        /** Email domains of the company, for Quarry's `domain:` grants. */
        companyDomains?: string[] | undefined;
        timeoutMs?: number | undefined;
        fetch?: typeof fetch | undefined;
      }
    | undefined;
  /** How the memory slot behaves in eve: recall size, approval prompts, which sources are untrusted. */
  provider?: Omit<OpenMemoryProviderOptions, "memory" | "people"> | undefined;
  /** Called once open-memory is built, for example to keep a handle for an admin route. */
  onReady?: ((built: Built) => void) | undefined;
}

/** What the extension builds on first use. */
export interface Built {
  memory: OpenMemory;
  /** Slack cards for proposals, when Slack is set up on the team tier. */
  cards: SlackProposals | undefined;
  /** Notes pushed into Quarry, when its memory source is set up. */
  pusher: NotePusher | undefined;
  /** Waits for the Slack cards and Quarry pushes queued so far, for at most `FLUSH_MS`; the rest still runs. */
  flush(): Promise<void>;
}

/** The Standard Schema shape eve's `defineExtension` takes. */
export interface Schema<T> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) => { readonly value: T; readonly issues?: undefined } | { readonly issues: ReadonlyArray<Issue> };
    readonly types?: { readonly input: T; readonly output: T } | undefined;
  };
}
export interface Issue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey>;
}

const STRINGS = ["databaseUrl", "schema", "dir"] as const;
const BOOLEANS = ["migrate"] as const;
const OBJECTS = ["slack", "quarry", "provider", "pool", "storage"] as const;

/**
 * Checks the mount's shape only. Secrets and URLs may be unset at build time, so `openMemory()` checks the rest
 * on first use, with its full messages.
 */
const MOUNTED = Symbol.for("@dholliday3/open-memory-eve.config");

/**
 * The config eve last mounted, in any copy of this module. A bundle built from the installed package can load
 * the agent's own files (the memory file, a Slack channel) with a second copy of the extension, whose handle eve
 * never mounted; eve validates the config once, at mount, so it's kept here for them.
 */
export function mountedConfig(): MemoryExtensionConfig | undefined {
  return (globalThis as Record<symbol, MemoryExtensionConfig | undefined>)[MOUNTED];
}

export const configSchema: Schema<MemoryExtensionConfig> = {
  "~standard": {
    version: 1,
    vendor: "open-memory",
    validate(value) {
      const issues: Issue[] = [];
      const fail = (path: string, message: string) => issues.push({ message, path: [path] });
      if (typeof value !== "object" || value === null)
        return { issues: [{ message: "Pass memory({ people, databaseUrl, ... })." }] };
      const v = value as Record<string, unknown>;
      if (typeof v.people !== "object" && typeof v.groups !== "function")
        fail("people", "people is required: the access config, keyed by Slack user id.");
      for (const key of STRINGS)
        if (v[key] !== undefined && typeof v[key] !== "string") fail(key, `${key} must be a string.`);
      for (const key of BOOLEANS)
        if (v[key] !== undefined && typeof v[key] !== "boolean") fail(key, `${key} must be true or false.`);
      for (const key of OBJECTS)
        if (v[key] !== undefined && (typeof v[key] !== "object" || v[key] === null))
          fail(key, `${key} must be an object.`);
      if (v.poolMax !== undefined && (!Number.isInteger(v.poolMax) || (v.poolMax as number) < 1))
        fail("poolMax", "poolMax must be a whole number of 1 or more.");
      if (v.onReady !== undefined && typeof v.onReady !== "function")
        fail("onReady", "onReady must be a function.");
      if (issues.length > 0) return { issues };
      (globalThis as Record<symbol, unknown>)[MOUNTED] = value;
      return { value: value as MemoryExtensionConfig };
    },
  },
};
