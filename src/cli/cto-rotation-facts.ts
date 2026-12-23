import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { DARWIN_START_TOKEN } from "../core/process-argv.ts";
import type { CtoSwitchFacts } from "../runtime/cto-channel-launch.ts";
import type { CtoPorts } from "./cto-command.ts";

/**
 * `agentctl cto relaunch --fresh` stops the old claude, and the jobs its conversation started go with it: the Bash tool's
 * background shells and their children, and its in-process subagents. The new conversation knows only the handoff, and
 * handoffs kept missing that. So ACP reads it at the switch, mechanically: the Bash tool's jobs under the old process (one
 * ps before the stop, their pids after it), the detach-run jobs the old transcript started, background tasks that did or
 * did not complete (with each subagent's own transcript), and every owner message. What cannot be read is left out or named unknown; nothing here refuses.
 */

type FactsPorts = Pick<CtoPorts, "home" | "run" | "startToken" | "kernelGone" | "now" | "files" | "ctoProcesses">;

/** One Bash tool job under the old process: the shell the tool started, and every pid under it with its start token. */
interface BashJob { pid: number; command: string; etime: string; cwd: string | null; pids: Array<{ pid: number; token: string | null }> }
/** What the stop step noted before its signal, kept in the state folder so a rerun after the stop still has it. */
interface StopNote { to: string | null; unreadable: string | null; jobs: BashJob[] }

const RECENT_MS = 2 * 60 * 60_000;
/** One owner message is cut here; the facts block cuts them further only when it does not fit. */
const OWNER_CHARS = 1_000;

const cut = (text: string, max: number): string => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};
const safe = <T>(read: () => T, otherwise: T): T => { try { return read(); } catch { return otherwise; } };

/** The user's command in a Bash tool shell: the single-quoted text after `eval`, its `'"'"'` and `'\''` joins undone. */
const evalText = (command: string): string | null => {
  const at = command.indexOf(" eval '");
  if (at < 0) return null;
  let text = "";
  for (let i = at + 6; i < command.length;) {
    const c = command[i];
    const close = c === "'" || c === '"' ? command.indexOf(c, i + 1) : -1;
    if (close > 0) { text += command.slice(i + 1, close); i = close + 1; } else if (c === "\\" && i + 1 < command.length) { text += command[i + 1]; i += 2; } else break;
  }
  return text;
};

/** The Bash tool's jobs under `root` in `ps -A -o pid=,ppid=,etime=,command=`: each shell whose command line names shell-snapshots. */
const bashJobsUnder = (ps: string, root: number): BashJob[] | null => {
  const rows = ps.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), etime: m[3]!, command: m[4]! }] : [];
  });
  if (rows.length === 0) return null;
  const children = new Map<number, typeof rows>();
  for (const row of rows) if (row.pid !== row.ppid) children.set(row.ppid, [...(children.get(row.ppid) ?? []), row]);
  const jobs: BashJob[] = [];
  const seen = new Set<number>([root]);
  const walk = (pid: number, job: BashJob | null): void => {
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      let under = job;
      if (under) under.pids.push({ pid: child.pid, token: null });
      else if (child.command.includes("shell-snapshots")) {
        under = { pid: child.pid, command: cut(evalText(child.command) ?? child.command, 300), etime: child.etime, cwd: null, pids: [{ pid: child.pid, token: null }] };
        jobs.push(under);
      }
      walk(child.pid, under);
    }
  };
  walk(root, null);
  return jobs;
};

type State = "alive" | "gone" | "unknown";
/** Alive with the start it had before the stop; gone (or another process's now); or unknown when neither can be read. */
const stateOf = (ports: FactsPorts, pid: number, token: string | null): State => safe(() => {
  const now = ports.startToken(pid);
  if (now !== null) return token === null || now === token ? "alive" : "gone";
  return ports.kernelGone(pid) ? "gone" : "unknown";
}, "unknown" as State);

