import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { handoverPrompt } from "../runtime/cto-channel-launch.ts";

/**
 * What a CTO conversation's transcript says, read whole and by machine, for its handover (docs/prd/FLOW_ENGINE_PRD.md
 * §9.2): the tool calls and their results, how background tasks ended, every owner and Buzz message, messages with other
 * sessions, and where the last turn stands. Compaction summaries never stand in for the entries before them: the whole
 * file is read. A line is JSON-parsed only when its text shows it can matter, since transcripts reach 55 MB of mostly
 * tool output.
 *
 * Runs from source under Node's type stripping (the host provisioner imports it): erasable syntax and builtins only.
 */

export interface TranscriptUse { id: string; name: string; at: string; input: Record<string, unknown>; cwd: string | null }
/** How a background task ended, from its task notification. */
export interface TaskEnd { status: string; at: string; summary: string; result: string; outputFile: string | null; exitCode: number | null }
export interface ChannelMessage { at: string; principal: string; messageId: string; room: string; eventId: string; text: string }
export interface PeerMessage { at: string; direction: "in" | "out"; address: string; text: string; id?: string }
export interface Transcript {
  uses: TranscriptUse[];
  /** Tool results, by tool use id, for the calls whose result names a task: Agent, Task, Monitor, CronCreate, SendMessage, a background or moved Bash. */
  results: Map<string, string>;
  /** When each of those results came: for a command moved to the background, when it went there. */
  resultsAt: Map<string, string>;
  /** Terminal task notifications, by tool use id and by task id, oldest first: a resumed subagent ends more than once. */
  ends: Map<string, TaskEnd[]>;
  /**
   * Every message the owner typed, as written; `id` is its transcript entry's own (its uuid), or its time and words. `unsure`:
   * nothing tells it from text something else handed in (`writersOf`), so it is shown as `UNSURE_WHO`, never as an order.
   */
  owner: Array<{ at: string; text: string; id: string; unsure?: true }>;
  channel: ChannelMessage[];
  /** Buzz event ids the conversation replied to, named in also_answers, or acknowledged. */
  answered: Set<string>;
  peers: PeerMessage[];
  /** What was said in the main conversation, without tool output: the owner's words, Buzz messages, the CTO's own text. */
  said: Array<{ at: string; who: "owner" | "owner or something else" | "ceo" | "cto"; text: string }>;
  /** Pull request URLs in the output of any command it ran, each with the tool call whose output named it. */
  prUrls: Array<{ useId: string; repo: string; number: number }>;
  /** The last entry of the main conversation: whether a turn is under way. */
  last: { type: string; stopReason: string | null; at: string; over?: boolean } | null;
  compactions: number;
  /** When the conversation began: its first entry with a time. */
  first: string | null;
  /** When the conversation was last told, on a resume, what its previous process left unfinished. */
  resumedAt: string | null;
  /** The TaskStop, KillShell and KillBash calls whose result came back without an error: a refused stop ended nothing. */
  stopped: Set<string>;
  /** The SendMessage calls whose result came back without an error: a refused one set nothing going. */
  sent: Set<string>;
  /** The SendMessage calls whose result came back with an error. One with no result at all is neither (its process died first). */
  sendRefused: Set<string>;
}

export const textOf = (content: unknown): string => (typeof content === "string" ? content
  : Array.isArray(content) ? content.map((block: { type?: unknown; text?: unknown }) => (block?.type === "text" && typeof block.text === "string" ? block.text : "")).join("\n") : "");

/** What Claude Code wraps around text that is not the owner's own words: a command's echo, its output, a notice. */
const NOT_OWNER_WRAPPERS = [
  "<command-name>", "<command-message>", "<command-args>", "<local-command-stdout>", "<local-command-stderr>", "<local-command-caveat>",
  "<bash-input>", "<bash-stdout>", "<bash-stderr>", "<system-reminder>", "<task-notification>",
  "<user-memory-input>", "[Request interrupted by user", "[SYSTEM NOTIFICATION - NOT USER INPUT", "[Cross-session delivery notice",
  "[Cross-session idle notice", "[Your previous response had no visible output",
];
/** How a body the harness writes begins: a Buzz message, a task notice, a Monitor event, a reminder. */
const MACHINE_TAGS = /^<(?:task-notification|channel|event|system-reminder)[\s>]/;
/** Another session's or agent's message as Claude Code wraps it (the line it puts before one included): who sent it and its words. */
export const PEER_TAG = /(?:Another Claude session sent a message:\s*)?<(cross-session-message|agent-message|teammate-message)\b([^>]*)>\n?([\s\S]*?)\n?<\/\1>/g;

