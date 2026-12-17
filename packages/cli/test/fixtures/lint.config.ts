import { memoryStorage, type OpenMemoryOptions } from "../../../core/src/index.js";

export let closed = false;

/** A memory with one note whose cited source has changed since it was read, and one with no sources. */
export default async function options(): Promise<OpenMemoryOptions> {
  const storage = memoryStorage();
  const base = {
    scope: "personal" as const,
    audience: ["user:ana@acme.test"],
    owner: "user:ana@acme.test",
    tags: [],
    validFrom: "2026-12-01T00:00:00.000Z",
    status: "approved" as const,
    pinned: false,
    createdBy: "user:ana@acme.test",
    version: 1,
  };
  await storage.create({
    ...base,
    id: "refunds",
    title: "Refund window",
    body: "30 days.",
    sources: [{ uri: "doc:refunds", citedAt: "2026-12-01T00:00:00.000Z", seen: "v1" }],
  });
  await storage.create({ ...base, id: "loose", title: "Loose note", body: "x", sources: [] });
  return {
    storage,
    people: { "U-ana": { email: "ana@acme.test", groups: [] } },
    sources: { read: async () => ({ version: "v2" }) },
  };
}

export function close() {
  closed = true;
}
