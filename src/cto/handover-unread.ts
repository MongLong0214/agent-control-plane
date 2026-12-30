import { type Transcript, parseTranscriptLines, transcriptFileLines } from "./handover-transcript.ts";

/**
 * What the owner typed that a conversation never took in. Claude Code (2.1.323) records a message typed while a turn runs
 * as an `enqueue` queue operation without its text, and writes the text only when a turn takes the message in: as a typed
 * entry, or as a queued command in the turn that runs. A process that ends in between takes the text with it; only the time
 * is on disk, and that must be said. An `enqueue` that carries its text is a channel message, a task notification, another
 * session's message or a timer's prompt: each of those comes back by its own way, and none is the owner's typing.
 *
 * Each message of the owner taken in uses up one waiting `enqueue`, the one nearest to it: one lost to a process that ended
 * keeps waiting with its own time, though the owner types again after the restart. A typed row with a queued command's words,
 * not taken in by its own dequeue, uses up nothing: it has no wait of its own, and taking one could hide a message nobody read.
 *
 * Runs from source under Node's type stripping (handover-resume.ts, which the host provisioner imports, uses it): erasable
 * syntax and builtins only.
 */

const SAME_MESSAGE_MS = 10 * 60_000;
const TYPED_SLACK_MS = 1_000;

export interface UnreadOwnerMessage { at: string }

/**
 * Whether a line can be the owner's or a waiting message: the owner's words carry the origin `human`, or no origin at all
 * (what the transcript reader counts as the owner's too); a tool's output is neither, and an entry of a side chain (a
 * subagent's prompt) is never the owner's.
 */
const mayCount = (line: string): boolean => !line.includes('"isSidechain":true') && (line.includes('"queue-operation"') || line.includes('"human"')
  || (line.includes('"type":"user"') && !line.includes('"origin"') && !line.includes('"tool_result"')));

export const unreadOwnerMessages = (lines: Iterable<string>, projectId: string): UnreadOwnerMessage[] => {
  const waiting: string[] = [];
  const queued: Array<{ at: number; text: string; paired: boolean }> = [];
  /** Whether the last queue operation took a waiting message of the owner in as a new turn: the typed entry after it is its own. */
  let enqueued = false;
  let dequeued = false;
  for (const line of lines) {
    if (!mayCount(line)) continue;
    if (line.includes('"queue-operation"')) {
      let entry: { type?: unknown; operation?: unknown; content?: unknown; timestamp?: unknown };
      try { entry = JSON.parse(line) as typeof entry; } catch { continue; }
      if (entry?.type !== "queue-operation") continue;
      const owners = entry.operation === "enqueue" && (typeof entry.content !== "string" || entry.content === "");
      if (owners && typeof entry.timestamp === "string") waiting.push(entry.timestamp);
      if (entry.operation === "enqueue") enqueued = owners;
      dequeued = entry.operation === "dequeue" && enqueued;
      continue;
    }
    const fromQueue = dequeued;
    dequeued = false;
    const said = parseTranscriptLines([line], projectId).owner[0];
    if (said === undefined) continue;
    const at = Date.parse(said.at);
    if (line.includes('"queued_command"')) queued.push({ at, text: said.text, paired: false });
    else if (!fromQueue) {
      // A typed copy of a queued command; one taken in by its own dequeue is a message of its own, though its words are the same.
      const copy = queued.find((one) => !one.paired && one.text === said.text && Math.abs(one.at - at) <= SAME_MESSAGE_MS);
      if (copy) { copy.paired = true; continue; }
    }
    // The waiting one nearest to it is this message's, the newer of two as near. A queued command carries the time it was
    // typed, which can stand a millisecond before its own queue operation; a message typed a moment later waits on.
    let nearest = -1;
    for (const [i, one] of waiting.entries()) {
      const distance = Math.abs(Date.parse(one) - at);
      if (Date.parse(one) <= at + TYPED_SLACK_MS && (nearest < 0 || distance <= Math.abs(Date.parse(waiting[nearest]!) - at))) nearest = i;
    }
    if (nearest >= 0) waiting.splice(nearest, 1);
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
      if (mayCount(line)) kept.push(line);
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
