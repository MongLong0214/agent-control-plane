import { PEER_TAG, type Transcript, type TranscriptEntry, UNSURE_WHO, isResumePrompt, parseTranscriptLines, textOf, transcriptFileLines, writersOf } from "./handover-transcript.ts";

/**
 * What the owner typed that a conversation never took in. Claude Code (2.1.323) records a message typed while a turn runs
 * as an `enqueue` queue operation, mostly without its text, and writes the text when a turn takes the message in: as a typed
 * entry after a `dequeue`, or as a queued command in the turn that runs. A process that ends in between takes the text with
 * it; only the time is on disk, and that must be said.
 *
 * A body the queue holds is judged as every message is (`writersOf`): a task notice or a Buzz message comes back by its own
 * way. Another session's or agent's message waits until one arrives from the same address with the same words (its tags and
 * its origin's body are one arrival), and is named as what it is, with the address its body names, never among the owner's. Any other body waits until an entry carries the same text (its typed entry, its
 * queued command, the echo of the same local command with the same arguments), and is named word for word: as a timer's
 * prompt or typed, or as `UNSURE_WHO`, since a body carries no origin.
 *
 * A waiting message without its text is used up only by what really takes it in through the input box (origin `human`): a
 * queued command, or a typed entry after a `dequeue` made while it waited, the nearest wait to it. A message typed while no
 * turn runs has no wait of its own and uses up none. Waits belong to a process: at a restart notice the old process's waits are closed, named
 * as unread, and nothing later takes them in.
 *
 * Runs from source under Node's type stripping (handover-resume.ts, which the host provisioner imports, uses it): erasable
 * syntax and builtins only.
 */

const TYPED_SLACK_MS = 1_000;
/** A local command's echo (`/model opus`): its name and its arguments. */
const COMMAND = /^\s*<command-name>(\/[^<\s]+)<\/command-name>(?:[\s\S]*?<command-args>([\s\S]*?)<\/command-args>)?/;

/**
 * `text`: what the queue holds of it, when it holds any; `timer`: the text is also the prompt of a timer the conversation set;
 * `from`: another session or agent sent it ("another session (uds:…)", or "…, address unknown"), so it is no message of the owner.
 */
export interface UnreadOwnerMessage { at: string; text?: string; timer?: boolean; from?: string }

