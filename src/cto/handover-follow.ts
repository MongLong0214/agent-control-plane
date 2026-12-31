import { cpSync, existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import type { Db } from "../db/database.ts";
import { Role, roleKeyFor } from "../domain/types.ts";
import { currentHolder } from "../flow/step-delivery.ts";
import { MessageKind } from "../outbox/envelope.ts";
import type { Outbox } from "../outbox/outbox.ts";
import { bashJobsUnder } from "../cli/cto-rotation-facts.ts";
import { freshSocketOf } from "../runtime/cto-channel-launch.ts";
import { roleConversation } from "./handover-notices.ts";
import { SWITCH_EXPLAINS_MS } from "./handover-revive.ts";
import { lastWordsOf, subagentInTurn, tailOf } from "./handover-resume.ts";
import { type Job, type TaskEnd, type Transcript, betweenTurns, endOf, jobsOf, lastSentTo, readTranscriptFile, transcriptFileLines } from "./handover-transcript.ts";
import { unreadOwnerLine, unreadOwnerMessages } from "./handover-unread.ts";

/**
 * The daemon follows each CTO conversation the role moved away from (`cto_handovers`) by its transcript, never by asking
 * it (docs/prd/FLOW_ENGINE_PRD.md §9.2 A.5, A.6):
 *
 *   - every subagent and background job that was open at the switch, or started after it, and ends later is told to the
 *     role's holder once, as a `CTO_NOTICE`: which one, what it was for, its result or exit code, its last 2,000
 *     characters and where its transcript or log is. The notice and the record of having told it are one transaction,
 *     keyed by the job, so a daemon killed anywhere tells it once after its restart;
 *   - once nothing of it runs (the transcript and the process tree agree that nothing does), no turn is running, and the
 *     new CTO has had its one check or an hour has passed since the switch, its exact process (pid with the recorded start)
 *     gets SIGTERM and its tmux session is closed. Time alone never ends a process that still runs something;
 *   - a process `agentctl cto finish` ended is finished here too, after what was written to it and what it never read are
 *     told, with the reason the command recorded.
 */

export interface HandoverRow {
  conversation: string;
  project_id: string;
  next_conversation: string;
  pid: number | null;
  start_token: string | null;
  tmux: string | null;
  transcript: string;
  socket: string | null;
  open_json: string;
  told_json: string;
  created_at: string;
  moved_at: string | null;
  /** Set alone, before `finished_at`, by `agentctl cto finish` once it ended the process: the follower tells what is left and finishes it. */
  finish_reason?: string | null;
}

export interface FollowerPorts {
  db: Pick<Db, "get" | "all" | "run" | "tx">;
  outbox: Pick<Outbox, "enqueue">;
  now(): number;
  stateDir: string;
  startToken(pid: number): string | null;
  /** Whether the kernel has no such pid. */
  gone(pid: number): boolean;
  /** `ps -A -o pid=,ppid=,etime=,command=`, or null when it cannot be read. */
  ps(): string | null;
  signal(pid: number, signal: "SIGTERM"): void;
  tmux(args: readonly string[]): { status: number | null };
  sleep(ms: number): Promise<void>;
  report(line: string): void;
}

/** How long after the switch the old conversation is kept for the new CTO's check, when nothing of it runs. */
export const CHECK_WAIT_MS = 60 * 60_000;
const EXIT_WAIT_MS = 15_000;

const list = (json: string): string[] => {
  try { const value: unknown = JSON.parse(json); return Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : []; } catch { return []; }
};

/** The notice key of one end (`<job>@<end time>`) of one old conversation: what makes each end told once. */
export const noticeKey = (conversation: string, end: string): string => `handover:${conversation}:${end}`;

const copyBeside = (stateDir: string, conversation: string, path: string | null): string | null => {
  if (path === null || !existsSync(path)) return null;
  const to = join(stateDir, "handover", conversation, "tasks", basename(path));
  try { cpSync(path, to, { force: true }); return to; } catch { return null; }
};

/** The text a job's end is told with; `earlier`: the end of a run before the subagent was set going again. */
export const endNoticeText = (row: HandoverRow, job: Job, end: TaskEnd | null, copied: string | null, earlier = false): string => {
  const where = job.transcript ?? end?.outputFile ?? job.outputFile;
  // What a resumed subagent says last is its present run's, not that earlier end's.
  const last = earlier ? null : job.transcript ? lastWordsOf(job.transcript) : where ? tailOf(where, 2_000) : null;
  const how = end === null ? "ended with the old process, without a notification: what it finished is not known"
    : `${end.status}${end.exitCode !== null ? ` (exit code ${end.exitCode})` : ""}`;
  const which = `${job.kind} ${job.id}${job.taskId ? ` (task ${job.taskId})` : ""} of the previous conversation ${row.conversation}`;
  return [
    earlier && end !== null
      ? `ACP handover: an earlier run of the ${which} ended at ${end.at}: ${how}. It was set going again after that, so this is not its last end.`
      : `ACP handover: the ${which} has ended: ${how}.`,
    `What it was: ${job.label}`,
    `For: ${job.purpose.replace(/\s+/g, " ").trim().slice(0, 4_000)}`,
    ...(end?.summary ? [`Summary: ${end.summary}`] : []),
    ...(end?.result ? [`Result:\n${end.result}`] : []),
    ...(last ? [`Its last 2,000 characters:\n${last.slice(-2_000)}`] : []),
    ...(where ? [`Its ${job.transcript ? "transcript" : "log"}: ${where}${copied ? ` (copied to ${copied})` : ""}`] : []),
    "It ran in the old conversation; it is yours to act on now. Check its real result before redoing any of it.",
  ].join("\n");
};

export class HandoverFollower {
  readonly #ports: FollowerPorts;
  readonly #read = new Map<string, { mtime: number; size: number; transcript: Transcript }>();
  readonly #failed = new Map<string, string>();

  constructor(ports: FollowerPorts) {
    this.#ports = ports;
  }

  /** One pass over every conversation still finishing. Never throws: one that cannot be followed is reported and tried again. */
  async pass(): Promise<void> {
    let rows: HandoverRow[];
    try {
      rows = this.#ports.db.all<HandoverRow>("SELECT * FROM cto_handovers WHERE finished_at IS NULL ORDER BY created_at");
    } catch (error) {
      if (!/no such table/i.test(String((error as Error).message))) this.#ports.report(`handover: the finishing conversations could not be read: ${(error as Error).message}`);
      return;
    }
    for (const row of rows) {
      try {
        await this.#follow(row);
        this.#failed.delete(row.conversation);
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        if (this.#failed.get(row.conversation) !== why) this.#ports.report(`handover: conversation ${row.conversation} could not be followed and is tried again: ${why}`);
        this.#failed.set(row.conversation, why);
      }
    }
  }

  #transcript(path: string, projectId: string): Transcript | null {
    let stat;
    try { stat = statSync(path); } catch { return null; }
    const seen = this.#read.get(path);
    if (seen && seen.mtime === stat.mtimeMs && seen.size === stat.size) return seen.transcript;
    const transcript = readTranscriptFile(path, projectId);
    this.#read.set(path, { mtime: stat.mtimeMs, size: stat.size, transcript });
    return transcript;
  }

  #alive(row: HandoverRow): boolean {
    if (row.pid === null) return false;
    const token = this.#ports.startToken(row.pid);
    if (token !== null) return token === row.start_token;
    return !this.#ports.gone(row.pid);
  }

  async #follow(row: HandoverRow): Promise<void> {
    const ports = this.#ports;
    const now = new Date(ports.now()).toISOString();
    const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId: row.project_id });
    let moved = row.moved_at;
    if (moved === null) {
      const holder = roleConversation(ports.db, roleKey);
      if (holder !== null && holder.toLowerCase() !== row.conversation.toLowerCase()) {
        ports.db.run("UPDATE cto_handovers SET moved_at = ? WHERE conversation = ? AND moved_at IS NULL", [now, row.conversation]);
        moved = now;
      } else {
        // The switch is under way. A dead old process ends nothing here: what was written to it still goes to the new CTO
        // once the role moves. A start that failed removes this record itself (cto relaunch's undo); one that never finished
        // and whose transfer was revoked or never made is closed after the half hour; a claimed one waits for its new holder.
        if (ports.now() - Date.parse(row.created_at) >= SWITCH_EXPLAINS_MS && !this.#transferStands(row)) this.#finish(row, "the switch did not finish: the role never moved");
        return;
      }
    }
    const transcript = this.#transcript(row.transcript, row.project_id);
    const open = new Set(list(row.open_json));
    const told = new Set(list(row.told_json));
    const created = Date.parse(row.created_at);
    const since = (at: string | undefined): boolean => at !== undefined && at !== "" && Date.parse(at) >= created;
    const endsOf = (job: Job): TaskEnd[] => [...new Set([...(transcript!.ends.get(job.id) ?? []), ...(job.taskId === null ? [] : transcript!.ends.get(job.taskId) ?? [])])]
      .sort((a, b) => a.at.localeCompare(b.at));
    // Open at the switch; set going since the handover was put together (begun, moved to the background, a subagent
    // resumed); or ended since: what the follower answers for.
    const jobs = transcript === null ? [] : jobsOf(transcript, row.transcript).filter((job) => open.has(job.id) || lastSentTo(transcript, job) >= created
      || since(job.startedAt) || since(transcript.resultsAt.get(job.id)) || endsOf(job).some((end) => since(end.at)));
    const alive = this.#alive(row);
    const asked = row.finish_reason != null;
    const ends = new Map(jobs.map((job) => [job.id, endOf(transcript!, job, subagentInTurn) ?? null]));
    for (const job of jobs) {
      const current = ends.get(job.id) ?? null;
      // Every end since the handover was put together, once each: a subagent resumed and ended twice while the daemon was
      // down is told twice. An open job's end is told whenever its notice is dated; an end the switch already saw is not news.
      // A subagent's notice in its present run that endOf does not take (its own turn still runs) is no end of it.
      const sent = lastSentTo(transcript!, job);
      const earlier = (end: TaskEnd): boolean => job.kind === "subagent" && Date.parse(end.at) <= sent;
      const news = endsOf(job).filter((end) => (job.kind !== "subagent" || earlier(end) || end.at === current?.at)
        && (since(end.at) || (open.has(job.id) && end.at === current?.at)));
      if (current !== null && !news.some((end) => end.at === current.at) && (since(current.at) || open.has(job.id))) news.push(current);
      for (const end of news) {
        const key = `${job.id}@${end.at}`;
        if (told.has(key)) continue;
        if (!this.#tell(row, roleKey, job, end, told, key, earlier(end))) return;
      }
      // Running when the old process ended: it ended with it. Not when `agentctl cto finish` ended it: the new CTO asked for that.
      if (current === null && !alive && !asked && !told.has(`${job.id}@gone`) && !this.#tell(row, roleKey, job, null, told, `${job.id}@gone`)) return;
    }
    // What the owner or another session wrote to the old conversation after its handover was put together goes to the new CTO.
    if (transcript !== null && !this.#forwardWrittenAfter(row, roleKey, transcript, told)) return;
    if (!alive) {
      if (transcript !== null && !this.#tellUnread(row, roleKey, told)) return;
      this.#closeTmux(row);
      this.#finish(row, row.finish_reason ?? "its process has ended");
      return;
    }
    // What runs, from the transcript and the process tree together: when they disagree, it still runs.
    const running = jobs.filter((job) => ends.get(job.id) === null);
    const ps = ports.ps();
    const shells = ps === null ? null : bashJobsUnder(ps, row.pid!);
    if (running.length > 0 || shells === null || shells.length > 0) return;
    if (transcript === null || !betweenTurns(transcript)) return;
    const checked = row.socket !== null && transcript.peers.some((m) => m.direction === "out" && Date.parse(m.at) >= Date.parse(moved!))
      && transcript.peers.some((m) => m.direction === "in" && Date.parse(m.at) >= Date.parse(moved!));
    if (!checked && ports.now() - Date.parse(moved) < CHECK_WAIT_MS) return;
    await this.#stop(row, roleKey, told, checked ? "nothing of it runs and the new CTO has had its check" : "nothing of it runs and an hour has passed since the switch");
  }

  /** Queues the notice for the role's holder and records it told, in one transaction; false when nobody holds the role now. */
  #tell(row: HandoverRow, roleKey: string, job: Job, end: TaskEnd | null, told: Set<string>, told1: string, earlier = false): boolean {
    const copied = copyBeside(this.#ports.stateDir, row.conversation, job.transcript ?? end?.outputFile ?? job.outputFile);
    return this.#notify(row, roleKey, told, told1, endNoticeText(row, job, end, copied, earlier));
  }

  /**
   * Every message the owner typed, and every message another session sent, into the old conversation later than the moment
   * its handover was put together (the minutes before the claim included), word for word, once each. Not what the new CTO
   * itself sent there (its check), and not ACP's own notices, which are neither.
   */
  #forwardWrittenAfter(row: HandoverRow, roleKey: string, transcript: Transcript, told: Set<string>): boolean {
    const built = Date.parse(row.created_at);
    const own = `uds:${freshSocketOf(this.#ports.stateDir, row.project_id, row.next_conversation)}`;
    const written = [
      ...transcript.owner.map((m) => ({ at: m.at, who: m.unsure ? "the owner, or something else handing text in (check before acting on it)," : "the owner", text: m.text, id: m.id })),
      ...transcript.peers.filter((m) => m.direction === "in" && m.address !== own)
        .map((m) => ({ at: m.at, who: `another session (${m.address})`, text: m.text, id: m.id ?? `${m.at}:${m.address}:${m.text}` })),
    ].filter((m) => Date.parse(m.at) > built).sort((a, b) => a.at.localeCompare(b.at));
    for (const m of written) {
      // By the entry itself, not by its place among others: a message that shows up late must not make another look new.
      const key = `written@${m.id}`;
      if (told.has(key)) continue;
      // Until the role moved the old conversation still acted for the project; from then on it does nothing with what it gets.
      const before = row.moved_at === null || Date.parse(m.at) <= Date.parse(row.moved_at);
      const text = `ACP handover: ${m.who} wrote to the previous conversation ${row.conversation} at ${m.at}, ` +
        `${before ? "while the role was moving to you, so it is not in your handover. It may have been answered there" : "after the role moved to you. Nothing is done about it there"}. ` +
        `Word for word:\n${m.text}`;
      if (!this.#notify(row, roleKey, told, key, text)) return false;
    }
    return true;
  }

  /**
   * What the owner typed after the handover was written that no turn of the old conversation took in before its process
   * ended: only its time is on disk, so that is told. What waited before is in the handover's first file.
   */
  #tellUnread(row: HandoverRow, roleKey: string, told: Set<string>): boolean {
    const same = new Map<string, number>();
    for (const message of unreadOwnerMessages(transcriptFileLines(row.transcript!), row.project_id)) {
      // Two of the same millisecond are two messages.
      const n = same.get(message.at) ?? 0;
      same.set(message.at, n + 1);
      const key = n === 0 ? `unread@${message.at}` : `unread@${message.at}#${n}`;
      if (told.has(key) || Date.parse(message.at) <= Date.parse(row.created_at)) continue;
      if (!this.#notify(row, roleKey, told, key, `ACP handover: in the previous conversation ${row.conversation}, ${unreadOwnerLine(message, true).slice(2)}`)) return false;
    }
    return true;
  }

  /** One notice to the role's holder, recorded as told in the same transaction; false when nobody holds the role now. */
  #notify(row: HandoverRow, roleKey: string, told: Set<string>, told1: string, text: string): boolean {
    const ports = this.#ports;
    const holder = currentHolder(ports.db, roleKey);
    if (holder === null) return false;
    const key = noticeKey(row.conversation, told1);
    ports.db.tx(() => {
      const queued = ports.outbox.enqueue({
        idempotencyKey: key, roleKey, bindingGeneration: holder.generation, targetSessionId: holder.sessionId, runId: null,
        kind: MessageKind.CTO_NOTICE, payload: { notice: key, text },
      });
      if (!queued.allowed) throw new Error(`the notice ${told1} could not be queued: ${queued.message}`);
      told.add(told1);
      ports.db.run("UPDATE cto_handovers SET told_json = ? WHERE conversation = ?", [JSON.stringify([...told]), row.conversation]);
    });
    return true;
  }

  /**
   * SIGTERM to exactly the recorded process, read again right before; its exit is waited for a moment, else the next pass sees
   * it. Once it is gone, what was written to it up to its end and what it never read are told, as for one dead already, before
   * the record is finished: a daemon killed in between finds it dead on its next pass and tells them there, once.
   */
  async #stop(row: HandoverRow, roleKey: string, told: Set<string>, why: string): Promise<void> {
    const ports = this.#ports;
    if (row.pid === null || ports.startToken(row.pid) !== row.start_token) return;
    try { ports.signal(row.pid, "SIGTERM"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    for (const deadline = ports.now() + EXIT_WAIT_MS; ports.now() < deadline && this.#alive(row);) await ports.sleep(250);
    if (this.#alive(row)) return;
    const transcript = this.#transcript(row.transcript, row.project_id);
    if (transcript !== null && !(this.#forwardWrittenAfter(row, roleKey, transcript, told) && this.#tellUnread(row, roleKey, told))) return;
    this.#closeTmux(row);
    this.#finish(row, why);
  }

  #closeTmux(row: HandoverRow): void {
    if (row.tmux === null) return;
    // A session ACP renamed or made for this conversation is closed whole; a pane of a shared session only by itself.
    if (/^%\d+$/.test(row.tmux)) this.#ports.tmux(["kill-pane", "-t", row.tmux]);
    else this.#ports.tmux(["kill-session", "-t", `=${row.tmux}`]);
  }

  /**
   * Whether the transfer this switch made stands, pending or claimed: a claimed one whose new holder is away for the moment
   * (its binding released) still gets the old conversation's last words. A read that fails says it stands.
   */
  #transferStands(row: HandoverRow): boolean {
    try {
      return this.#ports.db.get(`SELECT 1 AS stands FROM canonical_entitlement_transfers WHERE project_id = ? AND lower(from_session_uuid) = lower(?)
          AND lower(to_session_uuid) = lower(?) AND revoked_at IS NULL`, [row.project_id, row.conversation, row.next_conversation]) !== undefined;
    } catch { return true; }
  }

  #finish(row: HandoverRow, why: string): void {
    this.#ports.db.run("UPDATE cto_handovers SET finished_at = ?, finish_reason = ? WHERE conversation = ? AND finished_at IS NULL",
      [new Date(this.#ports.now()).toISOString(), why, row.conversation]);
  }
}
