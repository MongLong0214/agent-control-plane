import { closeSync, openSync, readSync, readdirSync, statSync, type Stats } from "node:fs";
import { join } from "node:path";

/**
 * How often a channel message really entered this Claude Code conversation, read from its transcript.
 *
 * A notification written to the transport is not one the session took: Claude Code drops one that arrives before its channel
 * handler is registered. One it takes is appended to the transcript, within about a second, as a `queue-operation` enqueue row
 * carrying the `<channel>` tag. Only that row shape counts: the same text quoted in a tool result is not an arrival.
 */

/** The folder Claude Code keeps a working directory's transcripts in (as `transcriptOf` in src/cli/cto-command.ts). */
export const transcriptFolderOf = (claudeDir: string, cwd: string): string => join(claudeDir, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));

const CHANNEL_MESSAGE_ID = /<channel\s(?=[^>]*\bsource="acp-buzz-channel")[^>]*?\bmessage_id="([^"]+)"/u;

const jsonlIn = (folder: string): string[] => {
  try {
    return readdirSync(folder).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return [];
  }
};

const statOf = (path: string): Stats | null => {
  try {
    return statSync(path);
  } catch {
    return null;
  }
};
const sizeOf = (path: string): number | null => statOf(path)?.size ?? null;

/** The bytes `[from, to)` of a file, or what of them could be read. */
const readRange = (path: string, from: number, to: number): Buffer => {
  const buffer = Buffer.alloc(Math.max(0, to - from));
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return Buffer.alloc(0);
  }
  let got = 0;
  try {
    while (got < buffer.length) {
      const n = readSync(fd, buffer, got, buffer.length - got, from + got);
      if (n === 0) break;
      got += n;
    }
  } catch {
    /* what was read is kept */
  } finally {
    closeSync(fd);
  }
  return buffer.subarray(0, got);
};

/**
 * A counter of enqueue rows by message id. It reads the session's own file in full and any other `.jsonl` of the folder from
 * its size when the counter was made: after `/clear` the conversation, and so its file, changes while this process lives,
 * and what an older conversation of the folder held is not this one's. Each file is read only past what was read of it,
 * up to its last complete line. It never throws: an unreadable file counts nothing yet.
 */
export const sessionTranscriptCounter = (folder: string, sessionId: string): ((messageId: string, since?: number) => number) => {
  const own = `${sessionId}.jsonl`;
  /** Where each other file stood when the counter was made: before it, it held other conversations' messages. */
  const startSizes = new Map<string, number>();
  for (const name of jsonlIn(folder)) if (name !== own) startSizes.set(name, sizeOf(join(folder, name)) ?? 0);
  const offsets = new Map(startSizes);
  /** Files whose part from before the counter was read, once, for a row from before this process. */
  const earlier = new Set<string>();
  const counts = new Map<string, number>();

  /** Counts the complete lines of `buffer`; answers how many bytes they took. */
  const countLines = (buffer: Buffer): number => {
    const end = buffer.lastIndexOf(0x0a);
    if (end < 0) return 0;
    for (const line of buffer.subarray(0, end).toString("utf8").split("\n")) {
      if (!line.includes("queue-operation")) continue;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof row !== "object" || row === null) continue;
      const { type, operation, content } = row as Record<string, unknown>;
      if (type !== "queue-operation" || operation !== "enqueue" || typeof content !== "string") continue;
      const id = CHANNEL_MESSAGE_ID.exec(content)?.[1];
      if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return end + 1;
  };

  const readNew = (name: string): void => {
    const path = join(folder, name);
    const size = sizeOf(path);
    if (size === null) return;
    // A file shorter than what was read of it was replaced: it is read again from its start.
    const from = (offsets.get(name) ?? 0) > size ? 0 : offsets.get(name) ?? 0;
    if (size === from) return;
    offsets.set(name, from + countLines(readRange(path, from, size)));
  };

  // After a fresh relaunch the conversation is new: a row from before may have reached the one it replaced.
  const readEarlier = (since: number): void => {
    for (const [name, size] of startSizes) {
      if (earlier.has(name) || size === 0) continue;
      const stat = statOf(join(folder, name));
      if (stat === null || stat.mtimeMs < since * 1000) continue;
      earlier.add(name);
      countLines(readRange(join(folder, name), 0, size));
    }
  };

  return (messageId, since) => {
    for (const name of jsonlIn(folder)) readNew(name);
    if (since !== undefined) readEarlier(since);
    return counts.get(messageId) ?? 0;
  };
};
