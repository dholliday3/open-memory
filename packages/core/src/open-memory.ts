import { type OpenMemoryOptions, type ResolvedOptions, resolveOptions } from "./options.js";

export type MemoryEvent = "write" | "recall" | "refusal" | "lint";

export interface OpenMemory {
  /** The options after validation and the tier preset. Frozen; the objects you passed in are not. */
  readonly config: Readonly<ResolvedOptions>;
  /** Subscribes to telemetry events. Returns a function that unsubscribes. */
  on(event: MemoryEvent, handler: (payload: Record<string, unknown>) => void): () => void;
}

/** Builds one memory. Validates every option now; reads no environment and keeps no globals. */
export function openMemory(options: OpenMemoryOptions): OpenMemory {
  const config = resolveOptions(options);
  const handlers = new Map<MemoryEvent, Set<(payload: Record<string, unknown>) => void>>();
  return {
    config,
    on(event, handler) {
      const set = handlers.get(event) ?? new Set();
      handlers.set(event, set);
      set.add(handler);
      return () => set.delete(handler);
    },
  };
}
