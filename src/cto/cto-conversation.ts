import { closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

/** A CTO's conversation can grow long. This module only measures that. */

/** Long at this many transcript bytes (20 MB) or this many compactions, inclusive. The environment may name others. */
export const CTO_CONVERSATION_MAX_BYTES = 20 * 1024 * 1024;
export const CTO_CONVERSATION_MAX_COMPACTIONS = 3;
const COMPACT_BOUNDARY_MARK = "\"subtype\":\"compact_boundary\"";

const positiveInteger = (text: string | undefined): number | null =>
  text !== undefined && /^[1-9][0-9]{0,15}$/u.test(text.trim()) ? Number(text.trim()) : null;

export const refreshLimitsFromEnv = (env: Readonly<Record<string, string | undefined>>): { maxBytes: number; maxCompactions: number } => ({
  maxBytes: positiveInteger(env["ACP_CTO_REFRESH_MAX_BYTES"]) ?? CTO_CONVERSATION_MAX_BYTES,
  maxCompactions: positiveInteger(env["ACP_CTO_REFRESH_MAX_COMPACTIONS"]) ?? CTO_CONVERSATION_MAX_COMPACTIONS,
});

/** Claude Code keeps a conversation's transcript under its working directory with every non-alphanumeric character a dash. */
export const ctoTranscriptPath = (home: string, cwd: string, conversation: string): string =>
  join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${conversation}.jsonl`);

/** The transcript's size and compaction count, read in chunks; null when it cannot be read (unknown is not long). */
export const measureConversation = (path: string): { bytes: number; compactions: number } | null => {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return null; }
  try {
    const needle = Buffer.from(COMPACT_BOUNDARY_MARK, "utf8");
    const chunk = Buffer.alloc(1 << 20);
    let carry: Buffer = Buffer.alloc(0);
    let compactions = 0;
    for (let position = 0; ;) {
      const read = readSync(fd, chunk, 0, chunk.length, position);
      if (read === 0) break;
      position += read;
      const window = Buffer.concat([carry, chunk.subarray(0, read)]);
      for (let at = window.indexOf(needle); at !== -1; at = window.indexOf(needle, at + needle.length)) compactions++;
      carry = window.subarray(Math.max(0, window.length - (needle.length - 1)));
    }
    return { bytes: statSync(path).size, compactions };
  } catch { return null; } finally { closeSync(fd); }
};

export const longReasons = (m: { bytes: number; compactions: number }, limits: { maxBytes: number; maxCompactions: number }): string[] =>
  [...(m.bytes >= limits.maxBytes ? ["bytes"] : []), ...(m.compactions >= limits.maxCompactions ? ["compactions"] : [])];
