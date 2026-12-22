import { type Logger, OpenMemoryError } from "@dholliday3/open-memory";
import extension from "../extension.js";
import { buildMemory, poolKeeper } from "./build.js";
import { type Built, type MemoryExtensionConfig, mountedConfig } from "./config.js";

let building: Promise<Built> | undefined;
let refused: OpenMemoryError | undefined;
const pools = poolKeeper();

/** Where warnings go when the mount sets no `logger`: eve's own logs, so a wrong token or scope can be seen. */
const CONSOLE: Logger = {
  warn: (message, fields) => console.warn(`[open-memory] ${message}`, fields ?? ""),
  error: (message, fields) => console.error(`[open-memory] ${message}`, fields ?? ""),
};

/**
 * The mount's config, as eve bound it, with a logger. A second copy of this module, which eve never mounted, throws here; it
 * falls back to the config eve last validated at mount.
 */
export function config(): MemoryExtensionConfig {
  const bound = boundConfig();
  return { ...bound, logger: bound.logger ?? CONSOLE };
}

function boundConfig(): MemoryExtensionConfig {
  try {
    return extension.config as MemoryExtensionConfig;
  } catch (error) {
    const mounted = mountedConfig();
    if (mounted) return mounted;
    throw error;
  }
}

/**
 * Builds open-memory on first use, from the mount's config: never at load, so `eve build` needs no secrets. A
 * mistake in the config is kept and answered at once from then on; anything else (the database being down) is
 * tried again on the next call, on the same pool.
 */
export function ready(): Promise<Built> {
  if (refused) return Promise.reject(refused);
  building ??= buildMemory(config(), pools)
    .then((built) => {
      config().onReady?.(built);
      return built;
    })
    .catch((error: unknown) => {
      building = undefined;
      if (error instanceof OpenMemoryError && error.code === "config_error") refused = error;
      throw error;
    });
  return building;
}