/** The first prompt of a conversation ACP starts for a project's CTO. */
export const ctoStartPrompt = (projectId: string): string =>
  `You are ${projectId} CTO. Connect to acp-cto, read role_dispatch_pending, and acknowledge the bootstrap handoff with handoff_ack. ` +
  "The handoff contains the approved genesis bytes and product intent.";
/** The first message of a resumed conversation whose notice stands in `file`. It begins as the notice does, so a later resume knows it. */
export const resumeNoticePrompt = (file: string): string =>
  `ACP handover: this conversation was resumed in a new process. What the previous process left unfinished (its subagents and ` +
  `background jobs, with their last words, and messages of the owner and the CEO without an answer) is in ${file}: read all of it before anything else.`;
/** Whether a text is, word for word, the first message ACP gave a resumed conversation. */
export const isResumePrompt = (text: string): boolean => {
  const file = /is in (.+): read all of it before anything else\.$/.exec(text.trim())?.[1];
  return file !== undefined && text.trim() === resumeNoticePrompt(file);
};
/**
 * The opening words of the first prompts earlier versions of ACP gave a CTO that took over (before 2026-12-30): conversations
 * they started still run, and their prompt holds the predecessor's notes, never the owner's words.
 */
const EARLIER_HANDOVER = /^You are \S+'s CTO, a fresh conversation replacing (?:one whose context filled up|[0-9a-f-]{36}, which grew too long)\. Its handoff follows between the markers;/;
/**
 * Whether a text is, word for word, a first prompt ACP writes for a CTO (a start, a switch, a resume): it reaches the conversation
 * as typed, through the command line, and is ACP's.
 */
const isAcpPrompt = (text: string): boolean => {
  const one = text.trim();
  if (isResumePrompt(one) || EARLIER_HANDOVER.test(one)) return true;
  const project = /^You are (\S+?)(?:'s)? CTO[.,]/.exec(one)?.[1];
  if (project === undefined) return false;
  if (one === ctoStartPrompt(project)) return true;
  const file = /\nRead all of (.+) before anything else, in parts when it is long/.exec(one)?.[1];
  const oldAddress = /SendMessage to uds:(\S+), send the old conversation what you understood/.exec(one)?.[1] ?? null;
  return file !== undefined && one === handoverPrompt({ projectId: project, file, oldAddress });
};

/** Who wrote a message that reached a conversation as user text, or a body its queue holds. */
export type Writer = "owner" | "peer" | "machine" | "timer" | "unknown";
/** How a message is named that the owner may have typed but nothing on disk tells from text something else handed in. */
export const UNSURE_WHO = "typed by the owner, or handed in by something else (check before acting on it)";

/**
 * The one judgement of who wrote a message, for every reader (the transcript, what was never read, recall), in one order:
 *   1. what the record says it is: a compaction's summary, Claude Code's own (`meta`) and a side chain's entry (a subagent's
 *      input) are never the owner's, whatever their origin or text says;
 *   2. ACP's own first prompts, word for word as ACP writes them (they come in as typed);
 *   3. the origin, when there is one: `human` is the owner's whatever the text looks like, `peer` another session's, any
 *      other the machine's;
 *   4. only without an origin, the text, and only an exact form: another session's or agent's message as Claude Code wraps it
 *      (its own part; words outside it stay as they are judged), a timer's prompt, Claude Code's wrappers and the harness's
 *      tags. What is left cannot be told: `unknown`, shown as `UNSURE_WHO`, never as the owner's order.
 * Its parts, in order; one part as a rule.
 */
export const writersOf = (text: string, kind: unknown, record: { meta?: boolean; sidechain?: boolean; timers?: ReadonlySet<string> } = {}): Array<{ writer: Writer; text: string }> => {
  const notOwner = record.meta === true || record.sidechain === true;
  const whole = (writer: Writer): Array<{ writer: Writer; text: string }> => [{ writer: notOwner && (writer === "owner" || writer === "unknown") ? "machine" : writer, text }];
  if (isAcpPrompt(text)) return whole("machine");
  if (kind === "human") return whole("owner");
  if (kind === "peer") return whole("peer");
  if (kind !== undefined && kind !== null) return whole("machine");
  const peers = [...text.matchAll(PEER_TAG)].map((match) => match[0]);
  const rest = peers.length === 0 ? text : text.replace(PEER_TAG, "");
  const one = rest.trim();
  const judged: Writer = !one ? "machine" : record.timers?.has(one) ? "timer"
    : NOT_OWNER_WRAPPERS.some((wrapper) => one.startsWith(wrapper)) || MACHINE_TAGS.test(one) || one.startsWith("This session is being continued from a previous conversation") ? "machine"
    : "unknown";
  if (peers.length === 0) return whole(judged);
  return [{ writer: "peer", text: peers.join("\n") }, ...(one ? [{ writer: notOwner && judged === "unknown" ? "machine" as const : judged, text: one }] : [])];
};
const TASK_RESULT_TOOLS = new Set(["Agent", "Task", "Monitor", "CronCreate", "SendMessage"]);
/**
 * A foreground command that ran past its timeout, or was moved aside, and runs on as a background job. The output path
 * must be a real one and the sentence Claude Code's own, at the start of a line: a command's output that quotes it (a grep
 * of transcripts) is not a job. Both forms: past its timeout, and moved aside while it ran.
 */
const MOVED_TO_BACKGROUND = /(?:^|\n)Command (?:did not complete within its \d+s timeout and )?was moved to the background \(ID: ([^)\s]+)\)[^\n]*?Output is being written to: (\/\S+?\.output)/;
const CHANNEL_TAG = /<channel source="acp-buzz-channel"([^>]*)>\n?([\s\S]*?)\n?<\/channel>/g;
const attr = (attrs: string, name: string): string => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? "";