/** Each noted job after the stop: survived when any of its pids still runs, ended when every one is gone, else unknown. */
const classify = (ports: FactsPorts, note: StopNote) => {
  const by = { ended: [] as BashJob[], survived: [] as Array<{ job: BashJob; pid: number }>, unknown: [] as BashJob[] };
  for (const job of note.jobs) {
    const states = job.pids.map((one) => ({ pid: one.pid, state: stateOf(ports, one.pid, one.token) }));
    const alive = states.find((one) => one.state === "alive");
    if (alive) by.survived.push({ job, pid: alive.pid });
    else if (states.every((one) => one.state === "gone")) by.ended.push(job);
    else by.unknown.push(job);
  }
  return by;
};

interface ToolUse { id: string; name: string; at: string; input: Record<string, unknown>; cwd: string | null }
interface Transcript { uses: ToolUse[]; ends: Map<string, { status: string; at: string }>; results: Map<string, string>; owner: Array<{ at: string; text: string }> }

const textOf = (content: unknown): string => (typeof content === "string" ? content
  : Array.isArray(content) ? content.map((block: { type?: unknown; text?: unknown }) => (block?.type === "text" && typeof block.text === "string" ? block.text : "")).join("\n") : "");

/** A typed copy of a queued message (Claude Code writes both for some) lands within this of it. */
const SAME_MESSAGE_MS = 10 * 60_000;

/**
 * The old conversation's tool calls, the Agent calls' results, terminal task-notifications, and every owner message, in
 * time order. Read whole and once: an owner message from the conversation's first hour matters as much as its last.
 * What arrives while a turn runs is stored as a `queued_command` attachment, not a user entry, owner words and
 * task-notifications alike, so both forms are read. Transcripts reach about 55 MB, nearly all tool output and images, so
 * a line is JSON-parsed only when its text shows it can matter: an assistant tool_use, a queued_command, a user entry
 * that is not a tool result, or the result of an Agent call already seen.
 */
