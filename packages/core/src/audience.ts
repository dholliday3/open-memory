import { roomKey } from "./access.js";
import type { AudienceResolver } from "./interfaces.js";
import type { AudienceToken } from "./types.js";

export interface FromRoomOptions {
  /**
   * Audiences for sources the app knows, such as a public handbook: `["public"]`. Return undefined for
   * a URI you don't know; it then counts as unknown, which makes the note personal.
   */
  known?: (uri: string) => AudienceToken[] | "unknown" | undefined;
}

/**
 * The default audience resolver for the small tier. A source said in the current room
 * (`conversation:<room>/...`) has that room's audience: a DM or web chat → that person, a private channel →
 * its members, a public channel → the company. Anything else is unknown unless `known` names it.
 */
export function fromRoom(options: FromRoomOptions = {}): AudienceResolver {
  return {
    async audienceOf(sources, context) {
      const here = `conversation:${roomKey(context.room)}`;
      return sources.map((s) => {
        if (s.uri === here || s.uri.startsWith(`${here}/`)) return context.roomAudience;
        const known = options.known?.(s.uri);
        return Array.isArray(known) && known.length > 0 ? [...known] : "unknown";
      });
    },
  };
}
