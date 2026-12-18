/**
 * An in-memory Quarry behind a `fetch`, with the routes `quarryClient` uses: the real `/v1/search` and push
 * routes, and the proposed `/v1/lookup`, `/v1/changes` and `/v1/me/acl` (docs/quarry.md). ACLs work as in
 * Quarry: a person holds `user:<email>`, `domain:<their domain>`, `public` and every group they're in.
 */

interface Doc {
  uri: string;
  source: string;
  externalId: string;
  title: string;
  text: string;
  acl: string[];
  version: string;
  updatedAt: number;
}

export interface FakeQuarryOptions {
  serviceToken?: string;
  connectorToken?: string;
  /** The push source's id, named `memory`. */
  memorySourceId?: string;
  /** Unix seconds for `updated_at`. Default a counter that starts in 2027. */
  now?: () => number;
}

export function fakeQuarry(options: FakeQuarryOptions = {}) {
  const service = options.serviceToken ?? "svc-token";
  const connector = options.connectorToken ?? "conn-token";
  const memorySourceId = options.memorySourceId ?? "src-memory";
  const docs = new Map<string, Doc>();
  const groups = new Map<string, Set<string>>();
  const log: Array<{ seq: number; uri: string; version: string; updated_at: number; removed?: boolean }> = [];
  const requests: Array<{ method: string; path: string; principal?: string; body?: unknown }> = [];
  let seq = 0;
  let clock = 1_800_000_000;
  const now = options.now ?? (() => ++clock);
  /** `expiredBefore`: cursors below it answer 410 cursor_expired, as Quarry does once its log is trimmed. */
  const state = { down: false, badLookup: false, aclDown: false, expiredBefore: 0 };

  const tokensOf = (email: string) => {
    const e = email.toLowerCase();
    const out = new Set([`user:${e}`, `domain:${e.split("@")[1]}`, "public"]);
    for (const [g, members] of groups) if (members.has(e)) out.add(g);
    return out;
  };
  const canRead = (d: Doc, email: string | undefined) => {
    if (email === undefined) return d.acl.includes("public");
    const held = tokensOf(email);
    return d.acl.some((t) => held.has(t));
  };
  const record = (d: Doc, removed = false) => {
    log.push({
      seq: ++seq,
      uri: d.uri,
      version: d.version,
      updated_at: d.updatedAt,
      ...(removed ? { removed } : {}),
    });
  };

  /** Adds or changes a document from another source, as a connector would. */
  function put(uri: string, acl: string[], over: Partial<Omit<Doc, "uri" | "acl">> = {}) {
    const prev = docs.get(uri);
    const n = prev ? Number(prev.version.slice(1)) + 1 : 1;
    const d: Doc = {
      uri,
      source: over.source ?? "drive",
      externalId: over.externalId ?? uri,
      title: over.title ?? uri,
      text: over.text ?? "",
      acl: acl.map((t) => (t.startsWith("user:") ? t.toLowerCase() : t)),
      version: over.version ?? `v${n}`,
      updatedAt: over.updatedAt ?? now(),
    };
    docs.set(uri, d);
    record(d);
    return d;
  }
  function remove(uri: string) {
    const d = docs.get(uri);
    if (!d) return;
    docs.delete(uri);
    record({ ...d, updatedAt: now() }, true);
  }

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fail = (status: number, code: string, message: string) => json(status, { error: { code, message } });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const principal = headers.get("x-quarry-principal") ?? undefined;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ method, path: url.pathname + url.search, ...(principal ? { principal } : {}), body });
    if (state.down) throw new TypeError("fetch failed: connect ECONNREFUSED");
    const auth = headers.get("authorization");
    const path = url.pathname;

    const pushMatch = path.match(/^\/v1\/sources\/([^/]+)\/documents$/);
    if (pushMatch && method === "POST") {
      if (auth !== `Bearer ${connector}`) return fail(401, "unauthorized", "connector token needed");
      if (decodeURIComponent(pushMatch[1] as string) !== memorySourceId)
        return fail(403, "forbidden", "token is for another source");
      for (const ev of body.events as Array<Record<string, unknown>>) {
        if (ev.type === "group") {
          const g = String(ev.group);
          if (!g.startsWith("group:memory:")) return fail(400, "bad_request", "group outside this source");
          groups.set(g, new Set((ev.members as string[]).map((m) => m.toLowerCase())));
        } else if (ev.type === "upsert") {
          const d = ev.document as Record<string, unknown>;
          const acl = d.acl as string[];
          if (acl.some((t) => t.startsWith("group:") && !t.startsWith("group:memory:")))
            return fail(400, "bad_request", "group outside this source");
          const uri = String(d.url);
          const prev = docs.get(uri);
          put(uri, acl, {
            source: "memory",
            externalId: String(d.external_id),
            title: String(d.title),
            text: String(d.text),
            updatedAt: Number(d.updated_at),
            version: prev ? `v${Number(prev.version.slice(1)) + 1}` : "v1",
          });
        } else if (ev.type === "delete") {
          for (const d of docs.values())
            if (d.source === "memory" && d.externalId === ev.external_id) remove(d.uri);
        } else if (ev.type === "retain") {
          const keep = new Set(ev.keep as string[]);
          for (const d of [...docs.values()])
            if (d.source === "memory" && !keep.has(d.externalId)) remove(d.uri);
        } else return fail(400, "bad_request", `unknown event ${String(ev.type)}`);
      }
      return json(200, { applied: (body.events as unknown[]).length });
    }

    if (auth !== `Bearer ${service}`) return fail(401, "unauthorized", "bad token");

    if (path === "/v1/lookup" && method === "POST") {
      const uris = body.uris as string[];
      if (state.badLookup) return json(200, { documents: [] });
      return json(200, {
        documents: uris.map((uri) => {
          const d = docs.get(uri);
          if (!d || !principal || !canRead(d, principal)) return { uri, found: false };
          return { uri, found: true, acl: d.acl, version: d.version, updated_at: d.updatedAt };
        }),
      });
    }
    if (path === "/v1/changes" && method === "GET") {
      const given = url.searchParams.get("cursor");
      if (given !== null && Number(given) < state.expiredBefore)
        return fail(
          410,
          "cursor_expired",
          "the change log no longer holds everything after this cursor; start again without a cursor, and check what you hold against POST /v1/lookup",
        );
      const after = Number(given ?? Math.max(0, state.expiredBefore - 1));
      const limit = Number(url.searchParams.get("limit") ?? "500");
      const page = log.filter((c) => c.seq > after).slice(0, limit);
      const last = page.at(-1)?.seq ?? after;
      // Like Quarry, each entry tells the uri's state now: its current version, or removed.
      return json(200, {
        changes: page.map(({ seq: _s, ...c }) => {
          const d = docs.get(c.uri);
          return d
            ? { uri: c.uri, version: d.version, updated_at: c.updated_at }
            : { uri: c.uri, removed: true, updated_at: c.updated_at };
        }),
        cursor: String(last),
        more: log.some((c) => c.seq > last),
      });
    }
    if (path === "/v1/me/acl" && method === "GET") {
      if (state.aclDown) return fail(503, "unavailable", "acl lookups are down");
      if (!principal) return fail(400, "bad_request", "needs a principal");
      return json(200, { tokens: [...tokensOf(principal)] });
    }
    if (path === "/v1/search" && method === "POST") {
      const words = String(body.query)
        .toLowerCase()
        .split(/\W+/)
        .filter((w) => w.length > 2);
      const sources = body.sources as string[] | undefined;
      // As Quarry: a named source the person can read nothing in is answered like one that doesn't exist.
      for (const name of sources ?? [])
        if (![...docs.values()].some((d) => d.source === name && canRead(d, principal)))
          return fail(400, "bad_request", `no source with the id, name or kind "${name}"`);
      const results = [...docs.values()]
        .filter((d) => !sources || sources.includes(d.source))
        .filter((d) => canRead(d, principal))
        .map((d) => {
          const hay = `${d.title} ${d.text}`.toLowerCase();
          return { d, score: words.filter((w) => hay.includes(w)).length };
        })
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.min(Number(body.limit), 50))
        .map(({ d, score }) => ({
          id: `${d.source}:${d.externalId}`,
          title: d.title,
          url: d.uri,
          source_id: d.source,
          score,
        }));
      return json(200, { results });
    }
    return fail(404, "not_found", `no route ${method} ${path}`);
  };

  return {
    fetch: fetchImpl,
    docs,
    groups,
    requests,
    state,
    put,
    remove,
    serviceToken: service,
    connectorToken: connector,
    memorySourceId,
  };
}