const parseTranscript = (text: string, projectId: string): Transcript => {
  const read: Transcript = { uses: [], ends: new Map(), results: new Map(), owner: [] };
  const agentUses = new Set<string>();
  const ownerSaid = (at: string, said: string): void => {
    const text = said.trim();
    if (!text || /^[<[]/.test(text) || text.includes("<task-notification>") || text.includes("--- handoff ---") || text.startsWith(`You are ${projectId} CTO.`)
      || text.startsWith("This session is being continued from a previous conversation") || text.startsWith("Another Claude session sent a message")) return;
    const when = Date.parse(at);
    if (read.owner.some((one) => one.text === text && Math.abs(Date.parse(one.at) - when) <= SAME_MESSAGE_MS)) return;
    read.owner.push({ at, text });
  };
  const notifications = (at: string, said: string): void => {
    for (const note of said.match(/<task-notification>[\s\S]*?<\/task-notification>/g) ?? []) {
      // A subagent that stops while its own background command runs is notified as completed too, and goes on later.
      if (note.includes("is waiting on its own background work")) continue;
      const status = /<status>(completed|failed|killed)<\/status>/.exec(note)?.[1];
      // The notification after such a wait names only the task, which is the subagent's id.
      for (const tag of ["tool-use-id", "task-id"]) {
        const id = new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(note)?.[1];
        if (id && status) read.ends.set(id, { status, at });
      }
    }
  };
  for (const line of text.split("\n")) {
    if (line.includes('"type":"assistant"')) { if (!line.includes('"tool_use"')) continue; }
    else if (!line.includes('"queued_command"')) {
      if (!line.includes('"type":"user"')) continue;
      if (line.includes('"tool_result"')) {
        const id = /"tool_use_id":"([^"]+)"/.exec(line)?.[1];
        if (!id || !agentUses.has(id)) continue;
      }
    }
    let entry: {
      type?: unknown; timestamp?: unknown; isMeta?: unknown; isCompactSummary?: unknown; cwd?: unknown; origin?: { kind?: unknown }; message?: { content?: unknown };
      attachment?: { type?: unknown; prompt?: unknown; origin?: { kind?: unknown } };
    };
    try { entry = JSON.parse(line) as typeof entry; } catch { continue; }
    if (entry === null || typeof entry !== "object") continue;
    const content = entry.message?.content;
    const at = typeof entry.timestamp === "string" ? entry.timestamp : "";
    if (entry.type === "assistant" && Array.isArray(content)) {
      for (const block of content as Array<{ type?: unknown; id?: unknown; name?: unknown; input?: unknown }>) {
        if (block?.type !== "tool_use" || typeof block.id !== "string" || typeof block.name !== "string") continue;
        read.uses.push({ id: block.id, name: block.name, at, input: (block.input ?? {}) as Record<string, unknown>, cwd: typeof entry.cwd === "string" ? entry.cwd : null });
        if (block.name === "Agent" || block.name === "Task") agentUses.add(block.id);
      }
      continue;
    }
    // Queued while a turn ran: the owner's only when its origin says human (a channel or peer message is not the owner).
    if (entry.type === "attachment" && entry.attachment?.type === "queued_command") {
      const said = textOf(entry.attachment.prompt);
      notifications(at, said);
      if (entry.attachment.origin?.kind === "human") ownerSaid(at, said);
      continue;
    }
    if (entry.type !== "user") continue;
    if (Array.isArray(content)) {
      for (const block of content as Array<{ type?: unknown; tool_use_id?: unknown; content?: unknown }>) {
        if (block?.type === "tool_result" && typeof block.tool_use_id === "string") read.results.set(block.tool_use_id, textOf(block.content));
      }
    }
    notifications(at, textOf(content));
    // What the owner types arrives as a string or, as often, as an array of text blocks; an array that carries a
    // tool_result is the tool's answer, not the owner. A compaction summary and a relayed peer message are not the owner.
    const typed = typeof content === "string" ? content
      : Array.isArray(content) && !(content as Array<{ type?: unknown }>).some((block) => block?.type === "tool_result") ? textOf(content) : "";
    const kind = entry.origin?.kind;
    if (entry.isMeta !== true && entry.isCompactSummary !== true && (kind === undefined || kind === "human")) ownerSaid(at, typed);
  }
  read.owner.sort((a, b) => a.at.localeCompare(b.at));
  return read;
};
const readTranscript = (ports: FactsPorts, path: string, projectId: string): Transcript => parseTranscript(ports.files.read(path), projectId);

/** The id an Agent call's result gives its subagent. */
const agentIdOf = (result: string | undefined): string | null => /agentId: ([0-9a-f]+)/.exec(result ?? "")?.[1] ?? null;
/** How a background task ended, by its tool call or, for a subagent, its own id; undefined while it has not. */
const endOf = (read: Transcript, use: ToolUse): { status: string; at: string } | undefined =>
  read.ends.get(use.id) ?? read.ends.get(agentIdOf(read.results.get(use.id)) ?? "");
/** The subagent's own transcript beside the old one: <folder>/<old session>/subagents/agent-<agentId>.jsonl. */
const subagentTranscript = (transcript: string, result: string | undefined): string | null => {
  const id = agentIdOf(result);
  return id ? join(dirname(transcript), basename(transcript, ".jsonl"), "subagents", `agent-${id}.jsonl`) : null;
};
/** A subagent transcript's last assistant text, read from its end. */
const lastSaid = (ports: FactsPorts, path: string): string | null => safe(() => {
  const text = ports.files.tail ? ports.files.tail(path, 1024 * 1024) : ports.files.read(path);
  for (const line of text.split("\n").reverse()) {
    if (!line.includes('"type":"assistant"') || !line.includes('"text"')) continue;
    const said = safe(() => textOf((JSON.parse(line) as { message?: { content?: unknown } }).message?.content).trim(), "");
    if (said) return cut(said, 300);
  }
  return null;
}, null);

const isAgent = (use: ToolUse): boolean => (use.name === "Agent" || use.name === "Task") && use.input["run_in_background"] !== false;
const isBashBackground = (use: ToolUse): boolean => use.name === "Bash" && use.input["run_in_background"] === true;
const labelOf = (use: ToolUse): string => cut(String(use.input["description"] ?? use.input["command"] ?? use.input["prompt"] ?? use.name), 200);