interface PeerMessage { agent: boolean; address: string | null; text: string }
/** The messages of other sessions and agents a text holds, each with the address its tag names. */
const peerMessages = (text: string): PeerMessage[] => [...text.matchAll(PEER_TAG)]
  .map((match) => ({ agent: match[1] !== "cross-session-message", address: /\bfrom="([^"]*)"/.exec(match[2]!)?.[1] || null, text: match[3]! }));
/** One arrival: the messages in an entry's own tags, else the one its origin names. */
const arrived = (text: string, origin: TranscriptEntry["origin"]): PeerMessage[] => {
  const tagged = peerMessages(text);
  if (tagged.length > 0) return tagged;
  return typeof origin?.body === "string" ? [{ agent: false, address: typeof origin.from === "string" ? origin.from : null, text: origin.body }] : [];
};
const senderOf = (one: PeerMessage): string => `${one.agent ? "another agent" : "another session"}${one.address ? ` (${one.address})` : ", address unknown"}`;

/** Takes the entries a transcript reader parses, one at a time, holding only what waits. */
const unreadReader = (): { entry(entry: TranscriptEntry): void; unread(): UnreadOwnerMessage[] } => {
  const waiting: Array<{ at: string; text: string | null }> = [];
  /** Messages of other sessions and agents waiting. */
  const peers: Array<{ at: string } & PeerMessage> = [];
  /** The waits of processes that ended: named, never taken in. */
  const closed: Array<{ at: string; text: string | null; from?: string }> = [];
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
  /** Each message of another session that arrives takes in one wait: the same address and the same words. */
  const peersTaken = (said: string, origin: TranscriptEntry["origin"]): void => {
    for (const one of arrived(said, origin)) {
      const i = peers.findIndex((peer) => peer.address === one.address && peer.text.trim() === one.text.trim());
      if (i >= 0) peers.splice(i, 1);
    }
  };
  /** What an entry's parts that are not another session's carry takes in the waits with their words. */
  const partsCarried = (said: string, kind: unknown, meta: boolean): boolean => {
    let any = false;
    for (const part of writersOf(said, kind, { meta })) if (part.writer !== "peer" && carried(part.text.trim())) any = true;
    return any;
  };
  return {
    entry(entry: TranscriptEntry): void {
      if (entry.isSidechain === true) return;
      const at = typeof entry.timestamp === "string" ? entry.timestamp : "";
      if (entry.type === "assistant") {
        for (const block of Array.isArray(entry.message?.content) ? entry.message.content as Array<{ type?: unknown; name?: unknown; input?: { prompt?: unknown } }> : []) {
          if (block?.type === "tool_use" && (block.name === "CronCreate" || block.name === "ScheduleWakeup") && typeof block.input?.prompt === "string") timers.add(block.input.prompt.trim());
        }
        return;
      }
      if (entry.type === "queue-operation") {
        const body = typeof entry.content === "string" ? entry.content : "";
        if (entry.operation === "enqueue" && body.trim() === "") waiting.push({ at, text: null });
        else if (entry.operation === "enqueue") {
          for (const part of writersOf(body, undefined)) {
            if (part.writer === "peer") peers.push(...peerMessages(part.text).map((one) => ({ at, ...one })));
            if (part.writer === "unknown" || part.writer === "timer") waiting.push({ at, text: part.text });
          }
        }
        if (entry.operation === "dequeue" && textless() > dequeues) dequeues += 1;
        return;
      }
      if (entry.type === "attachment" && entry.attachment?.type === "queued_command") {
        const said = textOf(entry.attachment.prompt);
        peersTaken(said, entry.attachment.origin);
        if (!partsCarried(said, entry.attachment.origin?.kind, false) && entry.attachment.origin?.kind === "human") take(Date.parse(at));
        return;
      }
      const content = entry.message?.content;
      if (entry.type !== "user" || (Array.isArray(content) && (content as Array<{ type?: unknown }>).some((block) => block?.type === "tool_result"))) return;
      const said = textOf(content).trim();
      peersTaken(said, entry.origin);
      // A new process: the old one's waits are closed, and what is typed from now on takes none of them.
      if (isResumePrompt(said)) {
        closed.push(...waiting.splice(0), ...peers.splice(0).map((one) => ({ at: one.at, text: one.text, from: senderOf(one) })));
        dequeues = 0;
        return;
      }
      const command = COMMAND.exec(said);
      // A local command takes in only the wait of the same command with the same arguments.
      if (command) {
        const run = `${command[1]} ${command[2] ?? ""}`.replace(/\s+/g, " ").trim();
        const i = waiting.findIndex((one) => one.text !== null && one.text.replace(/\s+/g, " ").trim() === run);
        if (i >= 0) waiting.splice(i, 1);
        return;
      }
      if (partsCarried(said, entry.origin?.kind, entry.isMeta === true || entry.isCompactSummary === true)) return;
      // What came in through the owner's input box (origin human) takes its wait, whoever's words it carries: ACP's own first
      // prompt is typed there too.
      if (dequeues > 0 && entry.origin?.kind === "human") {
        dequeues -= 1;
        take(Date.parse(at));
      }
    },
    unread: () => ([...closed, ...waiting, ...peers.map((one) => ({ at: one.at, text: one.text, from: senderOf(one) }))] as Array<{ at: string; text: string | null; from?: string }>)
      .sort((a, b) => a.at.localeCompare(b.at)).map((one): UnreadOwnerMessage => {
      if (one.text === null) return { at: one.at };
      if (one.from !== undefined) return { at: one.at, text: one.text, from: one.from };
      return { at: one.at, text: one.text, ...(timers.has(one.text.trim()) ? { timer: true } : {}) };
    }),
  };
};

export const unreadOwnerMessages = (lines: Iterable<string>, projectId: string): UnreadOwnerMessage[] => {
  const unread = unreadReader();
  parseTranscriptLines(lines, projectId, unread.entry);
  return unread.unread();
};

/**
 * A transcript read once: what the reader makes of it and what the owner typed that it never read, from the same entries, so
 * nothing written between two reads falls out of both or stands in both. `each` sees every line as it goes by.
 */
export const readTranscriptWithUnread = (path: string, projectId: string, each?: (line: string) => void): { read: Transcript; unread: UnreadOwnerMessage[] } => {
  const unread = unreadReader();
  function* lines(): Generator<string> {
    for (const line of transcriptFileLines(path)) {
      each?.(line);
      yield line;
    }
  }
  const read = parseTranscriptLines(lines(), projectId, unread.entry);
  return { read, unread: unread.unread() };
};

/** The line that names one, for the new CTO, a resumed one, or the owner: its words when the queue held them. */
export const unreadOwnerLine = (message: UnreadOwnerMessage, ended: boolean): string => {
  const when = ended ? "was not read before the process ended" : "had not been read when this was written";
  if (message.from !== undefined) {
    return `- ${message.from} sent at ${message.at}, not the owner; it ${when}; word for word:\n${message.text!.split("\n").map((line) => `    ${line}`).join("\n")}`;
  }
  if (message.text === undefined) return `- a message the owner typed at ${message.at} ${when}; its text is on no disk: ask the owner what it said`;
  return `- a message ${message.timer ? "typed by the owner or from a timer it set" : UNSURE_WHO} at ${message.at} ${when}; word for word:\n` +
    message.text.split("\n").map((line) => `    ${line}`).join("\n");
};