export const parseTranscript = (text: string, projectId: string): Transcript => parseTranscriptLines(text.split("\n"), projectId);

/**
 * The lines of a transcript file, one at a time, read in chunks: the largest transcripts pass 300 MB, more than is wise to
 * hold as one string.
 */
export function* transcriptFileLines(path: string): Generator<string> {
  const fd = openSync(path, "r");
  try {
    const chunk = Buffer.alloc(4 * 1024 * 1024);
    let carry: Buffer[] = [];
    for (let read = readSync(fd, chunk, 0, chunk.length, null); read > 0; read = readSync(fd, chunk, 0, chunk.length, null)) {
      let from = 0;
      for (let at = chunk.indexOf(10, 0); at !== -1 && at < read; at = chunk.indexOf(10, from)) {
        carry.push(chunk.subarray(from, at));
        yield Buffer.concat(carry).toString("utf8");
        carry = [];
        from = at + 1;
      }
      if (from < read) carry.push(Buffer.from(chunk.subarray(from, read)));
    }
    if (carry.length > 0) yield Buffer.concat(carry).toString("utf8");
  } finally { closeSync(fd); }
}

/** A transcript file, read by its lines. */
export const readTranscriptFile = (path: string, projectId: string): Transcript => parseTranscriptLines(transcriptFileLines(path), projectId);

/** An entry of a transcript as the reader parses it; `each` of `parseTranscriptLines` is handed every one. */
export interface TranscriptEntry {
  type?: unknown; timestamp?: unknown; uuid?: unknown; isMeta?: unknown; isCompactSummary?: unknown; isSidechain?: unknown; cwd?: unknown;
  origin?: { kind?: unknown; from?: unknown; body?: unknown };
  message?: { content?: unknown; stop_reason?: unknown }; attachment?: { type?: unknown; prompt?: unknown; origin?: { kind?: unknown; from?: unknown; body?: unknown } };
  content?: unknown; operation?: unknown;
}

