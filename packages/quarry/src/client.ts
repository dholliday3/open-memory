/**
 * A thin client for the Quarry HTTP API (docs/quarry.md lists the routes it uses). Every call has a timeout
 * and throws `QuarryError` on anything but a well-formed answer, so the plug-ins can fail closed.
 */

export interface QuarryClientOptions {
  /** Quarry's base URL, for example `https://quarry.internal`. */
  url: string;
  /**
   * A `service` token: searches and looks documents up as the person named in `X-Quarry-Principal`.
   * Limit it to the sources notes cite and the `memory` push source if you want.
   */
  token: string;
  /** A `connector` token for the `memory` push source, for `pushNotes`. */
  connectorToken?: string;
  /** Per request. Default 5 seconds. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class QuarryError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "QuarryError";
  }
}

/** A document as one person sees it, or `found: false` when it isn't indexed or they may not read it. */
export type QuarryLookup =
  | { uri: string; found: true; acl: string[]; version?: string; updatedAt?: string }
  | { uri: string; found: false };

export interface QuarryChange {
  uri: string;
  version?: string;
  /** ISO time. */
  at?: string;
  removed?: boolean;
}

export interface QuarrySearchResult {
  id: string;
  title: string;
  url?: string;
  sourceId: string;
  score: number;
}

export interface QuarryClient {
  /** ACL and version of each URI, as `email` sees them. Batched by 100. */
  lookup(uris: string[], email: string): Promise<QuarryLookup[]>;
  /** Document changes since a cursor, oldest first. */
  changes(
    cursor: string | undefined,
    limit?: number,
  ): Promise<{ changes: QuarryChange[]; cursor: string; more: boolean }>;
  /** The ACL tokens a person holds in Quarry. */
  tokens(email: string): Promise<string[]>;
  /**
   * Hybrid search as `email`, limited to some sources. A named source the person can read nothing in gives
   * no results (Quarry answers it like an unknown source, so a misspelt name also gives none).
   */
  search(
    input: { query: string; limit: number; sources?: string[] },
    email: string,
  ): Promise<QuarrySearchResult[]>;
  /** Push events to a push source with the connector token. */
  push(sourceId: string, events: unknown[]): Promise<void>;
}

const LOOKUP_BATCH = 100;
const PRINCIPAL = "X-Quarry-Principal";

export function quarryClient(options: QuarryClientOptions): QuarryClient {
  if (typeof options?.url !== "string" || !/^https?:\/\//.test(options.url))
    throw new QuarryError("quarryClient needs url, an http(s) URL");
  if (typeof options.token !== "string" || options.token.length === 0)
    throw new QuarryError("quarryClient needs a service token");
  const base = options.url.replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5000;

  async function call(
    method: string,
    path: string,
    { body, email, token }: { body?: unknown; email?: string; token?: string } = {},
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { authorization: `Bearer ${token ?? options.token}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (email !== undefined) headers[PRINCIPAL] = email;
    let response: Response;
    try {
      response = await doFetch(`${base}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new QuarryError(`Quarry ${method} ${path} failed: ${String(error)}`);
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw new QuarryError(
        `Quarry ${method} ${path} answered ${response.status} without JSON`,
        response.status,
      );
    }
    if (!response.ok) {
      const err = isObj(json) && isObj(json.error) ? json.error : {};
      throw new QuarryError(
        `Quarry ${method} ${path} answered ${response.status}: ${String(err.message ?? "")}`,
        response.status,
        typeof err.code === "string" ? err.code : undefined,
      );
    }
    if (!isObj(json))
      throw new QuarryError(`Quarry ${method} ${path} answered something other than an object`);
    return json;
  }

  return {
    async lookup(uris, email) {
      const out: QuarryLookup[] = [];
      for (let i = 0; i < uris.length; i += LOOKUP_BATCH) {
        const batch = uris.slice(i, i + LOOKUP_BATCH);
        const json = await call("POST", "/v1/lookup", { body: { uris: batch }, email });
        const docs = json.documents;
        if (!Array.isArray(docs) || docs.length !== batch.length)
          throw new QuarryError(
            "Quarry lookup answered a different number of documents than it was asked for",
          );
        docs.forEach((d, j) => {
          const uri = batch[j] as string;
          if (!isObj(d) || d.uri !== uri) throw new QuarryError("Quarry lookup answered out of order");
          if (d.found !== true) {
            out.push({ uri, found: false });
            return;
          }
          if (!Array.isArray(d.acl) || d.acl.some((t) => typeof t !== "string"))
            throw new QuarryError(`Quarry lookup gave no ACL for ${uri}`);
          out.push({
            uri,
            found: true,
            acl: d.acl as string[],
            ...(typeof d.version === "string" ? { version: d.version } : {}),
            ...(isTime(d.updated_at) ? { updatedAt: unixToIso(d.updated_at) } : {}),
          });
        });
      }
      return out;
    },

    async changes(cursor, limit = 500) {
      const q = new URLSearchParams({ limit: String(limit) });
      if (cursor !== undefined) q.set("cursor", cursor);
      const json = await call("GET", `/v1/changes?${q}`);
      if (!Array.isArray(json.changes) || typeof json.cursor !== "string" || json.cursor.length === 0)
        throw new QuarryError("Quarry changes answered without changes and a cursor");
      const changes: QuarryChange[] = [];
      for (const c of json.changes) {
        // One bad entry fails the page: skipping it would move the cursor past a change for good.
        if (!isObj(c) || typeof c.uri !== "string" || c.uri.length === 0)
          throw new QuarryError("Quarry changes answered a change without a uri");
        if (c.updated_at !== undefined && !isTime(c.updated_at))
          throw new QuarryError(`Quarry changes answered a bad updated_at for ${c.uri}`);
        if (c.version !== undefined && typeof c.version !== "string")
          throw new QuarryError(`Quarry changes answered a version that isn't a string for ${c.uri}`);
        changes.push({
          uri: c.uri,
          ...(typeof c.version === "string" ? { version: c.version } : {}),
          ...(isTime(c.updated_at) ? { at: unixToIso(c.updated_at) } : {}),
          ...(c.removed === true ? { removed: true } : {}),
        });
      }
      return { changes, cursor: json.cursor, more: json.more === true };
    },

    async tokens(email) {
      const json = await call("GET", "/v1/me/acl", { email });
      if (!Array.isArray(json.tokens) || json.tokens.some((t) => typeof t !== "string"))
        throw new QuarryError("Quarry answered tokens that aren't a list of strings");
      return json.tokens as string[];
    },

    async search(input, email) {
      let json: Record<string, unknown>;
      try {
        json = await call("POST", "/v1/search", {
          body: {
            query: input.query,
            limit: input.limit,
            mode: "hybrid",
            ...(input.sources ? { sources: input.sources } : {}),
          },
          email,
        });
      } catch (error) {
        // Quarry answers a named source the person can read nothing in as if it didn't exist (so as not to
        // reveal it). For a search, that is no results.
        if (
          error instanceof QuarryError &&
          error.status === 400 &&
          /^Quarry .*no source with the id, name or kind/.test(error.message)
        )
          return [];
        throw error;
      }
      if (!Array.isArray(json.results)) throw new QuarryError("Quarry search answered without results");
      const out: QuarrySearchResult[] = [];
      for (const r of json.results)
        if (isObj(r) && typeof r.id === "string")
          out.push({
            id: r.id,
            title: typeof r.title === "string" ? r.title : "",
            ...(typeof r.url === "string" ? { url: r.url } : {}),
            sourceId: typeof r.source_id === "string" ? r.source_id : "",
            score: typeof r.score === "number" ? r.score : 0,
          });
      return out;
    },

    async push(sourceId, events) {
      if (!options.connectorToken)
        throw new QuarryError("pushing needs connectorToken, a connector token for the push source");
      await call("POST", `/v1/sources/${encodeURIComponent(sourceId)}/documents`, {
        body: { events },
        token: options.connectorToken,
      });
    },
  };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Unix seconds between 1970 and 9999. */
function isTime(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 253402300800;
}

function unixToIso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}