const AGENT_ACTIVE_MS = 2 * 60_000;
/**
 * Subagents still at work: launched in the background by the process that runs now (`since`, its start; a subagent ends
 * with its process, without a notification) and not yet ended, or whose own transcript changed in the last 2 minutes (a
 * finished one can be resumed).
 */
const runningIn = (ports: FactsPorts, path: string, read: Transcript, since: number | null): string[] => read.uses.flatMap((use) => {
  if (use.name !== "Agent" && use.name !== "Task") return [];
  const result = read.results.get(use.id);
  const own = subagentTranscript(path, result);
  const written = own === null ? null : safe(() => ports.files.mtimeMs(own), null);
  const open = isAgent(use) && !endOf(read, use) && result?.includes("Async agent launched") === true && !(since !== null && Date.parse(use.at) < since);
  return open || (written !== null && ports.now() - written < AGENT_ACTIVE_MS) ? [labelOf(use)] : [];
});

/**
 * The subagents the old conversation still runs, for `relaunch --fresh`'s wait; null when its transcript cannot be read.
 * The transcript is parsed again only when it changed, so polling a 55 MB one every few seconds stays cheap.
 */
export const runningSubagents = (ports: FactsPorts, path: string | null, projectId: string): ((pids: readonly number[]) => string[] | null) => {
  let seen: { mtime: number; read: Transcript } | null = null;
  return (pids) => {
    if (path === null) return null;
    const mtime = safe(() => ports.files.mtimeMs(path), null);
    if (mtime === null) return null;
    if (seen?.mtime !== mtime) {
      const read = safe(() => readTranscript(ports, path, projectId), null);
      if (!read) return null;
      seen = { mtime, read };
    }
    const starts = pids.map((pid) => DARWIN_START_TOKEN.exec(safe(() => ports.startToken(pid), null) ?? "")?.[1]);
    return runningIn(ports, path, seen.read, starts.length > 0 && starts.every(Boolean) ? Math.min(...starts.map(Number)) * 1000 : null);
  };
};

