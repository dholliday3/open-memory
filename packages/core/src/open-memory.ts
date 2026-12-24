import type { LogEntry, Proposal } from "./interfaces.js";
import type { LintInput, LintResult } from "./lint.js";
import {
  type DecideInput,
  type DecideResult,
  type EditInput,
  type EditResult,
  type IndexResult,
  Operations,
  type PendingProposal,
  type ProposeInput,
  type RecallInput,
  type RecallResult,
  type SearchInput,
  type WriteInput,
  type WriteResult,
} from "./operations.js";
import { type OpenMemoryOptions, type ResolvedOptions, resolveOptions } from "./options.js";
import type { Note, Principal, Room } from "./types.js";

/**
 * `write`: a note was written or edited. `change`: a note was proposed, decided, archived, forgotten or marked
 * stale, with `{ noteId, action }`. Plug-ins that mirror notes elsewhere (Quarry) listen to both.
 */
export type MemoryEvent = "write" | "change" | "recall" | "refusal" | "lint";

export interface OpenMemory {
  /** The options after validation and the tier preset. Frozen; the objects you passed in are not. */
  readonly config: Readonly<ResolvedOptions>;
  /** Writes a note. The audience is worked out from the sources and the room, never taken as input. */
  write(input: WriteInput): Promise<WriteResult>;
  /** Corrects a note (`change: "fix"`) or records that its fact changed (`change: "fact"`). */
  edit(input: EditInput): Promise<EditResult>;
  /** Asks for a note to be read in a department or the whole company. A grant holder decides. */
  propose(input: ProposeInput): Promise<Proposal>;
  /** Approves or rejects a proposal. Approval can't widen a note past what its sources allow. */
  decide(input: DecideInput): Promise<DecideResult>;
  /** Proposals the principal may decide, and their own pending ones. */
  proposals(input: {
    principal: Principal;
  }): Promise<{ toDecide: PendingProposal[]; mine: PendingProposal[] }>;
  /** Who in `people` may decide a pending proposal (the proposer left out), for a notifier. App only. */
  deciders(input: {
    principal: Principal;
    proposalId: string;
  }): Promise<(PendingProposal & { deciders: Principal[] }) | undefined>;
  /** Stops recalling a note; it stays in history. */
  archive(input: { principal: Principal; room: Room; noteId: string }): Promise<Note>;
  /** Deletes a note and its history. */
  forget(input: { principal: Principal; noteId: string; room?: Room }): Promise<void>;
  /** The notes this room may read, ranked and within the budget, plus the always-loaded index. */
  recall(input: RecallInput): Promise<RecallResult>;
  /** Notes this room may read that match a query, most relevant first. */
  search(input: SearchInput): Promise<Array<{ note: Note; score: number }>>;
  /** Titles of the notes this room may read, by scope. */
  index(input: { principal: Principal; room: Room }): Promise<IndexResult>;
  /** The append-only log, oldest first. */
  log(): Promise<LogEntry[]>;
  /** Re-checks notes against their sources and each other; findings go to owners. Run it on a schedule. */
  lint(input: LintInput): Promise<LintResult>;
  /** Reads the `changes` feed since the last poll and marks notes stale; see the `changes` option. App only. */
  pollChanges(input: { principal: Principal }): Promise<LintResult>;
  /** Subscribes to telemetry events. Returns a function that unsubscribes. */
  on(event: MemoryEvent, handler: (payload: Record<string, unknown>) => void): () => void;
}

/** Builds one memory. Validates every option now; reads no environment and keeps no globals. */
export function openMemory(options: OpenMemoryOptions): OpenMemory {
  const config = resolveOptions(options);
  const handlers = new Map<MemoryEvent, Set<(payload: Record<string, unknown>) => void>>();
  const emit = (event: MemoryEvent, payload: Record<string, unknown>) => {
    for (const h of handlers.get(event) ?? []) {
      try {
        h(payload);
      } catch (error) {
        config.logger.warn?.("event handler threw", { event, error: String(error) });
      }
    }
  };
  const ops = new Operations(config, emit);
  return {
    config,
    write: (input) => ops.write(input),
    edit: (input) => ops.edit(input),
    propose: (input) => ops.propose(input),
    decide: (input) => ops.decide(input),
    proposals: (input) => ops.proposals(input),
    archive: (input) => ops.archive(input),
    forget: (input) => ops.forget(input),
    recall: (input) => ops.recall(input),
    search: (input) => ops.search(input),
    index: (input) => ops.index(input),
    log: () => ops.readLog(),
    lint: (input) => ops.lint(input),
    pollChanges: (input) => ops.pollChanges(input),
    deciders: (input) => ops.deciders(input),
    on(event, handler) {
      const set = handlers.get(event) ?? new Set();
      handlers.set(event, set);
      set.add(handler);
      return () => set.delete(handler);
    },
  };
}