/** `projectId` is kept for the callers; who wrote a message is judged the same for every project (`writersOf`). */
export const parseTranscriptLines = (lines: Iterable<string>, _projectId: string, each?: (entry: TranscriptEntry) => void): Transcript => {
  const read: Transcript = { uses: [], results: new Map(), resultsAt: new Map(), ends: new Map(), owner: [], channel: [], answered: new Set(), peers: [], said: [], prUrls: [], last: null, compactions: 0, resumedAt: null, first: null, stopped: new Set(), sent: new Set(), sendRefused: new Set() };
  const taskUses = new Set<string>();
  /** The event ids each reply or acknowledgement names, by its tool use id, until its result says whether it went out. */
  const replies = new Map<string, string[]>();
  const useNames = new Map<string, string>();
  const ghUses = new Set<string>();
  const stops = new Set<string>();
  const channelSeen = new Set<string>();
  /** Ids made of a time and a line, by how often each came: two identical lines of one millisecond are two entries. */
  const lineIds = new Map<string, number>();
  const notifications = (at: string, said: string): void => {
    for (const note of said.match(/<task-notification>[\s\S]*?<\/task-notification>/g) ?? []) {
      // A subagent that stops while its own background command runs is notified as completed too, and goes on later.
      if (note.includes("is waiting on its own background work")) continue;
      const status = /<status>(completed|failed|killed|stopped)<\/status>/.exec(note)?.[1];
      if (!status) continue;
      const summary = /<summary>([\s\S]*?)<\/summary>/.exec(note)?.[1] ?? "";
      const code = /exit code (-?\d+)/.exec(summary)?.[1];
      const end: TaskEnd = {
        status, at, summary, result: /<result>([\s\S]*?)<\/result>/.exec(note)?.[1] ?? "",
        outputFile: /<output-file>([^<]+)<\/output-file>/.exec(note)?.[1] ?? null, exitCode: code === undefined ? null : Number(code),
      };
      // The notification after such a wait names only the task, which is the subagent's id.
      const ids = new Set(["tool-use-id", "task-id"].flatMap((tag) => new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(note)?.[1] ?? []));
      for (const id of ids) read.ends.set(id, [...(read.ends.get(id) ?? []), end]);
    }
  };
  const channelMessages = (at: string, said: string): void => {
    for (const match of said.matchAll(CHANNEL_TAG)) {
      const attrs = match[1]!;
      const messageId = attr(attrs, "message_id");
      const eventId = attr(attrs, "event_id");
      const key = eventId || messageId;
      if (!key || messageId === "..." || channelSeen.has(key)) continue;
      channelSeen.add(key);
      // As written: the indentation of its first line and blanks at its end can matter (code).
      read.channel.push({ at, principal: attr(attrs, "principal"), messageId, room: attr(attrs, "room"), eventId, text: match[2]! });
      const principal = attr(attrs, "principal");
      if (principal === "owner" || principal === "ceo") read.said.push({ at, who: principal === "owner" ? "owner" : "ceo", text: match[2]! });
    }
  };
  // Another session's message as it was written: the origin's own body when it carries one.
  const peerIn = (at: string, said: string, origin: { from?: unknown; body?: unknown }, id: string): void => {
    if (typeof origin.from === "string" && typeof origin.body === "string") {
      read.peers.push({ at, direction: "in", address: origin.from, text: origin.body, id });
      return;
    }
    for (const [n, match] of [...said.matchAll(/<cross-session-message from="([^"]*)"[^>]*>\n?([\s\S]*?)\n?<\/cross-session-message>/g)].entries()) {
      read.peers.push({ at, direction: "in", address: match[1]!, text: match[2]!, id: n === 0 ? id : `${id}#${n}` });
    }
  };
  /**
   * A message that reached the conversation as user text, each part to the list of whoever wrote it (`writersOf`): the
   * machine's task notices and Buzz messages, another session's message, or the owner's words (`result`: a tool's answer,
   * whose text beside it is no message of anyone's). Each row of the owner is a message of its own: the same words twice are two.
   */
  const heard = (at: string, said: string, origin: TranscriptEntry["origin"], id: string, record: { meta?: boolean; sidechain?: boolean; result?: boolean }): void => {
    for (const part of writersOf(said, origin?.kind, record)) {
      if (part.writer === "machine") { notifications(at, part.text); channelMessages(at, part.text); }
      if (part.writer === "peer") peerIn(at, part.text, origin ?? {}, id);
      if (record.result === true || (part.writer !== "owner" && part.writer !== "unknown")) continue;
      // Kept as written, blanks at the ends of lines included.
      read.owner.push({ at, text: part.text, id, ...(part.writer === "unknown" ? { unsure: true as const } : {}) });
      read.said.push({ at, who: part.writer === "owner" ? "owner" : "owner or something else", text: part.text });
    }
  };
  for (const line of lines) {
    if (line.length === 0) continue;
    if (line.includes('"subtype":"compact_boundary"')) read.compactions += 1;
    // Claude Code's own record that a turn ended (as session-activity.ts reads it): the main turn before it is over, not by
    // a side chain's.
    if (line.includes('"subtype":"turn_duration"') && read.last !== null) {
      try { if ((JSON.parse(line) as { isSidechain?: unknown }).isSidechain !== true) read.last.over = true; } catch { /* a cut line */ }
    }
    if (read.first === null) read.first = /"timestamp":"([^"]+)"/.exec(line)?.[1] ?? null;
    const assistant = line.includes('"type":"assistant"');
    const queued = line.includes('"queued_command"') || line.includes('"queue-operation"');
    const user = line.includes('"type":"user"');
    if (!assistant && !queued && !user) continue;
    let entry: TranscriptEntry;
    try { entry = JSON.parse(line) as TranscriptEntry; } catch { continue; }
    if (entry === null || typeof entry !== "object") continue;
    each?.(entry);
    const at = typeof entry.timestamp === "string" ? entry.timestamp : "";
    // The entry's own id: its uuid, else its time and its whole line (and how many such lines came before it), so the same
    // entry is the same however the file grows.
    let entryId: string;
    if (typeof entry.uuid === "string") entryId = entry.uuid;
    else {
      const base = `${at}#${createHash("sha256").update(line).digest("hex").slice(0, 16)}`;
      const seen = lineIds.get(base) ?? 0;
      lineIds.set(base, seen + 1);
      entryId = seen === 0 ? base : `${base}#${seen}`;
    }
    const content = entry.message?.content;
    const userText = entry.type === "user" ? textOf(content).trimStart() : "";
    // A local command and its output (/cost) is no turn; the owner's interruption ends one: Claude Code's own entry, never
    // words the owner typed that quote it.
    if ((entry.type === "assistant" || entry.type === "user") && entry.isSidechain !== true && !userText.startsWith("<command-name>") && !userText.startsWith("<local-command-")) {
      read.last = { type: entry.type, stopReason: typeof entry.message?.stop_reason === "string" ? entry.message.stop_reason : null, at,
        over: userText.startsWith("[Request interrupted by user") && entry.origin?.kind !== "human" };
    }
    if (entry.type === "assistant" && Array.isArray(content) && entry.isSidechain !== true) {
      const text = (content as Array<{ type?: unknown; text?: unknown }>).map((block) => (block?.type === "text" && typeof block.text === "string" ? block.text : "")).join("\n").trim();
      if (text) read.said.push({ at, who: "cto", text });
    }
    if (entry.type === "assistant" && Array.isArray(content)) {
      for (const block of content as Array<{ type?: unknown; id?: unknown; name?: unknown; input?: unknown }>) {
        if (block?.type !== "tool_use" || typeof block.id !== "string" || typeof block.name !== "string") continue;
        const input = (block.input ?? {}) as Record<string, unknown>;
        read.uses.push({ id: block.id, name: block.name, at, input, cwd: typeof entry.cwd === "string" ? entry.cwd : null });
        if (TASK_RESULT_TOOLS.has(block.name) || block.name === "Bash") { taskUses.add(block.id); useNames.set(block.id, block.name); }
        // A gh command's output names real pull requests: kept, short.
        if (block.name === "Bash" && typeof input["command"] === "string" && /\bgh\s/.test(input["command"])) ghUses.add(block.id);
        if (block.name === "TaskStop" || block.name === "KillShell" || block.name === "KillBash") stops.add(block.id);
        // A reply or acknowledgement answers its messages only once its tool result comes back without an error.
        if (block.name === "mcp__acp-buzz-channel__reply" || block.name === "mcp__acp-buzz-channel__acknowledge") {
          replies.set(block.id, [input["event_id"], ...(Array.isArray(input["also_answers"]) ? input["also_answers"] : [])].filter((id): id is string => typeof id === "string"));
        }
        if (block.name === "SendMessage" && typeof input["to"] === "string") {
          read.peers.push({ at, direction: "out", address: input["to"], text: String(input["message"] ?? input["summary"] ?? "") });
        }
      }
      continue;
    }
    // A Buzz message is recorded when it is queued; what else the queue holds comes again when a turn takes it in.
    if (entry.type === "queue-operation") {
      if (entry.operation === "enqueue" && typeof entry.content === "string") for (const part of writersOf(entry.content, undefined)) if (part.writer === "machine") channelMessages(at, part.text);
      continue;
    }
    // Queued while a turn ran: a task notice or Buzz message the owner or another session quotes is none.
    if (entry.type === "attachment" && entry.attachment?.type === "queued_command") {
      heard(at, textOf(entry.attachment.prompt), entry.attachment.origin, entryId, { sidechain: entry.isSidechain === true });
      continue;
    }
    if (entry.type !== "user") continue;
    if (Array.isArray(content)) {
      for (const block of content as Array<{ type?: unknown; tool_use_id?: unknown; content?: unknown; is_error?: unknown }>) {
        if (block?.type === "tool_result" && typeof block.tool_use_id === "string" && block.is_error !== true) for (const id of replies.get(block.tool_use_id) ?? []) read.answered.add(id);
        if (block?.type === "tool_result" && typeof block.tool_use_id === "string" && block.is_error !== true && stops.has(block.tool_use_id)) read.stopped.add(block.tool_use_id);
        if (block?.type === "tool_result" && typeof block.tool_use_id === "string" && useNames.get(block.tool_use_id) === "SendMessage") (block.is_error === true ? read.sendRefused : read.sent).add(block.tool_use_id);
        if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string" || !taskUses.has(block.tool_use_id)) continue;
        const result = textOf(block.content);
        // A Bash result is kept only when it names a background job: most are long output nobody needs here.
        const bash = useNames.get(block.tool_use_id) === "Bash";
        if (!bash || result.includes("running in background with ID:") || MOVED_TO_BACKGROUND.test(result)) {
          read.results.set(block.tool_use_id, result);
          read.resultsAt.set(block.tool_use_id, at);
        }
        else if (ghUses.has(block.tool_use_id)) read.results.set(block.tool_use_id, result.slice(0, 4_096));
        // Only the pull request links of other output are kept: the output itself can be megabytes.
        if (bash) for (const match of result.matchAll(/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/(\d+)/g)) read.prUrls.push({ useId: block.tool_use_id, repo: match[1]!, number: Number(match[2]) });
      }
    }
    // What the owner types arrives as a string or, as often, as an array of text blocks; an array that carries a tool_result
    // is the tool's answer.
    const result = Array.isArray(content) && (content as Array<{ type?: unknown }>).some((block) => block?.type === "tool_result");
    if (!result && isResumePrompt(textOf(content))) read.resumedAt = at;
    heard(at, textOf(content), entry.origin, entryId, { result, sidechain: entry.isSidechain === true, meta: entry.isMeta === true || entry.isCompactSummary === true });
  }
  read.owner.sort((a, b) => a.at.localeCompare(b.at));
  read.said.sort((a, b) => a.at.localeCompare(b.at));
  read.channel.sort((a, b) => a.at.localeCompare(b.at));
  return read;
};

