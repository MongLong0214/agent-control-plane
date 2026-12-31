import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

import { type Job, type Transcript, UNSURE_WHO, betweenTurns, openJobs, parseTranscriptLines } from "./handover-transcript.ts";
import { type UnreadOwnerMessage, readTranscriptWithUnread, unreadOwnerLine } from "./handover-unread.ts";

/**
 * What a conversation resumed in a new process is told first: the subagents and background jobs its previous process
 * had not finished. They ended with that process (a crash, a reboot, a plain relaunch), and the conversation would
 * otherwise wait for notifications that never come. Each names what it was for, its last words and its transcript or log.
 * And the messages of the owner and the CEO that have no answer yet, word for word, and what the owner typed that the
 * previous process never read: nothing else starts a turn on them.
 *
 * Runs from source under Node's type stripping (the host provisioner imports it): erasable syntax and builtins only.
 */

/** At most the last `bytes` of a file, or null when it cannot be read. */
export const tailOf = (path: string, bytes: number): string | null => {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return null; }
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, bytes));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8");
  } catch { return null; } finally { closeSync(fd); }
};

/** A subagent transcript's last assistant text, read from its end; null when there is none or it cannot be read. */
export const lastWordsOf = (path: string, chars = 2_000): string | null => {
  const text = tailOf(path, 4 * 1024 * 1024);
  if (text === null) return null;
  for (const line of text.split("\n").reverse()) {
    if (!line.includes('"type":"assistant"') || !line.includes('"text"')) continue;
    try {
      const content = (JSON.parse(line) as { message?: { content?: unknown } }).message?.content;
      const said = Array.isArray(content)
        ? content.map((block: { type?: unknown; text?: unknown }) => (block?.type === "text" && typeof block.text === "string" ? block.text : "")).join("\n").trim()
        : typeof content === "string" ? content.trim() : "";
      if (said) return said.length > chars ? said.slice(-chars) : said;
    } catch { /* a cut first line */ }
  }
  return null;
};

/**
 * Whether a subagent's own transcript stands inside a turn: its last entry is not an answer that ended the turn. Such a
 * subagent runs, whatever its parent was notified. A transcript that cannot be read says nothing.
 */
export const subagentInTurn = (job: Job): boolean => {
  if (job.kind !== "subagent" || job.transcript === null) return false;
  const text = tailOf(job.transcript, 1024 * 1024);
  if (text === null) return false;
  for (const line of text.split("\n").reverse()) {
    if (!line.includes('"type":"assistant"') && !line.includes('"type":"user"')) continue;
    try {
      const entry = JSON.parse(line) as { type?: unknown; message?: { stop_reason?: unknown } };
      if (entry.type !== "assistant" && entry.type !== "user") continue;
      return !(entry.type === "assistant" && (entry.message?.stop_reason === "end_turn" || entry.message?.stop_reason === "stop_sequence"));
    } catch { /* a cut first line */ }
  }
  return false;
};

/** One job as a block of lines: what, what for, started, where its record is, and what it said or printed last. */
export const describeJob = (job: Job, last: string | null): string => [
  `- ${job.kind} ${job.id}${job.taskId ? ` (task ${job.taskId})` : ""}: ${job.label}`,
  `  started ${job.startedAt}${job.cwd ? ` in ${job.cwd}` : ""}`,
  `  for: ${job.purpose.replace(/\s+/g, " ").trim()}`,
  ...(job.transcript ? [`  transcript: ${job.transcript}`] : []),
  ...(job.outputFile ? [`  output: ${job.outputFile}`] : []),
  ...(last ? [`  last words (up to 2,000 characters):\n${last.split("\n").map((line) => `    ${line}`).join("\n")}`] : []),
].join("\n");

export const lastOf = (job: Job): string | null =>
  job.transcript ? lastWordsOf(job.transcript) : job.outputFile ? tailOf(job.outputFile, 2_000) : null;

/**
 * The first message for a conversation resumed in a new process, or null when its previous process left nothing
 * unfinished. `since` is the previous process's start (ms), when known: jobs of processes before it are not listed.
 */
/**
 * Where a resumed conversation's notice is written, 0600: the command line, which any process may read, names the file and
 * never carries its text (prompts, commands and output that may be private), as at a switch.
 */
export const resumeNoticeFileOf = (stateDir: string, conversation: string): string => join(stateDir, "resume", `${conversation}.md`);
/** The first message of a resumed conversation whose notice stands in `file`. It begins as the notice does, so a later resume knows it. */
export const resumeNoticePrompt = (file: string): string =>
  `ACP handover: this conversation was resumed in a new process. What the previous process left unfinished (its subagents and ` +
  `background jobs, with their last words, and messages of the owner and the CEO without an answer) is in ${file}: read all of it before anything else.`;

/**
 * The time of a transcript line that ends what came before it, else null: a text of the main conversation that ended its turn
 * (the one thing that answers), or Claude Code's own line that the owner interrupted the turn (what was cancelled is not asked
 * for). The owner's own words that quote such a line are no interruption.
 */
