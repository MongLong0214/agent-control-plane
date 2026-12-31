import { type Transcript, parseTranscriptLines, textOf, transcriptFileLines } from "./handover-transcript.ts";

/**
 * What the owner typed that a conversation never took in. Claude Code (2.1.323) records a message typed while a turn runs
 * as an `enqueue` queue operation, mostly without its text, and writes the text when a turn takes the message in: as a typed
 * entry after a `dequeue`, or as a queued command in the turn that runs. A process that ends in between takes the text with
 * it; only the time is on disk, and that must be said.
 *
 * An `enqueue` that carries its text is the machine's when the text begins with a tag the harness writes (a channel message,
 * a task notification, another session's or agent's message, a Monitor event): each comes back by its own way. Any other text
 * is the owner's words, or the prompt of a timer the conversation set (told as typed or from a timer), and waits until an
 * entry carries the same text (its typed entry, its queued command, a local command's echo).
 *
 * A waiting message without its text is used up only by what really takes it in: a queued command of the owner, or a typed
 * entry of the owner after a `dequeue` made while it waited, the nearest wait to it. A message typed while no turn runs has no
 * wait of its own and uses up none: a wait whose taking cannot be told stays and is named.
 *
 * Runs from source under Node's type stripping (handover-resume.ts, which the host provisioner imports, uses it): erasable
 * syntax and builtins only.
 */

const TYPED_SLACK_MS = 1_000;
/** How a body the harness itself puts in the queue begins. */
const MACHINE = /^\s*<(?:task-notification|channel|cross-session-message|event|agent-message|system-reminder|teammate[\w-]*)[\s>]/;
/** A local command's echo (`/usage`), which takes in the queued command that ran it. */
const COMMAND = /^\s*<command-name>(\/[^<\s]+)<\/command-name>(?:[\s\S]*?<command-args>([\s\S]*?)<\/command-args>)?/;
const RESUMED = "ACP handover: this conversation was resumed";

/** `text`: what the queue holds of it, when it holds any; `timer`: the text is also the prompt of a timer the conversation set. */
export interface UnreadOwnerMessage { at: string; text?: string; timer?: boolean }

/** Whether a line can wait, take a wait in, or name a timer: a tool's output does none of that, nor an entry of a side chain. */
const mayCount = (line: string): boolean => !line.includes('"isSidechain":true') && (line.includes('"queue-operation"') || line.includes('"queued_command"')
  || (line.includes('"type":"user"') && !line.includes('"tool_result"')) || line.includes('"name":"CronCreate"') || line.includes('"name":"ScheduleWakeup"'));

