import { unwatchFile, watchFile, type Stats } from "node:fs";
import { join } from "node:path";

import { BUZZ_SUBSCRIBER_CONFIG_FILENAME } from "./buzz-mention-subscriber.ts";

/** How often the file is looked at: a CTO made by `agentctl cto create` is heard within this. */
const POLL_MS = 2_000;

/**
 * Calls `changed` whenever `buzz-nostr-subscriber.json` beside the daemon's state is written, replaced by a rename,
 * made or removed, so the subscriber listens as an identity added while the daemon runs (`agentctl cto create`) with no
 * restart. A change that cannot be applied is reported once per change; the identities heard before stay. Returns the
 * stop.
 */
export const watchSubscriberConfig = (stateDir: string, changed: () => void): (() => void) => {
  const path = join(stateDir, BUZZ_SUBSCRIBER_CONFIG_FILENAME);
  const listener = (now: Stats, before: Stats): void => {
    if (now.mtimeMs === before.mtimeMs && now.size === before.size && now.ino === before.ino) return;
    try {
      changed();
    } catch (error) {
      process.stderr.write(`${BUZZ_SUBSCRIBER_CONFIG_FILENAME} changed and could not be applied; the identities heard before stay: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  };
  watchFile(path, { interval: POLL_MS, persistent: false }, listener);
  return () => unwatchFile(path, listener);
};