// ---- jobs: the subagents and background tasks a conversation started ----------------------------------------------

export interface Job {
  /** The tool use id: what `agentctl cto finish --job` names. */
  id: string;
  kind: "subagent" | "bash" | "monitor";
  label: string;
  /** What it was for: the subagent's prompt or the command. */
  purpose: string;
  startedAt: string;
  taskId: string | null;
  /** The Bash or Monitor output file; null for a subagent. */
  outputFile: string | null;
  /** The subagent's own transcript; null for a command. */
  transcript: string | null;
  cwd: string | null;
  /** What SendMessage may name it by: its agent id and the name it was given. */
  names: string[];
}

const agentIdOf = (result: string | undefined): string | null => /agentId: ([0-9a-f]+)/.exec(result ?? "")?.[1] ?? null;
const oneLine = (value: unknown, max = 300): string => {
  const one = String(value ?? "").replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

/** Every subagent and background command the conversation started, in order, whether or not it ended. */
export const jobsOf = (read: Transcript, transcriptPath: string): Job[] => read.uses.flatMap((use): Job[] => {
  const result = read.results.get(use.id);
  if (use.name === "Agent" || use.name === "Task") {
    // A foreground subagent's result is its answer; only one launched in the background runs on.
    if (use.input["run_in_background"] === false || (result !== undefined && !result.includes("Async agent launched"))) return [];
    const agent = agentIdOf(result);
    return [{
      id: use.id, kind: "subagent", label: oneLine(use.input["description"] ?? "subagent", 200), purpose: String(use.input["prompt"] ?? ""),
      startedAt: use.at, taskId: agent, outputFile: null, cwd: use.cwd,
      names: [...(agent === null ? [] : [agent]), ...(typeof use.input["name"] === "string" ? [use.input["name"]] : [])],
      transcript: agent === null ? null : join(dirname(transcriptPath), basename(transcriptPath, ".jsonl"), "subagents", `agent-${agent}.jsonl`),
    }];
  }
  if (use.name === "Bash" && (use.input["run_in_background"] === true || MOVED_TO_BACKGROUND.test(result ?? ""))) {
    const started = /running in background with ID: (\S+?)\.? Output is being written to: (\S+?)\.?(?:\s|$)/.exec(result ?? "") ?? MOVED_TO_BACKGROUND.exec(result ?? "");
    return [{
      id: use.id, kind: "bash", label: oneLine(use.input["description"] ?? use.input["command"], 200), purpose: String(use.input["command"] ?? ""),
      startedAt: use.at, taskId: started?.[1] ?? null, outputFile: started?.[2] ?? null, transcript: null, cwd: use.cwd, names: [],
    }];
  }
  if (use.name === "Monitor") {
    const task = /\(task (\S+?),/.exec(result ?? "")?.[1] ?? null;
    return [{
      id: use.id, kind: "monitor", label: oneLine(use.input["description"] ?? use.input["command"], 200), purpose: String(use.input["command"] ?? ""),
      startedAt: use.at, taskId: task, outputFile: null, transcript: null, cwd: use.cwd, names: [],
    }];
  }
  return [];
});

/** The agent a SendMessage call reached, as its result names it: `resumedAgentId`, the pin, or "delivery to <id>". */
const reachedBy = (result: string | undefined): string[] => {
  if (result === undefined) return [];
  const ids = [...result.matchAll(/"(?:resumedAgentId|revivedAgentId|id)\\?":\\?"([0-9a-f]{8,})/g)].map((m) => m[1]!);
  const queued = /delivery to ([0-9a-f]{8,})/.exec(result)?.[1];
  return [...ids, ...(queued ? [queued] : [])];
};

/**
 * The latest time an entry of a transcript carries (ms), by each entry's own top-level timestamp (never one a tool's input or
 * output names), or NaN when it cannot be read. The whole file: only a send without any result asks for it.
 */
const lastEntryAt = (path: string): number => {
  let last = Number.NaN;
  try {
    for (const line of transcriptFileLines(path)) {
      let at = Number.NaN;
      try { const entry = JSON.parse(line) as { timestamp?: unknown }; if (typeof entry?.timestamp === "string") at = Date.parse(entry.timestamp); } catch { /* not an entry */ }
      if (Number.isFinite(at) && !(at <= last)) last = at;
    }
  } catch { /* what was read counts */ }
  return last;
};

/**
 * When the conversation last set a job going: its start, and for a subagent every SendMessage to it since (one that had
 * ended is resumed by it, one that runs takes it at its next round). An end counts only after this. A refused send set
 * nothing going; one whose result never came (its process died first) did when the subagent's own transcript goes on after it.
 */
export const lastSentTo = (read: Transcript, job: Job): number => {
  let at = Date.parse(job.startedAt);
  if (job.kind !== "subagent" || job.names.length === 0) return at;
  let ownLast: number | undefined;
  for (const use of read.uses) {
    if (use.name !== "SendMessage" || read.sendRefused.has(use.id)) continue;
    const to = typeof use.input["to"] === "string" ? use.input["to"] : "";
    if (!(job.names.includes(to) || reachedBy(read.results.get(use.id)).some((id) => job.names.includes(id)))) continue;
    if (!read.sent.has(use.id)) {
      ownLast ??= job.transcript === null ? Number.NaN : lastEntryAt(job.transcript);
      if (!(ownLast > Date.parse(use.at))) continue;
    }
    at = Math.max(at, Date.parse(use.at));
  }
  return at;
};

/**
 * How a job ended, or undefined while it runs: the last end of its tool call or task that is later than the last time it
 * was set going (`lastSentTo`). A subagent whose own transcript stands inside a turn runs, though the parent was told it
 * completed (`inTurn`). A stop that came back without an error ends it too, and a watch ends by itself at its expiry.
 */
export const endOf = (read: Transcript, job: Job, inTurn?: (job: Job) => boolean): TaskEnd | undefined => {
  const sent = lastSentTo(read, job);
  const ends = [...new Set([...(read.ends.get(job.id) ?? []), ...(job.taskId === null ? [] : read.ends.get(job.taskId) ?? [])])]
    .filter((end) => Date.parse(end.at) > sent || (end.at !== "" && Date.parse(end.at) === sent && job.kind !== "subagent"))
    .sort((a, b) => a.at.localeCompare(b.at));
  const end = ends.at(-1);
  // Only a notice of completed is overruled by a subagent's own transcript that stands inside a turn (`inTurn`): one killed,
  // stopped or failed has ended, as has one a stop went through, though its transcript may end in a tool call for ever.
  if (end && !(end.status === "completed" && job.kind === "subagent" && inTurn?.(job))) return end;
  if (job.taskId !== null) {
    const stop = read.uses.find((use) => read.stopped.has(use.id)
      && (use.input["task_id"] === job.taskId || use.input["shell_id"] === job.taskId) && Date.parse(use.at) >= sent);
    if (stop) return { status: "killed", at: stop.at, summary: "stopped with TaskStop", result: "", outputFile: job.outputFile, exitCode: null };
  }
  // A monitor ends by itself at its expiry; its notice may not say so.
  if (job.kind === "monitor") {
    const minutes = Number(/expires in (\d+)m/.exec(read.results.get(job.id) ?? "")?.[1] ?? NaN);
    const expiry = Date.parse(job.startedAt) + minutes * 60_000;
    if (Number.isFinite(expiry) && Date.now() > expiry) return { status: "expired", at: new Date(expiry).toISOString(), summary: "the watch expired", result: "", outputFile: null, exitCode: null };
  }
  return undefined;
};

/**
 * The jobs still open, set going by the process that began at `since` (ms) or later: one an earlier process started and
 * never set going again ended with it.
 */
export const openJobs = (read: Transcript, transcriptPath: string, since: number | null = null, inTurn?: (job: Job) => boolean): Job[] =>
  jobsOf(read, transcriptPath).filter((job) => !endOf(read, job, inTurn) && !(since !== null && lastSentTo(read, job) < since));

/** Timers the conversation set and did not delete: CronCreate is session-only, so they end with its process. */
export const timersOf = (read: Transcript): Array<{ id: string | null; cron: string; prompt: string; recurring: boolean; at: string }> => {
  const deleted = new Set(read.uses.filter((use) => use.name === "CronDelete").map((use) => String(use.input["id"] ?? "")));
  return read.uses.filter((use) => use.name === "CronCreate").flatMap((use) => {
    const id = /(?:task|job) ([0-9a-f]{6,})/.exec(read.results.get(use.id) ?? "")?.[1] ?? null;
    if (id !== null && deleted.has(id)) return [];
    return [{ id, cron: String(use.input["cron"] ?? ""), prompt: String(use.input["prompt"] ?? ""), recurring: use.input["recurring"] !== false, at: use.at }];
  });
};

/**
 * Whether the conversation is between turns: its last main entry is an answer that ended its turn, or Claude Code recorded
 * the turn over (the owner's interruption, a `turn_duration` after it).
 */
export const betweenTurns = (read: Transcript): boolean =>
  read.last !== null && (read.last.over === true
    || (read.last.type === "assistant" && (read.last.stopReason === "end_turn" || read.last.stopReason === "stop_sequence")));