// detach-run <run_dir> <log> <cmd...> double-forks and setsids, so its job is never under the old process; it writes
// <run_dir>/.detach.pid as {pid, cmd, log, cwd, started}. The run dirs are read from the old transcript's Bash commands.
const WORD = String.raw`("[^"]*"|'[^']*'|[^\s;&|()]+)`;
const expand = (word: string, vars: ReadonlyMap<string, string>, home: string): string | null => {
  let text = word.replace(/^'(.*)'$/s, "$1").replace(/^"(.*)"$/s, "$1");
  if (text === "~" || text.startsWith("~/")) text = home + text.slice(1);
  text = text.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (all, name: string) => vars.get(name) ?? (name === "HOME" ? home : all));
  return /[$`]/.test(text) ? null : text;
};
/** The run dirs a command gives detach-run, through the variables it sets and the folders it cds to; one it cannot resolve is skipped. */
const runDirsOf = (command: string, cwd: string | null, home: string): string[] => {
  const events = [
    ...[...command.matchAll(new RegExp(String.raw`(?:^|[\s;&|(])(?:export\s+)?([A-Za-z_]\w*)=${WORD}`, "g"))].map((m) => ({ at: m.index, kind: "set", name: m[1]!, word: m[2]! })),
    ...[...command.matchAll(new RegExp(String.raw`(?:^|[\s;&|(])cd\s+${WORD}`, "g"))].map((m) => ({ at: m.index, kind: "cd", name: "", word: m[1]! })),
    ...[...command.matchAll(new RegExp(String.raw`(?:^|[\s;&|(/])detach-run\s+${WORD}`, "g"))].map((m) => ({ at: m.index, kind: "run", name: "", word: m[1]! })),
  ].sort((a, b) => a.at - b.at);
  const vars = new Map<string, string>();
  let folder = cwd;
  const pathOf = (word: string): string | null => {
    const path = expand(word, vars, home);
    return path === null ? null : isAbsolute(path) ? path : folder ? resolve(folder, path) : null;
  };
  const dirs: string[] = [];
  for (const event of events) {
    if (event.kind === "set") {
      const value = expand(event.word, vars, home);
      if (value === null) vars.delete(event.name); else vars.set(event.name, value);
    } else if (event.kind === "cd") folder = pathOf(event.word);
    else { const dir = pathOf(event.word); if (dir) dirs.push(dir); }
  }
  return dirs;
};
interface DetachJob { pid: number; cmd: string; log: string; started: string }
const detachJobsOf = (ports: FactsPorts, uses: readonly ToolUse[]): DetachJob[] => {
  const jobs = new Map<number, DetachJob>();
  for (const use of uses) {
    const command = use.input["command"];
    if (use.name !== "Bash" || typeof command !== "string" || !command.includes("detach-run")) continue;
    for (const dir of runDirsOf(command, use.cwd, ports.home)) {
      const record = safe(() => JSON.parse(ports.files.read(join(dir, ".detach.pid"))) as Record<string, unknown>, null);
      const pid = record?.["pid"];
      if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || jobs.has(pid)) continue;
      const cmd = record!["cmd"];
      jobs.set(pid, {
        pid, cmd: cut(Array.isArray(cmd) ? cmd.join(" ") : String(cmd ?? "?"), 300),
        log: String(record!["log"] ?? "?"), started: String(record!["started"] ?? "?"),
      });
    }
  }
  return [...jobs.values()];
};
/** A detach-run pid as the kernel has it now; one whose start is not the one detach-run wrote is another process. */
const detachStateOf = (ports: FactsPorts, job: DetachJob): State => safe(() => {
  if (ports.kernelGone(job.pid)) return "gone";
  const token = ports.startToken(job.pid);
  if (token === null) return "unknown";
  const start = DARWIN_START_TOKEN.exec(token);
  const written = Date.parse(job.started.replace(" ", "T"));
  return start && Number.isFinite(written) && Math.abs(Number(start[1]) * 1000 - written) > 30_000 ? "gone" : "alive";
}, "unknown" as State);

export interface SwitchFactsRecorder {
  /** Before the stop's signal: the Bash tool's jobs under `root`, from one ps, with each pid's start token. */
  before(root: number): Promise<void>;
  /** After the stop: how many noted jobs ended, survived or are unknown, for the step's output. */
  after(): Record<string, number | string>;
  /** Everything read at the switch, for the new conversation's first prompt. */
  facts(): CtoSwitchFacts;
}

export const switchFactsRecorder = (ports: FactsPorts, input: {
  projectId: string; file: string; transcript: string | null; to: () => string | null;
}): SwitchFactsRecorder => {
  let note: StopNote | null = null;
  // This run's own note, else what an earlier run's stop noted for the same new conversation.
  const noted = (): StopNote | null => note ?? safe(() => {
    const read = JSON.parse(ports.files.read(input.file)) as StopNote;
    return read.to !== null && read.to === input.to() && Array.isArray(read.jobs) ? read : null;
  }, null);
  return {
    before: async (root) => {
      const ps = safe(() => ports.run("/bin/ps", ["-A", "-o", "pid=,ppid=,etime=,command="], { timeoutMs: 15_000 }), null);
      const jobs = ps?.status === 0 ? bashJobsUnder(ps.stdout, root) : null;
      const why = ps === null ? "ps could not be run" : ps.status !== 0 ? `ps ${ps.status === null ? "did not finish" : `exited ${ps.status}`}: ${cut(ps.stderr, 200)}` : "ps printed no process table";
      note = { to: input.to(), unreadable: jobs === null ? why : null, jobs: jobs ?? [] };
      for (const job of note.jobs) for (const one of job.pids) one.token = safe(() => ports.startToken(one.pid), null);
      const pids = note.jobs.map((job) => job.pid);
      const cwds = pids.length === 0 ? new Map<number, string>() : await Promise.resolve().then(() => ports.ctoProcesses.cwds(pids)).catch(() => new Map<number, string>());
      for (const job of note.jobs) job.cwd = cwds.get(job.pid) ?? null;
      try { ports.files.replace(input.file, JSON.stringify(note)); } catch { /* this run still has it */ }
    },
    after: () => {
      const read = noted();
      if (!read) return {};
      const by = classify(ports, read);
      return { ended: by.ended.length, survived: by.survived.length, unknown: by.unknown.length, ...(read.unreadable ? { processTable: read.unreadable } : {}) };
    },
    facts: () => {
      const facts: CtoSwitchFacts = { ended: [], unknown: [], survived: [], agents: [], completed: [], owner: [] };
      const transcript = input.transcript === null ? null : safe(() => readTranscript(ports, input.transcript!, input.projectId), null);
      // detach-run jobs first: they are the long ones, started earliest.
      for (const job of safe(() => detachJobsOf(ports, transcript?.uses ?? []), [])) {
        const state = detachStateOf(ports, job);
        if (state === "alive") facts.survived.push(`pid ${job.pid}: ${job.cmd} (detach-run, started ${job.started}, log ${job.log}) — running — do NOT restart, check its log`);
        else if (state === "gone") facts.ended.push(`original command (for reference): ${job.cmd} (detach-run pid ${job.pid}, started ${job.started}, log ${job.log})`);
        else facts.unknown.push(`pid ${job.pid}: ${job.cmd} (detach-run, log ${job.log}): whether it still runs could not be read`);
      }
      const read = noted();
      if (read) {
        const where = (job: BashJob): string => `ran for ${job.etime}${job.cwd ? `, cwd ${job.cwd}` : ""}`;
        const by = classify(ports, read);
        for (const job of by.ended) facts.ended.push(`original command (for reference): ${job.command} (${where(job)})`);
        for (const { job, pid } of by.survived) facts.survived.push(`pid ${pid}: ${job.command} (${where(job)}) — running — do NOT restart, check its log`);
        for (const job of by.unknown) facts.unknown.push(`${job.command} (pid ${job.pid}, ${where(job)}): whether it still runs could not be read`);
        if (read.unreadable) {
          facts.unknown.push(`the process table could not be read before the stop (${read.unreadable}), so which Bash background jobs ended with the old conversation is not known`);
          for (const use of transcript?.uses ?? []) {
            if (isBashBackground(use) && !transcript!.ends.has(use.id)) facts.unknown.push(`${labelOf(use)} (a Bash background job with no completion in the transcript)`);
          }
        }
      }
      if (transcript) {
        const now = ports.now();
        const done: Array<{ at: string; line: string }> = [];
        for (const use of transcript.uses) {
          if (!isAgent(use) && !isBashBackground(use)) continue;
          const end = endOf(transcript, use);
          const result = transcript.results.get(use.id);
          if (end?.status === "completed" && now - Date.parse(end.at) <= RECENT_MS) done.push({ at: end.at, line: `${labelOf(use)} (completed ${end.at})` });
          // A foreground subagent's result is its answer; a background one's only says it was launched.
          if (isAgent(use) && !end && (result === undefined || result.includes("Async agent launched"))) {
            // Its own transcript, when it can be read: the first entry is the full prompt a replacement continues from.
            const named = subagentTranscript(input.transcript!, result);
            const own = named !== null && safe(() => ports.files.mtimeMs(named), null) !== null ? named : null;
            const said = own === null ? null : lastSaid(ports, own);
            facts.agents.push(`${labelOf(use)}${use.cwd ? ` (cwd ${use.cwd})` : ""}${said ? `; last said: ${said}` : ""}${own ? `; transcript ${own}` : ""}`);
          }
        }
        facts.completed = done.sort((a, b) => a.at.localeCompare(b.at)).map((one) => one.line);
        facts.owner = transcript.owner.map((one) => `${one.at}: ${cut(one.text, OWNER_CHARS)}`);
      }
      return facts;
    },
  };
};