export const answeredAt = (line: string): string | null => {
  const ends = line.includes('"type":"assistant"') && (line.includes('"end_turn"') || line.includes('"stop_sequence"'));
  if (!ends && !(line.includes('"type":"user"') && line.includes("[Request interrupted by user"))) return null;
  try {
    const entry = JSON.parse(line) as { type?: unknown; timestamp?: unknown; isSidechain?: unknown; origin?: { kind?: unknown }; message?: { stop_reason?: unknown; content?: unknown } };
    const content = entry.message?.content;
    const texts = typeof content === "string" ? [content]
      : Array.isArray(content) ? content.flatMap((block: { type?: unknown; text?: unknown }) => (block?.type === "text" && typeof block.text === "string" ? [block.text] : [])) : [];
    const at = typeof entry.timestamp === "string" ? entry.timestamp : "";
    if (entry.isSidechain === true) return null;
    if (entry.type === "user") return entry.origin?.kind !== "human" && texts.some((text) => text.trimStart().startsWith("[Request interrupted by user")) ? at : null;
    return entry.type === "assistant" && (entry.message?.stop_reason === "end_turn" || entry.message?.stop_reason === "stop_sequence")
      && texts.some((text) => text.trim() !== "") ? at : null;
  } catch { return null; }
};

export const resumeNotice = (transcriptPath: string, projectId: string, since: number | null = null): string | null => {
  let read: Transcript;
  let unread: UnreadOwnerMessage[];
  // The owner's lines read after the last answer, by their place in the file: a queued command carries the time it was typed,
  // which can stand before an answer it was read after, and a line of progress before a tool call answers nothing.
  let sinceAnswer: string[] = [];
  try {
    ({ read, unread } = readTranscriptWithUnread(transcriptPath, projectId, (line) => {
      if (answeredAt(line) !== null) sinceAnswer = [];
      // A tool's output is never the owner's and can be megabytes: not held.
      else if ((line.includes('"type":"user"') || line.includes('"queued_command"')) && !line.includes('"type":"tool_result"')) sinceAnswer.push(line);
    }));
  } catch { return null; }
  // A job an earlier resume already listed is not listed again.
  const told = read.resumedAt === null ? null : Date.parse(read.resumedAt);
  // A subagent whose own transcript stands inside a turn ran when the process ended, whatever its parent was notified before.
  const open = openJobs(read, transcriptPath, told === null ? since : Math.max(told, since ?? 0), subagentInTurn);
  // The owner's typed messages no answer came after, and Buzz messages of the owner or the CEO it never answered.
  const unanswered = new Set(parseTranscriptLines(sinceAnswer, projectId).owner.map((m) => m.id));
  const typed = read.owner.filter((m) => unanswered.has(m.id));
  const buzz = read.channel.filter((m) => (m.principal === "owner" || m.principal === "ceo") && m.eventId && !read.answered.has(m.eventId));
  // What the owner typed that the previous process never read, since an earlier resume told of the ones before it.
  const lost = unread.filter((one) => told === null || Date.parse(one.at) > told);
  // Another session's or agent's message is told as what it is, apart from the owner's.
  const lostOwn = lost.filter((one) => one.from === undefined);
  const lostPeers = lost.filter((one) => one.from !== undefined);
  const midTurn = read.last !== null && !betweenTurns(read);
  if (!midTurn && open.length === 0 && typed.length === 0 && buzz.length === 0 && lost.length === 0) return null;
  const indented = (text: string): string => text.split("\n").map((line) => `    ${line}`).join("\n");
  return [
    "ACP handover: this conversation was resumed in a new process.",
    ...(midTurn ? ["The previous process ended in the middle of a turn: go on with that turn's work from where it stopped. " +
      "Check what it had already done (files, branches, the remote state) before redoing anything."] : []),
    ...(open.length === 0 ? [] : [
      "The subagents and background jobs below had not finished in the previous process and ended with it; no notification will " +
        "come for them. ACP did not verify what each finished: check its real result (files, branches, the remote state it changes) " +
        "before redoing anything, and redo only what is missing.",
      ...open.map((job) => describeJob(job, lastOf(job))),
    ]),
    ...(typed.length + buzz.length === 0 ? [] : [
      "These messages of the owner and the CEO have no answer yet; answer them now (a Buzz message with the reply tool, its room and event as given):",
      ...typed.map((m) => `- ${m.at} ${m.unsure ? UNSURE_WHO : "the owner typed"}:\n${indented(m.text)}`),
      ...buzz.map((m) => `- ${m.at} ${m.principal} on Buzz (room ${m.room}, event ${m.eventId}):\n${indented(m.text)}`),
    ]),
    ...(lostOwn.length === 0 ? [] : ["What the owner typed that the previous process never read:", ...lostOwn.map((one) => unreadOwnerLine(one, true))]),
    ...(lostPeers.length === 0 ? [] : ["What other sessions sent that the previous process never read (none of it is the owner's):", ...lostPeers.map((one) => unreadOwnerLine(one, true))]),
    `Transcript of this conversation: ${transcriptPath}`,
  ].join("\n");
};
