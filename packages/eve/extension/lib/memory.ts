import type { MemoryProvider } from "eve/memory";
import { defineMemory, defineMemoryProvider } from "eve/memory";
import { memorySchedules } from "./jobs.js";
import { APPROVE_ACTION, type EveSlackAction, REJECT_ACTION } from "./proposals.js";
import { openMemoryProvider, RECALL_ID } from "./provider.js";
import { config, ready } from "./ready.js";
import { slackCallerKind } from "./slack.js";

/**
 * The memory slot's provider, built from the mounted extension's config on the first turn, never at load, so
 * `eve build` needs no secrets. It shares one open-memory, one pool and the Slack cards with the extension's
 * schedules.
 */
export function notesProvider(): MemoryProvider {
  let inner: Promise<MemoryProvider> | undefined;
  const provider = () => {
    inner ??= ready().then(
      (built) => {
        const c = config();
        const slack = c.slack?.token ? { token: c.slack.token } : undefined;
        return openMemoryProvider({
          memory: built.memory,
          ...(c.people ? { people: c.people } : {}),
          ...(slack
            ? {
                callerKind: slackCallerKind({
                  ...slack,
                  ...(c.people ? { people: c.people } : {}),
                  store: built.memory.config.storage,
                  ...(c.slack?.directory ? { directory: c.slack.directory } : {}),
                  ...(c.logger ? { logger: c.logger } : {}),
                  ...(c.slack?.apiUrl ? { apiUrl: c.slack.apiUrl } : {}),
                  ...(c.slack?.fetch ? { fetch: c.slack.fetch } : {}),
                }),
              }
            : {}),
          flush: built.flush,
          ...c.provider,
        });
      },
      (error: unknown) => {
        inner = undefined;
        throw error;
      },
    );
    return inner;
  };
  // eve fails a turn whose recall throws. Memory that can't be built (a config mistake) or read (the database is
  // down) is off for the turn instead.
  const orOff = <T, U>(work: Promise<T>, off: U) =>
    work.catch((error: unknown) => {
      config().logger?.error?.("open-memory is unavailable; memory is off for this turn", {
        error: error instanceof Error ? error.message : String(error),
      });
      return off;
    });
  // Under recall's own id, so it replaces what an earlier turn recalled.
  const unavailable = { messages: [{ id: RECALL_ID, content: "Notes are unavailable right now." }] };
  return defineMemoryProvider({
    recall: {
      "turn.started": (ctx) =>
        orOff(
          provider().then((p) => p.recall["turn.started"](ctx)),
          unavailable,
        ),
    },
    tools: (ctx) =>
      orOff(
        provider().then(async (p) => (await p.tools?.(ctx)) ?? null),
        null,
      ),
  });
}

export interface NotesMemoryOptions {
  /** Who shares the notes: one company per slot. open-memory filters by audience inside it. Default `"company"`. */
  scope?: string;
  /** Tells the model what the slot holds. */
  description?: string;
}

/**
 * The whole memory slot. eve doesn't let an extension add one, so the agent keeps this file:
 *
 * ```ts
 * // agent/memory/notes.ts
 * import { notesMemory } from "@dholliday3/open-memory-eve/memory";
 * export default notesMemory();
 * ```
 */
export function notesMemory(options: NotesMemoryOptions = {}) {
  return defineMemory({
    description:
      options.description ??
      "Notes the team wrote on purpose, with sources: decisions, preferences, procedures.",
    scope: options.scope ?? "company",
    provider: notesProvider(),
  });
}

/**
 * Handles an Approve or Reject press on a proposal card, for the agent's own Slack channel, which checks Slack's
 * signature first. Returns false for any other button, so it sits beside your own:
 *
 * ```ts
 * slackChannel({ onInteraction: (action, ctx) => handleMemoryCard(action, ctx) });
 * ```
 */
export async function handleMemoryCard(
  action: EveSlackAction,
  ctx: { slack: { channelId: string; teamId: string | undefined } },
): Promise<boolean> {
  if (action.actionId !== APPROVE_ACTION && action.actionId !== REJECT_ACTION) return false;
  const built = await ready();
  if (!built.cards) return false;
  await built.cards.onInteraction(action, ctx);
  // The approved note's Quarry push, before the host freezes.
  await built.flush();
  return true;
}
export { memorySchedules };
