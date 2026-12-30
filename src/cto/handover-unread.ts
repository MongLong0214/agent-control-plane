import { type Transcript, parseTranscriptLines, transcriptFileLines } from "./handover-transcript.ts";

/**
 * What the owner typed that a conversation never took in. Claude Code (2.1.323) records a message typed while a turn runs
 * as an `enqueue` queue operation without its text, and writes the text only when a turn takes the message in: as a typed
 * entry, or as a queued command in the turn that runs. A process that ends in between takes the text with it; only the time
 * is on disk, and that must be said. An `enqueue` that carries its text is a channel message, a task notification, another
 * session's message or a timer's prompt: each of those comes back by its own way, and none is the owner's typing.
 *
 * Each message of the owner taken in uses up one waiting `enqueue`, the newest before it: one lost to a process that ended
 * keeps waiting with its own time, though the owner types again after the restart. A queued command and its typed copy are
 * one message (as in handover-transcript.ts).
 *
 * Runs from source under Node's type stripping (handover-resume.ts, which the host provisioner imports, uses it): erasable
 * syntax and builtins only.
 */

const SAME_MESSAGE_MS = 10 * 60_000;
const TYPED_SLACK_MS = 1_000;

export interface UnreadOwnerMessage { at: string }

export const unreadOwnerMessages = (lines: Iterable<string>, projectId: string): UnreadOwnerMessage[] => {
  const waiting: string[] = [];
  const queued: Array<{ at: number; text: string; paired: boolean }> = [];
  for (const line of lines) {
    if (line.includes('"queue-operation"')) {
      let entry: { type?: unknown; operation?: unknown; content?: unknown; timestamp?: unknown };
      try { entry = JSON.parse(line) as typeof entry; } catch { continue; }
      if (entry?.type === "queue-operation" && entry.operation === "enqueue" && (typeof entry.content !== "string" || entry.content === "")
        && typeof entry.timestamp === "string") waiting.push(entry.timestamp);
      continue;
    }
    // The owner's words carry the origin `human`; what the transcript reader counts as the owner's is the owner's.
    if (!line.includes('"human"')) continue;
    const said = parseTranscriptLines([line], projectId).owner[0];
    if (said === undefined) continue;
    const at = Date.parse(said.at);
    if (line.includes('"queued_command"')) queued.push({ at, text: said.text, paired: false });
    else {
      const copy = queued.find((one) => !one.paired && one.text === said.text && Math.abs(one.at - at) <= SAME_MESSAGE_MS);
      if (copy) { copy.paired = true; continue; }
    }
    // The newest waiting one before it is this message's. A queued command carries the time it was typed, which can stand a
    // millisecond before its own queue operation.
    let newest = -1;
    for (let i = waiting.length - 1; i >= 0; i -= 1) if (!(Date.parse(waiting[i]!) > at + TYPED_SLACK_MS)) { newest = i; break; }
    if (newest >= 0) waiting.splice(newest, 1);
  }
  return waiting.map((at) => ({ at }));
};

/**
 * A transcript read once: what the reader makes of it and what the owner typed that it never read, from the same lines, so
 * nothing written between two reads falls out of both or stands in both. `each` sees every line as it goes by.
 */
export const readTranscriptWithUnread = (path: string, projectId: string, each?: (line: string) => void): { read: Transcript; unread: UnreadOwnerMessage[] } => {
  const kept: string[] = [];
  function* lines(): Generator<string> {
    for (const line of transcriptFileLines(path)) {
      // Only these can be the owner's or a waiting message, as unreadOwnerMessages reads them: the rest is not held.
      if (line.includes('"queue-operation"') || line.includes('"human"')) kept.push(line);
      each?.(line);
      yield line;
    }
  }
  const read = parseTranscriptLines(lines(), projectId);
  return { read, unread: unreadOwnerMessages(kept, projectId) };
};

/** The line that names one, for the new CTO, a resumed one, or the owner. */
export const unreadOwnerLine = (message: UnreadOwnerMessage, ended: boolean): string =>
  `- a message the owner typed at ${message.at} ${ended ? "was not read before the process ended" : "had not been read when this was written"}; ` +
  "its text is on no disk: ask the owner what it said";
