import { basename, dirname, join } from "node:path";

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
export interface PeerMessage { at: string; direction: "in" | "out"; address: string; text: string }
export interface Transcript {
  uses: TranscriptUse[];
  /** Tool results, by tool use id, for the calls whose result names a task: Agent, Task, Bash, Monitor, CronCreate. */
  results: Map<string, string>;
  /** Terminal task notifications, by tool use id and by task id. */
  ends: Map<string, TaskEnd>;
  owner: Array<{ at: string; text: string }>;
  channel: ChannelMessage[];
  /** Buzz event ids the conversation replied to, named in also_answers, or acknowledged. */
  answered: Set<string>;
  peers: PeerMessage[];
  /** The last entry of the main conversation: whether a turn is under way. */
  last: { type: string; stopReason: string | null; at: string } | null;
  compactions: number;
  /** When the conversation was last told, on a resume, what its previous process left unfinished. */
  resumedAt: string | null;
}

const textOf = (content: unknown): string => (typeof content === "string" ? content
  : Array.isArray(content) ? content.map((block: { type?: unknown; text?: unknown }) => (block?.type === "text" && typeof block.text === "string" ? block.text : "")).join("\n") : "");

/** A typed copy of a queued message (Claude Code writes both for some) lands within this of it. */
const SAME_MESSAGE_MS = 10 * 60_000;
const TASK_RESULT_TOOLS = new Set(["Agent", "Task", "Bash", "Monitor", "CronCreate"]);
const CHANNEL_TAG = /<channel source="acp-buzz-channel"([^>]*)>\n?([\s\S]*?)\n?<\/channel>/g;
const attr = (attrs: string, name: string): string => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? "";

export const parseTranscript = (text: string, projectId: string): Transcript => {
  const read: Transcript = { uses: [], results: new Map(), ends: new Map(), owner: [], channel: [], answered: new Set(), peers: [], last: null, compactions: 0, resumedAt: null };
  const taskUses = new Set<string>();
  const channelSeen = new Set<string>();
  const ownerSaid = (at: string, said: string): void => {
    const one = said.trim();
    if (!one || /^[<[]/.test(one) || one.includes("<task-notification>") || one.includes("--- handoff ---") || one.startsWith(`You are ${projectId} CTO.`)
      || one.startsWith(`You are ${projectId}'s CTO`) || one.startsWith("This session is being continued from a previous conversation")
      || one.startsWith("Another Claude session sent a message") || one.startsWith("ACP handover:")) return;
    const when = Date.parse(at);
    if (read.owner.some((m) => m.text === one && Math.abs(Date.parse(m.at) - when) <= SAME_MESSAGE_MS)) return;
    read.owner.push({ at, text: one });
  };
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
      for (const tag of ["tool-use-id", "task-id"]) {
        const id = new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(note)?.[1];
        if (id) read.ends.set(id, end);
      }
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
      read.channel.push({ at, principal: attr(attrs, "principal"), messageId, room: attr(attrs, "room"), eventId, text: match[2]!.trim() });
    }
  };
  const peerIn = (at: string, said: string): void => {
    for (const match of said.matchAll(/<cross-session-message from="([^"]*)"[^>]*>\n?([\s\S]*?)\n?<\/cross-session-message>/g)) {
      read.peers.push({ at, direction: "in", address: match[1]!, text: match[2]!.trim() });
    }
  };
  for (const line of text.split("\n")) {
    if (line.length === 0) continue;
    if (line.includes('"subtype":"compact_boundary"')) read.compactions += 1;
    const assistant = line.includes('"type":"assistant"');
    const queued = line.includes('"queued_command"') || line.includes('"queue-operation"');
    const user = line.includes('"type":"user"');
    if (!assistant && !queued && !user) continue;
    let entry: {
      type?: unknown; timestamp?: unknown; isMeta?: unknown; isCompactSummary?: unknown; isSidechain?: unknown; cwd?: unknown; origin?: { kind?: unknown };
      message?: { content?: unknown; stop_reason?: unknown }; attachment?: { type?: unknown; prompt?: unknown; origin?: { kind?: unknown } }; content?: unknown; operation?: unknown;
    };
    try { entry = JSON.parse(line) as typeof entry; } catch { continue; }
    if (entry === null || typeof entry !== "object") continue;
    const at = typeof entry.timestamp === "string" ? entry.timestamp : "";
    const content = entry.message?.content;
    if ((entry.type === "assistant" || entry.type === "user") && entry.isSidechain !== true) {
      read.last = { type: entry.type, stopReason: typeof entry.message?.stop_reason === "string" ? entry.message.stop_reason : null, at };
    }
    if (entry.type === "assistant" && Array.isArray(content)) {
      for (const block of content as Array<{ type?: unknown; id?: unknown; name?: unknown; input?: unknown }>) {
        if (block?.type !== "tool_use" || typeof block.id !== "string" || typeof block.name !== "string") continue;
        const input = (block.input ?? {}) as Record<string, unknown>;
        read.uses.push({ id: block.id, name: block.name, at, input, cwd: typeof entry.cwd === "string" ? entry.cwd : null });
        if (TASK_RESULT_TOOLS.has(block.name)) taskUses.add(block.id);
        if (block.name === "mcp__acp-buzz-channel__reply" || block.name === "mcp__acp-buzz-channel__acknowledge") {
          if (typeof input["event_id"] === "string") read.answered.add(input["event_id"]);
          for (const also of Array.isArray(input["also_answers"]) ? input["also_answers"] : []) if (typeof also === "string") read.answered.add(also);
        }
        if (block.name === "SendMessage" && typeof input["to"] === "string") {
          read.peers.push({ at, direction: "out", address: input["to"], text: String(input["message"] ?? input["summary"] ?? "") });
        }
      }
      continue;
    }
    if (entry.type === "queue-operation") {
      if (entry.operation === "enqueue" && typeof entry.content === "string") channelMessages(at, entry.content);
      continue;
    }
    // Queued while a turn ran: the owner's only when its origin says human (a channel or peer message is not the owner).
    if (entry.type === "attachment" && entry.attachment?.type === "queued_command") {
      const said = textOf(entry.attachment.prompt);
      notifications(at, said);
      channelMessages(at, said);
      peerIn(at, said);
      if (entry.attachment.origin?.kind === "human") ownerSaid(at, said);
      continue;
    }
    if (entry.type !== "user") continue;
    if (Array.isArray(content)) {
      for (const block of content as Array<{ type?: unknown; tool_use_id?: unknown; content?: unknown }>) {
        if (block?.type === "tool_result" && typeof block.tool_use_id === "string" && taskUses.has(block.tool_use_id)) read.results.set(block.tool_use_id, textOf(block.content));
      }
    }
    const said = textOf(content);
    notifications(at, said);
    channelMessages(at, said);
    peerIn(at, said);
    // What the owner types arrives as a string or, as often, as an array of text blocks; an array that carries a
    // tool_result is the tool's answer, not the owner. A compaction summary and a relayed peer message are not the owner.
    const typed = typeof content === "string" ? content
      : Array.isArray(content) && !(content as Array<{ type?: unknown }>).some((block) => block?.type === "tool_result") ? textOf(content) : "";
    if (typed.startsWith("ACP handover: this conversation was resumed")) read.resumedAt = at;
    const kind = entry.origin?.kind;
    if (entry.isMeta !== true && entry.isCompactSummary !== true && (kind === undefined || kind === "human")) ownerSaid(at, typed);
  }
  read.owner.sort((a, b) => a.at.localeCompare(b.at));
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
      transcript: agent === null ? null : join(dirname(transcriptPath), basename(transcriptPath, ".jsonl"), "subagents", `agent-${agent}.jsonl`),
    }];
  }
  if (use.name === "Bash" && use.input["run_in_background"] === true) {
    const started = /running in background with ID: (\S+?)\.? Output is being written to: (\S+?)\.?(?:\s|$)/.exec(result ?? "");
    return [{
      id: use.id, kind: "bash", label: oneLine(use.input["description"] ?? use.input["command"], 200), purpose: String(use.input["command"] ?? ""),
      startedAt: use.at, taskId: started?.[1] ?? null, outputFile: started?.[2] ?? null, transcript: null, cwd: use.cwd,
    }];
  }
  if (use.name === "Monitor") {
    const task = /\(task (\S+?),/.exec(result ?? "")?.[1] ?? null;
    return [{
      id: use.id, kind: "monitor", label: oneLine(use.input["description"] ?? use.input["command"], 200), purpose: String(use.input["command"] ?? ""),
      startedAt: use.at, taskId: task, outputFile: null, transcript: null, cwd: use.cwd,
    }];
  }
  return [];
});

