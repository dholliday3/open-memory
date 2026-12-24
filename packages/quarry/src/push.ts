import { live, type Note, type OpenMemory, type Person } from "@dholliday3/open-memory-core";
import type { QuarryClient } from "./client.js";
import { NOTE_URL_PREFIX } from "./plugins.js";

/** Where `sync()` remembers which `group:memory:` groups it has pushed. */
const GROUPS_KEY = "open-memory:quarry-groups";

export interface PushNotesOptions {
  /** The push source's id in Quarry. Its name must be `memory`, so its connector token may report `group:memory:…` members. */
  sourceId: string;
  /**
   * Who is in each access-config group: the access config's `people`, the same map given to `openMemory()`.
   * Every person is in `everyone`. Without it, Quarry can't tell who holds a `group:memory:` token, and
   * department and company notes are found by nobody there.
   */
  people?: Record<string, Person>;
  /** Most documents per push. Default 100. */
  batch?: number;
}

export interface NotePusher {
  /**
   * Sends the full state: every group's members, every note recall could show, then `retain`, which
   * removes from Quarry whatever is no longer a note. Run it on start and on a schedule.
   */
  sync(): Promise<{ upserted: number; groups: number }>;
  /** Pushes these notes now (or deletes them from Quarry if they're gone). `pushNotes` calls it on every change. */
  push(noteIds: string[]): Promise<void>;
  /** Waits for changes already queued to reach Quarry; never for a sync. */
  flush(): Promise<void>;
  /** Stops listening for changes. */
  stop(): void;
}

/**
 * Indexes notes in Quarry as documents of a push source, with each note's audience as its ACL, so a Quarry
 * search finds notes next to documents and filters them by the same rule. `public` goes to Quarry as
 * `group:memory:everyone`, so only people in the access config find company notes there, never a token
 * with no person behind it.
 */
export function pushNotes(memory: OpenMemory, client: QuarryClient, options: PushNotesOptions): NotePusher {
  const config = memory.config;
  const size = options.batch ?? 100;
  /** Pushes for changes, in order. `flush()` waits for this chain only, never for a sync. */
  let queue: Promise<void> = Promise.resolve();
  /** Syncs, one at a time. */
  let syncing: Promise<unknown> = Promise.resolve();
  const pending = new Set<string>();

  const shown = (n: Note) =>
    live(n, config.clock()) && (n.status === "approved" || n.status === "proposed" || n.status === "stale");

  const doc = (n: Note) => ({
    external_id: n.id,
    title: n.title,
    text: n.body,
    url: `${NOTE_URL_PREFIX}${encodeURIComponent(n.id)}`,
    updated_at: Math.floor(Date.parse(n.validFrom) / 1000),
    // Quarry's ACL is any-of, so an all-of token can't be sent, and it doesn't know who is in a channel now.
    // Dropping them only narrows who finds the note there; the storage's own search still finds it.
    acl: [
      ...new Set(
        n.audience
          .filter((t) => !t.startsWith("all:") && !t.startsWith("channel:"))
          .map((t) => (t === "public" ? "group:memory:everyone" : t)),
      ),
    ],
  });

  async function push(noteIds: string[]): Promise<void> {
    const events: unknown[] = [];
    for (const id of new Set(noteIds)) {
      const n = await config.storage.get(id);
      const d = n && shown(n) ? doc(n) : undefined;
      // A note nobody could find in Quarry (its ACL would be empty) is removed rather than sent.
      events.push(
        d && d.acl.length > 0 ? { type: "upsert", document: d } : { type: "delete", external_id: id },
      );
    }
    for (let i = 0; i < events.length; i += size)
      await client.push(options.sourceId, events.slice(i, i + size));
  }

  function enqueue(id: unknown) {
    if (typeof id !== "string") return;
    pending.add(id);
    queue = queue.then(async () => {
      if (pending.size === 0) return;
      const ids = [...pending];
      pending.clear();
      try {
        await push(ids);
      } catch (error) {
        // Tried again with the next change, and sync() sends the full state anyway.
        for (const i of ids) pending.add(i);
        config.logger.warn?.("pushing notes to Quarry failed", { notes: ids.length, error: String(error) });
      }
    });
  }

  const offWrite = memory.on("write", (p) => {
    enqueue(p.noteId);
    enqueue(p.supersedes);
  });
  const offChange = memory.on("change", (p) => enqueue(p.noteId));

  return {
    sync() {
      const run = syncing.then(sync);
      syncing = run.catch(() => undefined);
      return run;
    },
    push,
    flush: () => queue,
    stop() {
      offWrite();
      offChange();
    },
  };

  async function sync() {
    const groups = new Map<string, Set<string>>();
    for (const p of Object.values(options.people ?? {}))
      for (const g of new Set(["everyone", ...p.groups])) {
        const members = groups.get(`group:memory:${g}`) ?? new Set();
        members.add(p.email.toLowerCase());
        groups.set(`group:memory:${g}`, members);
      }
    const findable = (n: Note) => shown(n) && doc(n).acl.length > 0;
    const notes = (await config.storage.list()).filter(findable);
    // A group that lost its last member is sent empty, or Quarry keeps its old members: every group pushed
    // before, and every group a note is shared with.
    const known = new Set<string>(JSON.parse((await config.storage.getOperation(GROUPS_KEY)) ?? "[]"));
    for (const n of notes) for (const t of doc(n).acl) if (t.startsWith("group:memory:")) known.add(t);
    for (const g of known) if (!groups.has(g)) groups.set(g, new Set());
    const groupEvents = [...groups].map(([group, members]) => ({
      type: "group",
      group,
      members: [...members].sort(),
    }));
    for (let i = 0; i < groupEvents.length; i += size)
      await client.push(options.sourceId, groupEvents.slice(i, i + size));
    await config.storage.putOperation(GROUPS_KEY, JSON.stringify([...groups.keys()].sort()));

    // Each batch on its own, and retain whatever happens, so one rejected batch never keeps a forgotten note.
    const errors: unknown[] = [];
    const upserts = notes.map((n) => ({ type: "upsert", document: doc(n) }));
    for (let i = 0; i < upserts.length; i += size)
      try {
        await client.push(options.sourceId, upserts.slice(i, i + size));
      } catch (error) {
        errors.push(error);
      }
    // A note changed while this ran went out as it was; resend it as it is now, so a sync never widens or restores one.
    const now = new Map((await config.storage.list()).filter(findable).map((n) => [n.id, n]));
    const changed = notes.filter((n) => {
      const current = now.get(n.id);
      return !current || JSON.stringify(doc(current)) !== JSON.stringify(doc(n));
    });
    if (changed.length > 0)
      try {
        await push(changed.map((n) => n.id));
      } catch (error) {
        errors.push(error);
      }
    await client.push(options.sourceId, [{ type: "retain", keep: [...now.keys()] }]);
    if (errors.length > 0)
      throw new Error(`${errors.length} pushes of notes failed while syncing: ${String(errors[0])}`);
    return { upserted: notes.length, groups: groupEvents.length };
  }
}