/** Reads lines one at a time, holding only what waits. */
const unreadReader = (projectId: string): { line(line: string): void; unread(): UnreadOwnerMessage[] } => {
  const waiting: Array<{ at: string; text: string | null }> = [];
  const timers = new Set<string>();
  /** Dequeues made while a message without its text waited, not yet used up by a typed entry of the owner. */
  let dequeues = 0;
  const textless = (): number => waiting.filter((one) => one.text === null).length;
  const take = (at: number): void => {
    // The nearest wait without its text, the newer of two as near. A queued command carries the time it was typed, which can
    // stand a millisecond before its own queue operation; a message typed a moment later waits on.
    let nearest = -1;
    for (const [i, one] of waiting.entries()) {
      if (one.text !== null || Date.parse(one.at) > at + TYPED_SLACK_MS) continue;
      if (nearest < 0 || Math.abs(Date.parse(one.at) - at) <= Math.abs(Date.parse(waiting[nearest]!.at) - at)) nearest = i;
    }
    if (nearest >= 0) waiting.splice(nearest, 1);
    dequeues = Math.min(dequeues, textless());
  };
  /** Takes in the wait whose text this is; whether there was one. */
  const carried = (said: string): boolean => {
    const i = waiting.findIndex((one) => one.text !== null && one.text.trim() === said);
    if (i >= 0) waiting.splice(i, 1);
    return i >= 0;
  };
  return {
    line(line: string): void {
      if (!mayCount(line)) return;
      let entry: {
        type?: unknown; timestamp?: unknown; operation?: unknown; content?: unknown; isMeta?: unknown;
        origin?: { kind?: unknown }; attachment?: { type?: unknown; prompt?: unknown; origin?: { kind?: unknown } };
        message?: { content?: unknown };
      };
      try { entry = JSON.parse(line) as typeof entry; } catch { return; }
      if (entry === null || typeof entry !== "object") return;
      const at = typeof entry.timestamp === "string" ? entry.timestamp : "";
      if (entry.type === "assistant") {
        for (const block of Array.isArray(entry.message?.content) ? entry.message.content as Array<{ type?: unknown; name?: unknown; input?: { prompt?: unknown } }> : []) {
          if (block?.type === "tool_use" && (block.name === "CronCreate" || block.name === "ScheduleWakeup") && typeof block.input?.prompt === "string") timers.add(block.input.prompt.trim());
        }
        return;
      }
      if (entry.type === "queue-operation") {
        const body = typeof entry.content === "string" ? entry.content : "";
        if (entry.operation === "enqueue" && !MACHINE.test(body)) waiting.push({ at, text: body.trim() === "" ? null : body });
        if (entry.operation === "dequeue" && textless() > dequeues) dequeues += 1;
        return;
      }
      if (entry.type === "attachment" && entry.attachment?.type === "queued_command") {
        if (!carried(textOf(entry.attachment.prompt).trim()) && entry.attachment.origin?.kind === "human") take(Date.parse(at));
        return;
      }
      if (entry.type !== "user") return;
      const said = textOf(entry.message?.content).trim();
      // A new process: what the old one dequeued and never took in is not taken in by what is typed now.
      if (said.startsWith(RESUMED)) { dequeues = 0; return; }
      const command = COMMAND.exec(said);
      if (command) {
        const run = `${command[1]} ${command[2] ?? ""}`.trim();
        const i = waiting.findIndex((one) => one.text !== null && (one.text.trim() === run || one.text.trim().split(/\s/)[0] === command[1]));
        if (i >= 0) waiting.splice(i, 1);
        return;
      }
      if (carried(said)) return;
      if (dequeues > 0 && parseTranscriptLines([line], projectId).owner.length > 0) {
        dequeues -= 1;
        take(Date.parse(at));
      }
    },
    unread: () => waiting.map((one) => (one.text === null ? { at: one.at } : { at: one.at, text: one.text, ...(timers.has(one.text.trim()) ? { timer: true } : {}) })),
  };
};

export const unreadOwnerMessages = (lines: Iterable<string>, projectId: string): UnreadOwnerMessage[] => {
  const reader = unreadReader(projectId);
  for (const line of lines) reader.line(line);
  return reader.unread();
};

/**
 * A transcript read once: what the reader makes of it and what the owner typed that it never read, from the same lines, so
 * nothing written between two reads falls out of both or stands in both. `each` sees every line as it goes by.
 */
export const readTranscriptWithUnread = (path: string, projectId: string, each?: (line: string) => void): { read: Transcript; unread: UnreadOwnerMessage[] } => {
  const unread = unreadReader(projectId);
  function* lines(): Generator<string> {
    for (const line of transcriptFileLines(path)) {
      unread.line(line);
      each?.(line);
      yield line;
    }
  }
  const read = parseTranscriptLines(lines(), projectId);
  return { read, unread: unread.unread() };
};

/** The line that names one, for the new CTO, a resumed one, or the owner: its words when the queue held them. */
export const unreadOwnerLine = (message: UnreadOwnerMessage, ended: boolean): string => {
  const when = ended ? "was not read before the process ended" : "had not been read when this was written";
  if (message.text === undefined) return `- a message the owner typed at ${message.at} ${when}; its text is on no disk: ask the owner what it said`;
  return `- a message ${message.timer ? "typed by the owner or from a timer it set" : "the owner typed"} at ${message.at} ${when}; word for word:\n` +
    message.text.split("\n").map((line) => `    ${line}`).join("\n");
};
