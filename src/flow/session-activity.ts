import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { transcriptFolderOf } from "../buzz/session-transcript.ts";
import type { Db } from "../db/database.ts";
import { Role, roleKeyFor } from "../domain/types.ts";
import { probeSessionLiveness, type SessionLiveness } from "../session/session-liveness.ts";

/**
 * Whether a Claude CTO is in the middle of a turn, read from the end of its transcript (docs/prd/FLOW_ENGINE_PRD.md §9).
 * `unknown` covers everything this cannot see: the CEO, a Codex holder, no conversation, an unreadable file, a process that
 * is gone or cannot be identified. Callers treat `unknown` as idle.
 */
export type SessionActivity = "running" | "idle" | "unknown";

/** At most this much of the end of a transcript is read. */
export const TRANSCRIPT_TAIL_BYTES = 512 * 1024;

export interface ActivityOptions {
  /** Claude Code's config folder, `~/.claude` unless `CLAUDE_CONFIG_DIR` names another. */
  claudeDir?: string;
  /** Whether the recorded process still runs; `probeSessionLiveness` unless replaced. */
  liveness?: (pid: number | null, startedAt: string | null) => SessionLiveness;
}

const defaultClaudeDir = (): string => process.env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude");

/** The last `limit` bytes of a file, or null when it cannot be read. */
const tailOf = (path: string, limit: number): string | null => {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    const from = Math.max(0, size - limit);
    const buffer = Buffer.alloc(size - from);
    let got = 0;
    while (got < buffer.length) {
      const n = readSync(fd, buffer, got, buffer.length - got, from + got);
      if (n === 0) break;
      got += n;
    }
    return buffer.subarray(0, got).toString("utf8");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
};

const INTERRUPTED = "[Request interrupted by user";

/** A user record that says the turn was stopped by hand: no later record would end it. */
const isInterruption = (record: Record<string, unknown>): boolean => {
  const content = (record["message"] as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content.startsWith(INTERRUPTED);
  return Array.isArray(content) && content.some((part) =>
    typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string" &&
    (part as { text: string }).text.startsWith(INTERRUPTED));
};

/**
 * What the end of a transcript says of its turn. The last `assistant` or `user` record decides: an assistant record that
 * ended its turn (`stop_reason: end_turn`) or a later `system` record with subtype `turn_duration` means idle, anything else
 * a turn still going. A line that does not parse (the first one of a tail, a half-written last one) is passed over.
 */
export const turnStateOf = (tail: string): SessionActivity => {
  let ended = false;
  const lines = tail.split("\n");
  for (let at = lines.length - 1; at >= 0; at -= 1) {
    const line = lines[at]!.trim();
    if (line === "") continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof record !== "object" || record === null) continue;
    const row = record as Record<string, unknown>;
    if (row["type"] === "system" && row["subtype"] === "turn_duration") ended = true;
    if (row["type"] === "assistant") {
      const stop = (row["message"] as { stop_reason?: unknown } | undefined)?.stop_reason;
      return ended || stop === "end_turn" ? "idle" : "running";
    }
    if (row["type"] === "user") return ended || isInterruption(row) ? "idle" : "running";
  }
  return "unknown";
};

/** The activity of a transcript file, read from at most its last 512 KB. */
export const transcriptActivity = (path: string): SessionActivity => {
  const tail = tailOf(path, TRANSCRIPT_TAIL_BYTES);
  return tail === null ? "unknown" : turnStateOf(tail);
};

/** A subagent that wrote within this time is at work: a long command of its own writes nothing meanwhile. */
const SUBAGENT_FRESH_MS = 10 * 60_000;

/** Whether a subagent of the conversation is at work: its turn is over then, and it is woken when the subagent ends. */
export const subagentsAtWork = (conversationFolder: string, nowMs = Date.now()): boolean => {
  const folder = join(conversationFolder, "subagents");
  try {
    return readdirSync(folder).some((name) => name.endsWith(".jsonl") && nowMs - statSync(join(folder, name)).mtimeMs < SUBAGENT_FRESH_MS);
  } catch {
    return false;
  }
};

interface HolderRow {
  locator: string | null;
  executor: string | null;
  pid: number | null;
  startedAt: string | null;
  workdir: string | null;
}

/** The activity of whoever holds `roleKey` now; only a Claude Code holder can answer anything but `unknown`. */
export const roleActivity = (db: Pick<Db, "get">, roleKey: string, options: ActivityOptions = {}): SessionActivity => {
  const row = db.get<HolderRow>(
    `SELECT tb.target_locator AS locator, tb.executor_kind AS executor, s.os_pid AS pid,
            s.os_process_started_at AS startedAt, s.workdir AS workdir
       FROM assignments a
       JOIN conversational_actors c ON c.actor_id = a.actor_id
       JOIN sessions s ON s.session_id = COALESCE(c.current_session_id, a.session_id)
       LEFT JOIN actor_target_bindings tb ON tb.target_actor_id = a.actor_id
      WHERE a.role_key = ? AND a.status = 'ACTIVE'
      ORDER BY a.binding_generation DESC LIMIT 1`,
    [roleKey],
  );
  // Without its start time a live pid could be another process on a reused number.
  if (!row || row.executor !== "claude-cli" || row.locator === null || row.workdir === null || row.startedAt === null) return "unknown";
  const alive = (options.liveness ?? ((pid, startedAt) => probeSessionLiveness(pid, startedAt)))(row.pid, row.startedAt);
  if (alive !== "ALIVE") return "unknown";
  const conversation = join(transcriptFolderOf(options.claudeDir ?? defaultClaudeDir(), row.workdir), row.locator);
  const turn = transcriptActivity(`${conversation}.jsonl`);
  return turn === "idle" && subagentsAtWork(conversation) ? "running" : turn;
};

/** The activity of a project's CTO. */
export const ctoActivity = (db: Pick<Db, "get">, projectId: string, options: ActivityOptions = {}): SessionActivity =>
  roleActivity(db, roleKeyFor(Role.PRIMARY_CTO, { projectId }), options);

/**
 * Whether the process of the session that holds `roleKey` is proven gone: its recorded pid is dead, or now another process
 * with another start time. A session with no recorded process, or one that cannot be checked, is not proven gone.
 */
export const roleProcessGone = (
  db: Pick<Db, "get">,
  roleKey: string,
  liveness: (pid: number | null, startedAt: string | null) => SessionLiveness = (pid, startedAt) => probeSessionLiveness(pid, startedAt),
): boolean => {
  const row = db.get<{ pid: number | null; startedAt: string | null }>(
    `SELECT s.os_pid AS pid, s.os_process_started_at AS startedAt
       FROM assignments a
       JOIN conversational_actors c ON c.actor_id = a.actor_id
       JOIN sessions s ON s.session_id = COALESCE(c.current_session_id, a.session_id)
      WHERE a.role_key = ? AND a.status = 'ACTIVE'
      ORDER BY a.binding_generation DESC LIMIT 1`,
    [roleKey],
  );
  return row !== undefined && row.pid !== null && liveness(row.pid, row.startedAt) === "DEAD";
};