/** How a job ended, by its tool use id or its task id; undefined while it runs. A stopped task ends it too. */
export const endOf = (read: Transcript, job: Job): TaskEnd | undefined => {
  const end = read.ends.get(job.id) ?? (job.taskId === null ? undefined : read.ends.get(job.taskId));
  if (end) return end;
  if (job.taskId !== null) {
    const stop = read.uses.find((use) => (use.name === "TaskStop" || use.name === "KillShell" || use.name === "KillBash")
      && (use.input["task_id"] === job.taskId || use.input["shell_id"] === job.taskId));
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

/** The jobs still open, started by the process that began at `since` (ms) or later: one of an earlier process ended with it. */
export const openJobs = (read: Transcript, transcriptPath: string, since: number | null = null): Job[] =>
  jobsOf(read, transcriptPath).filter((job) => !endOf(read, job) && !(since !== null && Date.parse(job.startedAt) < since));

/** Timers the conversation set and did not delete: CronCreate is session-only, so they end with its process. */
export const timersOf = (read: Transcript): Array<{ id: string | null; cron: string; prompt: string; recurring: boolean; at: string }> => {
  const deleted = new Set(read.uses.filter((use) => use.name === "CronDelete").map((use) => String(use.input["id"] ?? "")));
  return read.uses.filter((use) => use.name === "CronCreate").flatMap((use) => {
    const id = /(?:task|job) ([0-9a-f]{6,})/.exec(read.results.get(use.id) ?? "")?.[1] ?? null;
    if (id !== null && deleted.has(id)) return [];
    return [{ id, cron: String(use.input["cron"] ?? ""), prompt: String(use.input["prompt"] ?? ""), recurring: use.input["recurring"] !== false, at: use.at }];
  });
};

/** Whether the conversation is between turns: its last main entry is an answer that ended its turn. */
export const betweenTurns = (read: Transcript): boolean =>
  read.last !== null && read.last.type === "assistant" && (read.last.stopReason === "end_turn" || read.last.stopReason === "stop_sequence");
