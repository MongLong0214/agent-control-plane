import { execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { Decision } from "../core/errors.ts";
import { type LockInfo, SingleInstanceLock } from "../db/single-instance.ts";
import {
  CTO_PROCESS_TABLE_UNREADABLE, assertNoOtherCtoProcess, ctoProcessesFor, ctoRoleScope, processStartToken, snapshotCtoProcesses, systemCtoProcessReader,
  type CtoMatch, type CtoProcessReader, type CtoProcessSnapshot, type CtoRoleScope, type ExpectedProcess,
} from "../cto/one-cto-per-project.ts";
import { residentWorkerCheckoutPath } from "../core/resident-allocation-paths.ts";
import { daemonBuzzSigner } from "../outbox/ceo-buzz-signer.ts";
import {
  argvCarriesChannel, channelEmittedBy, confirmChannelStartup, ctoCommandLine, ctoLauncherScript, ctoHandoffFile, ctoModelArgs, firstPromptFileOf, freshSocketOf,
  handoverPrompt, launchFolderTrust, tmuxChannelDriver, trustLaunchFolder,
} from "../runtime/cto-channel-launch.ts";
import { readHostProvisionerReason, recordedResidentExitStatus } from "../runtime/host-provisioner-reason.ts";
import { type HandoverExec, type LedgerRead, buildHandover } from "../cto/handover-facts.ts";
import { resumeNotice, resumeNoticeFileOf, resumeNoticePrompt } from "../cto/handover-resume.ts";
import { type Job, endOf, jobsOf, parseTranscript } from "../cto/handover-transcript.ts";
import { type BashJob, bashJobsUnder } from "./cto-rotation-facts.ts";

/**
 * `agentctl cto` — one operator command group for a project CTO's whole life on this host: list, add, relaunch and
 * retire. It composes the pieces that already exist and reinvents none of them:
 *
 *   - ACP's own operator methods (`project.register`, `project.retire`) over the authenticated operator socket;
 *   - the host project provisioner (`ensure-routing`, `ensure-resident`, `acknowledge-resident-exit`), the launcher a
 *     resident CTO and the fleet watcher already use, which carries the acp-buzz-channel and resumes the conversation;
 *   - `src/runtime/cto-channel-launch.ts` (channel argv, folder trust, the one development-channels confirmation), with
 *     which a canonical CTO's one long-lived conversation is resumed in tmux rather than rotated to a new one (#1437 R1);
 *   - Hermes's `buzz-identity-map.sh`, which rebuilds channel-cto.map from the roster;
 *   - `tmux`, `git` and `gh` for the session, the checkouts and the repository.
 *
 * Every mutating subcommand prints its plan and changes nothing unless `--apply` is given. Applied, the steps run in
 * the plan's order; each reports done, skipped (already in the state it brings about) or failed, and the first failure
 * stops the run. Each step's "already done" is read from the world, so running the same command again continues where
 * it stopped. `relaunch --fresh` replaces the conversation instead, with the old one running on until what it started
 * has finished (docs/prd/FLOW_ENGINE_PRD.md §9.2); its target is the daemon's pending transfer.
 *
 * No token: like `agentctl work`, the daemon requests go over the work socket (one owner, one Mac), so a CTO can ask for its
 * own replacement and the owner can run any of these from any shell.
 */

export const CTO_USAGE = `agentctl cto — a project CTO's lifecycle on this host

  agentctl cto list
      every CTO: project, binding generation, live session (pid, tmux), whether its acp-buzz-channel
      server runs, the Buzz messages still queued for it, its room, whether the roster routes that room,
      and its last Buzz activity
  agentctl cto add <project> [--repo <owner/name>] [--canonical] [--apply]
      register the project if missing (cloning --repo into ~/projects), check its Buzz identity and
      room, bind the roster, rebuild channel-cto.map, and start the CTO with the channel: a resident
      through ensure-resident (which writes the resident request and the fleet entry), a canonical
      CTO (--canonical) by resuming its existing conversation as relaunch does; a canonical CTO
      with no conversation yet is refused
  agentctl cto relaunch <project> [--apply]
      wait (up to 15 minutes) for the CTO to be between turns, then restart it with the channel, in the
      same conversation: an untrusted folder is registered as trusted; its exact claude process (pid
      and start time) is stopped and claude --resume <the role's bound conversation> is started with
      the channel in its tmux session (or a new detached one), its first message naming the subagents
      and jobs the stopped process left unfinished, its acp-cto entry claiming with
      --expected-binding-generation auto, so its queued messages are kept. No new conversation. A resident is stopped and started again by ensure-resident with --resume
      (this resident path overlaps #1447, which replaces it)
  agentctl cto relaunch <project> --fresh [--apply]
      replace the CTO's conversation with a new one while the old one runs on: have the daemon record a
      pending transfer of the role, record the old conversation as finishing, put together the new one's
      first prompt (the handoff the CTO may have written to ~/.claude/watchers/fleet/acp-<project>.handoff.md,
      whole, with what ACP reads by machine: every owner message, CEO messages, running jobs, open steps,
      unpushed work, timers, the scratchpad) in a file under <state>/handover/ that the prompt names, start the new
      conversation in its own tmux session with its own messaging socket, and wait for its claim to take
      the role. The old process is not stopped: the daemon tells the new CTO each of its jobs as it ends and
      stops it once nothing of it runs. A failed start leaves the old one with the role. --apply runs in
      the background and writes its lines to <state>/cto-fresh-<project>.log; one runs per project at a time
  agentctl cto finish <project> [--job <id>] [--apply]
      end one job of a conversation the role moved away from (a background command, by its tool use id), or
      without --job the finishing conversation's process with all it still runs, when the new CTO no longer
      needs them
  agentctl cto retire <project> --reason <text> [--delete-repo --yes-delete-repo <owner/name>] [--apply]
      wait for an idle CTO, then agentctl project retire (stops the session, releases the binding,
      archives its room, retires its roster route, takes it off the fleet), confirm the session,
      roster map, fleet manifest and tmux session are gone, and remove the worker checkouts and the
      archived local clone. Unless the repository is deleted too, a clone holding work found nowhere
      else is kept: the archived clone in place, a worker checkout moved beside it and listed.
      --delete-repo also runs gh repo delete, last; it is irreversible and needs --yes-delete-repo
      naming the repository exactly

  Without --apply nothing is changed: the plan is printed, with each step already done or not. No token is read.
  With --apply each step prints done, skipped or failed, and the first failure stops the run;
  running the same command again continues from where it stopped. Output is one JSON object a line.
`;

/** What one subprocess answered. `status` is null when it could not be started or ran out of time. */
export interface CtoExecResult { status: number | null; stdout: string; stderr: string }
export interface CtoExecOptions { cwd?: string; input?: string; env?: Readonly<Record<string, string | undefined>>; timeoutMs?: number }
export type CtoExec = (bin: string, args: readonly string[], options?: CtoExecOptions) => CtoExecResult;
export interface CtoFiles {
  exists(path: string): boolean;
  read(path: string): string;
  /** Replaces the file whole (written beside it, then renamed into place, its directory made if need be), 0600 unless `mode` says otherwise. */
  replace(path: string, body: string, mode?: number): void;
  /** Renames a file or a directory tree to a path that does not exist yet, creating its parent. */
  move(from: string, to: string): void;
  /** Removes a file or a directory tree. */
  remove(path: string): void;
  mtimeMs(path: string): number | null;
  /** At most the last `maxBytes` of a file. Without it the file is read whole and cut. */
  tail?(path: string, maxBytes: number): string;
  /** The path with every symlink resolved, and whether it is a directory; null when it does not exist. Without it a path is taken as given. */
  real?(path: string): { path: string; directory: boolean } | null;
  /** The names in a directory; none when it does not exist. Without it nothing is listed. */
  list?(dir: string): string[];
}

/** The operator socket, as `agentctl`'s own client speaks it. */
export interface CtoOperator {
  request(method: string, params?: Record<string, unknown>, idempotencyKey?: string): Promise<Decision<unknown>>;
}

export interface CtoRepository { repositoryId: string; identity: string; checkoutPath: string }

/** One project's CTO as ACP's database records it, read fresh on every call. */
export interface CtoRecord {
  projectId: string;
  name: string;
  retiredAt: string | null;
  /** `resident`: provisioned by a repo-factory bootstrap. `canonical`: an entitlement without one. */
  kind: "resident" | "canonical" | "none";
  repositories: CtoRepository[];
  /** The conversation the CTO holds now: the active binding's, else the latest an entitlement or switchover names. */
  conversation: string | null;
  /** The active PRIMARY_CTO binding's generation, null when the role is unbound. */
  generation: number | null;
  /** The pid, start and working directory ACP recorded for the active binding's session. */
  session: { pid: number | null; startedAt: string | null; workdir: string | null } | null;
  /**
   * #1445 — a canonical CTO with no ACTIVE binding: the same, for the newest binding of its conversation. One revoked
   * for capacity before #1445 is never restored, and its claude still runs; a relaunch may stop it only by this record.
   */
  lastSession?: { pid: number | null; startedAt: string | null; workdir: string | null } | null;
  room: string | null;
  actorId: string | null;
  /** A resident's provisioning: its status and its allocation (with the room the daemon bound). */
  resident: { status: string; allocation: Record<string, unknown> | null } | null;
  lastBuzzAt: string | null;
}
/** A conversation the role is moving or has moved away from, while it finishes (`cto_handovers`). */
export interface HandoverRecord {
  conversation: string;
  projectId: string;
  next: string;
  pid: number | null;
  startToken: string | null;
  tmux: string | null;
  transcript: string;
  socket: string | null;
  open: string[];
  createdAt: string;
  movedAt?: string | null;
  finishedAt?: string | null;
  /** Set by `cto finish` once it ended the process, before the daemon's follower tells what is left and finishes the record. */
  finishReason?: string | null;
}
/** The handover records, written by this command and read and finished by the daemon's follower. */
export interface HandoverStore {
  get(conversation: string): HandoverRecord | null;
  /** Writes the record of a switch under way, or replaces one under way for the same conversation. */
  record(row: HandoverRecord): void;
  moved(conversation: string, at: string): void;
  /** A switch under way that failed: nothing changed for the old conversation. */
  remove(conversation: string): void;
  /**
   * Its process was ended here: the daemon's follower tells the new CTO what was written to it and what it never read, as
   * after its own stop (the next daemon, when none runs now), and then finishes the record with `reason`. Null takes it back:
   * the process was not ended after all.
   */
  ended(conversation: string, reason: string | null): void;
  /** The record's tmux target was closed here: nobody closes it again (a new tmux server can give its name to another). */
  tmuxClosed(conversation: string): void;
  unfinished(projectId: string): HandoverRecord[];
  /** Every conversation the role moved away from, oldest first, with when it took the role and when it gave it up. */
  earlier?(projectId: string): Array<{ conversation: string; from: string | null; to: string | null }>;
}

export interface CtoStateReader {
  projects(): CtoRecord[];
  project(projectId: string): CtoRecord | null;
  /** The project's runs that are not finished, newest first. */
  openRuns(projectId: string): Array<{ runId: string; state: string; kind: string }>;
  /** The ids of the CTO's Buzz messages still queued (PENDING, or SENT and never completed), oldest first. */
  queuedMessages?(projectId: string): string[];
  /** The shared one-CTO rule's scope for the role, from the database (`ctoRoleScope`), with what this run adds. */
  roleScope(projectId: string, extra?: { conversationIds?: readonly string[]; checkouts?: readonly string[] }): CtoRoleScope;
  /** The project's pending (unclaimed, unrevoked) canonical entitlement transfer: from one conversation to another. */
  pendingTransfer(projectId: string): { from: string; to: string } | null;
  /** The ledger's open items and steps of the project, or why they cannot be read. */
  ledger?(projectId: string): LedgerRead | string;
}

export interface CtoPorts {
  home: string;
  stateDir: string;
  databasePath: string;
  /** The environment the composed scripts run with. Never printed. */
  env: Readonly<Record<string, string | undefined>>;
  operator: CtoOperator;
  state: CtoStateReader;
  run: CtoExec;
  /** The same without blocking, for reads that may go a few at a time (pull requests at a switch). */
  runAsync?: (bin: string, args: readonly string[], options?: CtoExecOptions) => Promise<CtoExecResult>;
  /** The shared one-CTO process reader (`systemCtoProcessReader`): kernel argv, a table that fails closed. */
  ctoProcesses: CtoProcessReader;
  startToken(pid: number): string | null;
  /** Whether the kernel has no such pid (`kill(pid, 0)` throws ESRCH): the one proof that a process is gone. */
  kernelGone(pid: number): boolean;
  signal(pid: number, signal: "SIGTERM"): void;
  files: CtoFiles;
  /** The Buzz public key of a key file, never its contents; null when it cannot be read. */
  publicKeyOf(keyFile: string): string | null;
  now(): number;
  sleep(ms: number): Promise<void>;
  newUuid(): string;
  write(line: Record<string, unknown>): void;
  node: string;
  scripts: { provisioner: string | null };
  /** Starts this same agentctl command again in its own session, its output appended to `log`; its pid. Absent: runs inline. */
  detach?(log: string): number;
  /** The handover records (`relaunch --fresh`, `finish`). */
  handovers?: HandoverStore;
}

type Outcome = { ok: true; detail?: Record<string, unknown> } | { ok: false; reason: string; detail?: Record<string, unknown> };
export interface CtoStep {
  id: string;
  plan: string;
  /** Already in the state this step brings about: skipped. Reads only; never changes anything. */
  done?: () => boolean | Promise<boolean>;
  run: () => Outcome | Promise<Outcome>;
  /** What an applied run puts back when `done` throws, as after a `run` that failed (a start's undo). */
  undo?: () => Promise<void>;
}

const ok = (detail?: Record<string, unknown>): Outcome => ({ ok: true, ...(detail ? { detail } : {}) });
const refused = (reason: string, detail?: Record<string, unknown>): Outcome => ({ ok: false, reason, ...(detail ? { detail } : {}) });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
/** How long a conversation's transcript must be unchanged before it is treated as between turns. */
export const IDLE_SECONDS = 60;
/** How long a relaunch or retire waits for a busy CTO to come between turns before it gives up for now. */
const IDLE_WAIT_MS = 15 * 60_000;
const STOP_TIMEOUT_MS = 30_000;
/** How long a resumed canonical CTO has to claim its role from inside its own process. */
const CLAIM_WAIT_MS = 120_000;
const POLL_MS = 250;

const githubRepoOf = (identity: string): string | null => {
  const match = /^github:([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)$/.exec(identity);
  return match ? match[1]! : null;
};
const tmuxNameOf = (projectId: string): string => `acp-${Buffer.from(projectId).toString("hex")}`;
const fleetNameOf = (projectId: string): string => `acp-${projectId}`;
const keyFileOf = (ports: CtoPorts, projectId: string): string => join(ports.home, ".hermes", "bridge", "keys", `cto-${projectId}.priv`);
const bridgeFile = (ports: CtoPorts, name: string): string => join(ports.home, ".hermes", "bridge", name);
const fleetDir = (ports: CtoPorts): string => join(ports.home, ".claude", "watchers", "fleet");
const residentRequestOf = (ports: CtoPorts, projectId: string): string => join(fleetDir(ports), `${fleetNameOf(projectId)}.resident.json`);
/** Claude Code's own folder: `$CLAUDE_CONFIG_DIR` when set, else `~/.claude`. */
const claudeDirOf = (ports: CtoPorts): string => ports.env["CLAUDE_CONFIG_DIR"] || join(ports.home, ".claude");
/** Claude Code keeps a conversation's transcript in its own folder, under its cwd with every non-alphanumeric character a dash. */
const transcriptOf = (ports: CtoPorts, cwd: string, uuid: string): string =>
  join(claudeDirOf(ports), "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${uuid}.jsonl`);
const allocationString = (record: CtoRecord, field: string): string | null => {
  const value = record.resident?.allocation?.[field];
  return typeof value === "string" ? value : null;
};
const cloneOf = (record: CtoRecord): string | null =>
  allocationString(record, "clonePath") ?? record.repositories.find((r) => !r.checkoutPath.includes("/.acp-worker-checkouts/"))?.checkoutPath ?? null;

const cwdOf = (record: CtoRecord | null): string | null =>
  (record ? record.session?.workdir ?? record.lastSession?.workdir ?? cloneOf(record) : null);

/** The role's scope by the shared rule: the database's, plus the bound conversation and folder this run knows. */
const roleScopeOf = (ports: CtoPorts, projectId: string): CtoRoleScope => {
  const record = fresh(ports, projectId);
  const cwd = cwdOf(record);
  return ports.state.roleScope(projectId, { conversationIds: record?.conversation ? [record.conversation] : [], checkouts: cwd ? [cwd] : [] });
};

interface RoleProcesses { matches: CtoMatch[]; snapshot: CtoProcessSnapshot }
/**
 * The project's live CTO processes, by the one shared rule rather than a process reader or pattern of cto's own:
 * `src/cto/one-cto-per-project.ts`, with real argv, the role's whole scope and the bound process. A process table that
 * cannot be read is an error, never "nothing runs".
 */
const roleProcesses = async (ports: CtoPorts, projectId: string): Promise<RoleProcesses> => {
  const read = await snapshotCtoProcesses(ports.ctoProcesses);
  if (!read.ok) throw new Error(`${CTO_PROCESS_TABLE_UNREADABLE}: project ${projectId}: ${read.detail}`);
  return { matches: ctoProcessesFor(roleScopeOf(ports, projectId), read.snapshot), snapshot: read.snapshot };
};
const withChannel = (role: RoleProcesses, pid: number): boolean => argvCarriesChannel(role.snapshot.claude.get(pid)?.argv);

/** The one process a stop may signal, by its pid and its native start token. */
interface StopTarget { pid: number; startToken: string; tmux: string | null }
/**
 * What a stop may signal, and nothing else: the bound session's recorded os_pid while the kernel still gives it the
 * start ACP recorded, or, for a resident whose role is unbound, the one process the shared check matched. Never a
 * match over command text. Null is nothing to stop; the pre-launch check decides whether a launch is then safe.
 */
/**
 * A pid as the kernel says it is: GONE (provably: no such process, or only waiting to be reaped), ALIVE with its native
 * start token, or UNAVAILABLE (alive, or not known not to be, and its token cannot be read). An unreadable token is never
 * taken as exited.
 */
type Liveness = { state: "gone" } | { state: "alive"; token: string } | { state: "unavailable" };
// GONE is the kernel's word alone (ESRCH): a failing `ps`, whatever it printed, never makes a pid gone.
const livenessOf = async (ports: CtoPorts, pid: number): Promise<Liveness> => {
  const token = ports.startToken(pid);
  if (token !== null) return { state: "alive", token };
  return ports.kernelGone(pid) ? { state: "gone" } : { state: "unavailable" };
};

const stopTargetOf = async (ports: CtoPorts, record: CtoRecord | null, role: RoleProcesses): Promise<StopTarget | null | { refused: string }> => {
  // An ACTIVE binding: its recorded os_pid is the only thing a stop may signal, and nothing ever stands in for it.
  // #1445 — a canonical CTO with none is held to the same rule through its conversation's newest binding.
  const holder = record?.generation !== null && record?.generation !== undefined
    ? record.session
    : record?.kind === "canonical" && record.lastSession ? record.lastSession : undefined;
  if (holder !== undefined) {
    const pid = holder?.pid ?? null;
    if (!pid) return null;
    const live = await livenessOf(ports, pid);
    if (live.state === "gone") return null;
    if (live.state === "unavailable") {
      return { refused: `the bound session's os_pid ${pid} is not provably gone and its start cannot be read, so its identity cannot be confirmed; nothing was stopped or launched` };
    }
    const recorded = holder!.startedAt;
    const row = role.snapshot.rows.find((one) => one.pid === pid);
    if (recorded !== null && (recorded === live.token || (row !== undefined && row.startedAt === recorded))) {
      return { pid, startToken: live.token, tmux: role.matches.find((one) => one.pid === pid)?.tmuxSession ?? null };
    }
    // Alive with another start, or none recorded: the bound session's identity cannot be confirmed, and no other
    // process is taken in its place. Nothing is stopped and, since the one-cto and stop steps refuse, nothing launched.
    return { refused: `the bound session's os_pid ${pid} is alive with a start that is not the one ACP recorded, so its identity cannot be confirmed; nothing was stopped or launched` };
  }
  // No ACTIVE binding at all: only a resident falls back to the one process the shared check matched.
  if (record?.kind !== "resident") return null;
  if (role.matches.length > 1) return { refused: `${role.matches.length} processes are this CTO role's (${role.matches.map((one) => one.pid).join(", ")}); nothing was signalled` };
  const only = role.matches[0];
  if (!only) return null;
  const live = await livenessOf(ports, only.pid);
  if (live.state === "gone") return null;
  if (live.state === "unavailable") return { refused: `pid ${only.pid}, this CTO role's process, is not provably gone and its start cannot be read; nothing was signalled` };
  return { pid: only.pid, startToken: live.token, tmux: only.tmuxSession };
};

const tmuxExists = (ports: CtoPorts, name: string): boolean =>
  ports.run("tmux", ["has-session", "-t", `=${name}`], { timeoutMs: 5_000 }).status === 0;

interface RosterRoute { status?: string; acp_project_id?: string; peer?: { pubkey?: string; handle?: string } }
const rosterRoute = (ports: CtoPorts, room: string | null): RosterRoute | null => {
  if (!room) return null;
  const file = bridgeFile(ports, "required-mentions.json");
  if (!ports.files.exists(file)) return null;
  const roster = JSON.parse(ports.files.read(file)) as { channels?: Record<string, RosterRoute> };
  return roster.channels?.[room] ?? null;
};
const routeActive = (route: RosterRoute | null): boolean => route !== null && (route.status ?? "active") === "active";
const mapNames = (ports: CtoPorts, room: string): boolean => {
  const file = bridgeFile(ports, "channel-cto.map");
  return ports.files.exists(file) && ports.files.read(file).split("\n").some((line) => line.split(" ")[0] === room);
};

const firstLine = (text: string): string => text.split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 400) ?? "";
const lastJsonLine = (text: string): Record<string, unknown> | null => {
  for (const line of text.trim().split("\n").reverse()) {
    try { return JSON.parse(line) as Record<string, unknown>; } catch { /* not a JSON line */ }
  }
  return null;
};

const scriptEnv = (ports: CtoPorts): Record<string, string | undefined> => ({
  ...ports.env, HOME: ports.home, ACP_STATE_DIR: ports.stateDir, ACP_HOST_DATABASE_PATH: ports.databasePath,
});

/** One host provisioner operation, as the fleet watcher sends it: the resident request, versioned. */
const provision = (ports: CtoPorts, request: { allocation: unknown; packet?: unknown }, operation: string, packet: unknown = request.packet): CtoExecResult => {
  if (!ports.scripts.provisioner) return { status: null, stdout: "", stderr: "the host project provisioner script was not found (set ACP_HOST_PROJECT_PROVISIONER)" };
  return ports.run(ports.node, [ports.scripts.provisioner], {
    input: JSON.stringify({ ...request, version: 1, operation, packet }), env: scriptEnv(ports), timeoutMs: 180_000,
  });
};

const readResidentRequest = (ports: CtoPorts, projectId: string): { allocation: unknown; packet?: unknown } | null => {
  const file = residentRequestOf(ports, projectId);
  if (!ports.files.exists(file)) return null;
  return JSON.parse(ports.files.read(file)) as { allocation: unknown; packet?: unknown };
};

// ---------------------------------------------------------------------------------------------------------------
// Steps shared by the subcommands.

const fresh = (ports: CtoPorts, projectId: string): CtoRecord | null => ports.state.project(projectId);

/**
 * Between turns: no process runs the conversation, or its transcript has been unchanged for IDLE_SECONDS. With `waitMs`
 * it is asked again every few seconds until then (`--fresh`: the CTO that asked for its replacement finishes its turn).
 */
const idleStep = (ports: CtoPorts, projectId: string, waitMs = 0): CtoStep => {
  const once = async (): Promise<Outcome> => {
    const record = fresh(ports, projectId);
    const uuid = record?.conversation ?? null;
    const role = await roleProcesses(ports, projectId);
    if (!record || role.matches.length === 0) return ok({ running: false });
    const cwd = cwdOf(record);
    const mtime = cwd ? ports.files.mtimeMs(transcriptOf(ports, cwd, uuid!)) : null;
    if (mtime === null) return refused(`conversation ${uuid} is running and its transcript cannot be found, so whether it is mid-turn is unknown`);
    const quiet = Math.floor((ports.now() - mtime) / 1000);
    if (quiet < IDLE_SECONDS) return refused(`conversation ${uuid} wrote its transcript ${quiet}s ago and may be mid-turn; run this again once it has been idle for ${IDLE_SECONDS}s`);
    return ok({ running: true, quietSeconds: quiet });
  };
  return {
    id: "idle",
    plan: waitMs > 0
      ? `wait up to ${waitMs / 60_000} minutes for the CTO to be between turns: no process runs its conversation, or its transcript has not changed for ${IDLE_SECONDS}s`
      : `check the CTO is between turns: no process runs its conversation, or its transcript has not changed for ${IDLE_SECONDS}s`,
    run: async () => {
      for (const deadline = ports.now() + waitMs; ;) {
        const outcome = await once();
        if (outcome.ok || ports.now() >= deadline) return outcome;
        await ports.sleep(5_000);
      }
    },
  };
};

/**
 * SIGTERM to exactly the stop target (`stopTargetOf`: the bound session's os_pid with the start ACP recorded, or a
 * resident's one matched process), then its exit confirmed by its native start token changing. Nothing found by
 * command text is ever signalled. `keepChanneled` leaves a target that already carries the channel running (cto add
 * brings a CTO up; it does not restart one that is up). The stopped identity goes to `stopped`, which the launch's
 * pre-launch check excuses (pid and start token) and nothing else.
 */
const stopStep = (
  ports: CtoPorts, projectId: string, id = "stop", keepChanneled = false, stopped: ExpectedProcess[] = [],
): CtoStep => ({
  id,
  plan: (keepChanneled
    ? "unless the CTO already runs with the acp-buzz-channel, send SIGTERM to its bound session's process (the recorded pid, checked by its native start token), nothing else, and wait for it to exit"
    : "send SIGTERM to the CTO's bound session's process (the recorded pid, checked by its native start token; for an unbound resident, the one process the shared one-CTO check matches), nothing else, and wait for it to exit"),
  done: async () => {
    const role = await roleProcesses(ports, projectId);
    const target = await stopTargetOf(ports, fresh(ports, projectId), role);
    if (target === null) return true;
    return !("refused" in target) && keepChanneled && withChannel(role, target.pid);
  },
  run: async () => {
    const role = await roleProcesses(ports, projectId);
    const target = await stopTargetOf(ports, fresh(ports, projectId), role);
    if (target === null) return ok({ running: false });
    if ("refused" in target) return refused(target.refused);
    // Exited is proven only by the kernel: the pid gone, or a readable token that is another process's.
    const exited = async (): Promise<boolean | null> => {
      const live = await livenessOf(ports, target.pid);
      return live.state === "gone" || (live.state === "alive" && live.token !== target.startToken) ? true : live.state === "unavailable" ? null : false;
    };
    // Immediately before the signal the token is read again: only the very identity selected is signalled. A pid the
    // kernel no longer has is already stopped; a token that cannot be read, or that is another process's, refuses.
    const now = ports.startToken(target.pid);
    if (now === null && ports.kernelGone(target.pid)) return ok({ pid: target.pid, alreadyGone: true });
    if (now !== target.startToken) {
      return refused(now === null
        ? `pid ${target.pid}'s start cannot be read right before the signal, so it cannot be confirmed as the process selected; nothing was signalled or launched`
        : `pid ${target.pid} is another process than the one selected (its start changed); nothing was signalled or launched`);
    }
    try { ports.signal(target.pid, "SIGTERM"); } catch (error) {
      // Gone between the read and the signal is the outcome this step wants; anything else is reported.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    for (const deadline = ports.now() + STOP_TIMEOUT_MS; (await exited()) !== true;) {
      if (ports.now() >= deadline) {
        return refused(`pid ${target.pid} did not provably exit within ${STOP_TIMEOUT_MS / 1000}s of SIGTERM (it still runs, or its start could not be read); nothing else was signalled and nothing was launched`);
      }
      await ports.sleep(POLL_MS);
    }
    stopped.push({ pid: target.pid, startedAt: target.startToken });
    return ok({ pid: target.pid, tmux: target.tmux });
  },
});

/** The provisioner's ensure-resident: MCP entry, resident request, boot packet, fleet entry and a launch with the channel. */
const residentLaunchStep = (ports: CtoPorts, projectId: string): CtoStep => ({
  id: "launch",
  plan: "start the resident through the host provisioner's ensure-resident, the fleet watcher's launcher: it writes the resident request, boot packet and fleet entry and starts claude with the acp-buzz-channel, resuming the conversation it has a record of",
  done: async () => {
    const role = await roleProcesses(ports, projectId);
    return role.matches.some((one) => withChannel(role, one.pid));
  },
  run: async () => {
    const request = readResidentRequest(ports, projectId);
    if (!request) return refused(`${residentRequestOf(ports, projectId)} is missing: the daemon writes it when it activates this resident, so ACP has not activated it on this host`);
    // A tmux pane whose claude was just stopped is still settling for a moment; the provisioner refuses until it has.
    let answer = provision(ports, request, "ensure-resident");
    for (let i = 0; i < 20 && answer.status !== 0 && answer.stderr.includes("still settling"); i++) {
      await ports.sleep(500);
      answer = provision(ports, request, "ensure-resident");
    }
    // The fleet watcher's rule: claude's recorded exit is acknowledged, then the resident is ensured again.
    if (answer.status === recordedResidentExitStatus) {
      const reason = readHostProvisionerReason(answer.stderr, "ensure-resident");
      if (!reason) return refused(`ensure-resident refused: ${firstLine(answer.stderr)}`);
      const acknowledged = provision(ports, request, "acknowledge-resident-exit", { residentExitReason: reason });
      if (acknowledged.status !== 0) return refused(`acknowledge-resident-exit refused: ${firstLine(acknowledged.stderr)}`);
      answer = provision(ports, request, "ensure-resident");
    }
    if (answer.status !== 0) return refused(`ensure-resident refused: ${firstLine(answer.stderr) || `exit ${answer.status ?? "timeout"}`}`);
    const resident = (lastJsonLine(answer.stdout)?.["resident"] ?? null) as { pid?: number } | null;
    return ok({ pid: resident?.pid ?? null, tmux: tmuxNameOf(projectId) });
  },
});

// ---- a canonical CTO: its one long-lived conversation, resumed (#1437 R1) ------------------------------------------

/** The launcher a canonical resume writes and tmux starts; it is also the record of the tmux session it belongs in. */
const canonicalLauncherOf = (ports: CtoPorts, projectId: string): string => join(ports.stateDir, `cto-launch-${projectId}.sh`);
const runtimeNodeOf = (ports: CtoPorts): string => join(ports.stateDir, "current", "dist", "bin", "node");
const runtimeCliOf = (ports: CtoPorts): string => join(ports.stateDir, "current", "dist", "cli", "agentctl.js");
/** The acp-cto entry a canonical CTO's claude starts: the same claim, at the role's next generation, from inside it. */
const acpCtoEntryArgs = (ports: CtoPorts, projectId: string, uuid: string): string[] =>
  [runtimeCliOf(ports), "attach", "canonical-cto", "--claimed-session-id", uuid, "--project-id", projectId, "--expected-binding-generation", "auto"];
/** The options a running session was started with that its resume keeps: each takes one value. Model and effort are never kept. */
const CARRIED_OPTIONS = new Set(["--name", "--remote-control", "--messaging-socket-path", "--permission-mode"]);
const carriedOptions = (argv: readonly string[]): string[] => {
  const kept: string[] = [];
  for (let i = 1; i < argv.length - 1; i++) {
    if (CARRIED_OPTIONS.has(argv[i]!) && !argv[i + 1]!.startsWith("--")) { kept.push(argv[i]!, argv[i + 1]!); i++; }
  }
  return kept;
};
const claudeBinaryOf = (ports: CtoPorts, argv: readonly string[] | null): string | null => {
  const pinned = ports.env["ACP_CLAUDE_BINARY"] || ports.env["ACP_RESOLVED_CLAUDE_BINARY"];
  if (pinned) return pinned;
  return argv?.[0] && argv[0].startsWith("/") && basename(argv[0]) === "claude" ? argv[0] : null;
};

/**
 * The key file of the Buzz identity ACP holds for the project, never a new one: the project's own `cto-<project>.priv`,
 * or the local alias Hermes's channel-cto.map gives its room, whichever is that identity. Paths only; no key is read out.
 */
const channelOf = (ports: CtoPorts, record: CtoRecord): { keyFile: string; roomId: string } | string => {
  const room = record.room;
  if (!room || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(room) || !/^[0-9a-f]{64}$/.test(record.actorId ?? "")) {
    return "ACP holds no Buzz identity and room for this CTO to start its channel with";
  }
  const map = bridgeFile(ports, "channel-cto.map");
  const alias = ports.files.exists(map) ? ports.files.read(map).split("\n").map((line) => line.split(" ")).find(([r]) => r === room)?.[1] : undefined;
  const candidates = [keyFileOf(ports, record.projectId), ...(alias && /^[A-Za-z0-9._-]+$/.test(alias) ? [join(ports.home, ".hermes", "bridge", "keys", `${alias}.priv`)] : [])];
  const keyFile = candidates.find((file) => ports.publicKeyOf(file) === record.actorId);
  return keyFile ? { keyFile, roomId: room } : `no key file here is the Buzz identity ACP holds for this CTO (${record.actorId}): looked at ${candidates.join(", ")}`;
};

/** What a canonical launch starts: the binary, the resume and the options it keeps, and its channel's key and room. */
interface CanonicalLauncher { tmux: string; cwd: string; claude: string; keyFile: string; roomId: string; resume: string[] }
/**
 * A launch's resume with the CTO model and effort (`ctoModelArgs`) once, right after its conversation: a model or effort an
 * earlier launch, its record or a legacy launcher named is dropped, so a relaunch never keeps another one.
 */
const withCtoModel = (resume: readonly string[]): string[] => {
  const rest: string[] = [];
  for (let i = 2; i < resume.length; i++) {
    const one = resume[i]!;
    if ((one === "--model" || one === "--effort" || one === "--append-system-prompt") && i + 1 < resume.length) { i++; continue; }
    if (!one.startsWith("--model=") && !one.startsWith("--effort=")) rest.push(one);
  }
  return [...resume.slice(0, 2), ...ctoModelArgs(), ...rest];
};
/**
 * The launcher script for one launch: `launchId` is this launch's own, passed to its channel server. A launch that starts
 * a new conversation (`--session-id`, `relaunch --fresh`) also passes its start as `historyBefore`, so the Buzz messages
 * signed before it are shown to the new conversation as history.
 */
const writeCanonicalLauncher = (ports: CtoPorts, projectId: string, given: CanonicalLauncher, launchId?: string, historyBefore?: number): string[] => {
  const plan = { ...given, resume: withCtoModel(given.resume) };
  const argv = ctoCommandLine(plan.claude, {
    runtimeNode: runtimeNodeOf(ports), runtimeCli: runtimeCliOf(ports), projectId, keyFile: plan.keyFile, roomId: plan.roomId, stateDir: ports.stateDir,
    ...(launchId ? { launchId } : {}), ...(historyBefore !== undefined ? { historyBefore } : {}),
  }, plan.resume);
  ports.files.replace(canonicalLauncherOf(ports, projectId), ctoLauncherScript({
    record: plan, projectId, stateDir: ports.stateDir, cwd: plan.cwd, argv, configDir: ports.env["CLAUDE_CONFIG_DIR"] ?? "", ...(launchId ? { launchId } : {}),
  }), 0o700);
  return argv;
};
/** The launcher's recorded line, whatever version wrote it; null when there is none or it does not parse. */
const launcherRecordOf = (ports: CtoPorts, projectId: string): Record<string, unknown> | null => {
  const file = canonicalLauncherOf(ports, projectId);
  if (!ports.files.exists(file)) return null;
  const line = ports.files.read(file).split("\n").find((l) => l.startsWith("# cto-launch: "));
  try {
    const value: unknown = line ? JSON.parse(line.slice("# cto-launch: ".length)) : null;
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
};
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((one) => typeof one === "string");
/** This version's launcher record, or null: one with any of its metadata missing is regenerated, never used. */
const readCanonicalLauncher = (ports: CtoPorts, projectId: string): CanonicalLauncher | null => {
  const r = launcherRecordOf(ports, projectId);
  return r && ["tmux", "cwd", "claude", "keyFile", "roomId"].every((key) => typeof r[key] === "string") && isStrings(r["resume"])
    ? r as unknown as CanonicalLauncher : null;
};
/** What an earlier version's launcher (`{tmux, argv}`) carried: its tmux session and its full argv, for the options it kept. */
const readLegacyLauncher = (ports: CtoPorts, projectId: string): { tmux: string | null; argv: string[] } | null => {
  const r = launcherRecordOf(ports, projectId);
  return r && isStrings(r["argv"]) && r["argv"].length > 0 ? { tmux: typeof r["tmux"] === "string" ? r["tmux"] : null, argv: r["argv"] } : null;
};

/**
 * A canonical CTO restarted in the same conversation: its folder already trusted, its channel's identity and room
 * resolved, its exact claude process stopped, and `claude --resume <the role's bound conversation>` started with the
 * channel in the tmux session the old one ran in (or a new detached one), confirming only the development-channels
 * warning. Its acp-cto entry claims with `--expected-binding-generation auto`, so the conversation re-attaches as the
 * same actor and the daemon keeps its queued messages for the channel to deliver. Everything that can refuse is
 * checked before the stop.
 *
 * A resume also carries, as its first message, what the previous process left unfinished (`resumeNotice`): its subagents
 * and jobs ended with it.
 *
 * `freshTarget` (`relaunch --fresh`): its steps replace the idle check, the old process is never stopped, and the
 * conversation started is the pending transfer's new one, `claude --session-id <it>` with the handover as its first prompt
 * (`--resume` once it has a transcript), in its own tmux session with its own messaging socket, whose claim takes the
 * transfer. A start that fails is undone (`undo`), so the old conversation keeps the role as if nothing had happened.
 */
interface FreshTarget { prefix: CtoStep[]; next: () => string | null; prompt: () => string | null; undo: () => Promise<void>; moved: CtoStep }
const canonicalResumeSteps = (ports: CtoPorts, projectId: string, restart: boolean, freshTarget?: FreshTarget): CtoStep[] => {
  const planned = fresh(ports, projectId);
  const wanted = (record: CtoRecord | null): string | null => (freshTarget ? freshTarget.next() : record?.conversation ?? null);
  const uuid = wanted(planned) ?? (freshTarget ? "<the new conversation>" : null);
  const cwd = planned ? cwdOf(planned) : null;
  const launcher = canonicalLauncherOf(ports, projectId);
  type McpEntry = { command?: string; args?: string[] };
  /**
   * The folders whose entry Claude Code may use for `folder`, by realpath: its own and, in a git repository, the repository's root,
   * where Claude Code keeps the local settings of every folder in it; a linked worktree's are kept with its main checkout, which its
   * .git file's gitdir and that dir's commondir lead to. The last is the one `claude mcp add --scope local` writes.
   */
  const keysOf = (folder: string): string[] => {
    const real = ports.files.real?.(folder)?.path ?? folder;
    for (let at = real; ; at = dirname(at)) {
      if (ports.files.exists(join(at, ".git"))) {
        let main: string | null = null;
        try {
          const gitdir = /^gitdir: (.+)$/m.exec(ports.files.read(join(at, ".git")))?.[1]?.trim();
          const common = gitdir ? resolve(at, gitdir, ports.files.read(join(resolve(at, gitdir), "commondir")).trim()) : null;
          main = common !== null && basename(common) === ".git" ? dirname(common) : null;
        } catch { /* .git is a directory, or its gitdir has no commondir: the folder holding it is the root */ }
        return [...new Set([real, at, ...(main !== null ? [ports.files.real?.(main)?.path ?? main] : [])])];
      }
      if (dirname(at) === at) return [real];
    }
  };
  /** The acp-cto entry under each of those folders, in `$CLAUDE_CONFIG_DIR/.claude.json` when set, else `~/.claude.json`. */
  const entriesAt = (folder: string): Array<{ key: string; entry: McpEntry | undefined }> => {
    const dir = ports.env["CLAUDE_CONFIG_DIR"] ?? "";
    const config = join(dir === "" ? ports.home : dir, ".claude.json");
    let projects: Record<string, { mcpServers?: Record<string, McpEntry> }> | undefined;
    if (ports.files.exists(config)) {
      try { projects = (JSON.parse(ports.files.read(config)) as { projects?: Record<string, { mcpServers?: Record<string, McpEntry> }> }).projects; } catch { projects = undefined; }
    }
    return keysOf(folder).map((key) => ({ key, entry: projects?.[key]?.mcpServers?.["acp-cto"] }));
  };
  const bound = (): { record: CtoRecord; uuid: string; cwd: string } | string => {
    const record = fresh(ports, projectId);
    const conversation = wanted(record);
    if (!record || conversation === null || !UUID.test(conversation)) {
      return freshTarget ? "no pending transfer names the new conversation" : "the role has no bound conversation to resume";
    }
    const folder = cwdOf(record);
    return folder ? { record, uuid: conversation ?? "", cwd: folder } : "the CTO's working directory is not recorded";
  };
  // The process this run stopped: the only one the pre-launch check excuses.
  const stopped: ExpectedProcess[] = [];
  /** --fresh: a live process of the role already running the new conversation (an earlier attempt started it). */
  const namesNext = (role: RoleProcesses, pid: number): boolean => {
    const next = freshTarget?.next() ?? null;
    return next !== null && (role.snapshot.claude.get(pid)?.argv ?? []).includes(next);
  };
  /** A new conversation starts with --session-id and the handoff; once its transcript exists it is only ever resumed. */
  const modeOf = (at: { cwd: string; uuid: string }): "--session-id" | "--resume" =>
    (freshTarget && !ports.files.exists(transcriptOf(ports, at.cwd, at.uuid)) ? "--session-id" : "--resume");
  const steps: CtoStep[] = [{
    id: "trust",
    plan: `register ${cwd ?? "the CTO's folder"} as trusted in Claude Code's config if it is not, as claude-trust-dir.sh does, so no trust dialog waits for a key`,
    done: () => {
      const at = bound();
      return typeof at !== "string" && launchFolderTrust(at.cwd, { home: ports.home, env: ports.env }).trusted;
    },
    run: async () => {
      const at = bound();
      if (typeof at === "string") return refused(at);
      const trust = trustLaunchFolder(at.cwd, { home: ports.home, env: ports.env });
      if (!trust.trusted) return refused(`${at.cwd} cannot be registered as trusted (${trust.reason}); nothing was stopped`);
      return ok({ folder: trust.folder });
    },
  }, {
    id: "channel",
    plan: "resolve the Buzz identity's key file and the room ACP holds for this CTO, for its channel",
    run: () => {
      const at = bound();
      if (typeof at === "string") return refused(at);
      const channel = channelOf(ports, at.record);
      return typeof channel === "string" ? refused(`${channel}; nothing was stopped`) : ok(channel);
    },
  }, {
    id: "one-cto",
    plan: "check with the shared one-CTO rule (the role's whole scope, real argv) that no process of the role runs but the bound session's own, which the stop replaces",
    run: async () => {
      const role = await roleProcesses(ports, projectId);
      const target = await stopTargetOf(ports, fresh(ports, projectId), role);
      if (target !== null && "refused" in target) return refused(target.refused);
      const excused = [...(target ? [{ pid: target.pid, startedAt: target.startToken }] : []),
        ...role.matches.filter((one) => namesNext(role, one.pid)).flatMap((one) => {
          const at = ports.startToken(one.pid);
          return at === null ? [] : [{ pid: one.pid, startedAt: at }];
        })];
      const one = await assertNoOtherCtoProcess(roleScopeOf(ports, projectId), ports.ctoProcesses, excused);
      return one.ok ? ok(target ? { replaces: target.pid } : {}) : refused(`${one.message}; nothing was written, stopped or started`);
    },
  }, {
    id: "launcher",
    plan: freshTarget
      ? `write ${launcher}: claude --session-id ${uuid} with the handover as its first prompt, the channel and the CTO model and effort, keeping the running session's name, remote-control name and permission mode, with a messaging socket of its own, to be started in a tmux session of its own`
      : `write ${launcher}: claude --resume ${uuid ?? "<the bound conversation>"} with the channel and the CTO model and effort, keeping the running session's name, remote-control name, messaging socket and permission mode, to be started in its tmux session; its first message names what the previous process left unfinished`,
    // A launcher an earlier run wrote is kept once nothing runs the conversation: it holds what the stopped session carried.
    done: async () => {
      const record = fresh(ports, projectId);
      const role = await roleProcesses(ports, projectId);
      const launcherNow = readCanonicalLauncher(ports, projectId);
      const written = launcherNow?.resume;
      const at = bound();
      // The launcher cds to the folder it recorded: one written for another folder is not the one to start.
      const sameFolder = typeof at === "string" || launcherNow?.cwd === at.cwd;
      const mode = typeof at === "string" ? "--resume" : modeOf(at);
      return role.matches.length === 0 && sameFolder && written?.[0] === mode && written.includes(wanted(record) ?? "\0");
    },
    run: async () => {
      const at = bound();
      if (typeof at === "string") return refused(at);
      if (!UUID.test(at.uuid)) return refused("the conversation to start is not known; nothing was written");
      const channel = channelOf(ports, at.record);
      if (typeof channel === "string") return refused(channel);
      const role = await roleProcesses(ports, projectId);
      const target = await stopTargetOf(ports, at.record, role);
      if (target !== null && "refused" in target) return refused(target.refused);
      // What the bound session was started with, from its kernel argv; nothing is read from command text.
      const argv = target ? role.snapshot.claude.get(target.pid)?.argv ?? null : null;
      if (target && argv === null) return refused(`pid ${target.pid}'s argv cannot be read, so what its session was started with is unknown; nothing was written`);
      const earlier = readCanonicalLauncher(ports, projectId);
      const legacy = earlier ? null : readLegacyLauncher(ports, projectId);
      const claude = claudeBinaryOf(ports, argv ?? (earlier ? [earlier.claude] : legacy?.argv ?? null));
      if (!claude) return refused("the claude binary is not known: set ACP_CLAUDE_BINARY (agentcpd's launcher pins ACP_RESOLVED_CLAUDE_BINARY)");
      let kept = argv ? carriedOptions(argv) : earlier ? carriedOptions([earlier.claude, ...earlier.resume]) : legacy ? carriedOptions(legacy.argv) : [];
      // Two processes cannot serve one messaging socket: the new conversation gets its own, and the old keeps its address.
      if (freshTarget) kept = [...withoutOption(kept, "--messaging-socket-path"), "--messaging-socket-path", freshSocketOf(ports.stateDir, projectId, at.uuid)];
      const perm = kept.includes("--permission-mode") ? [] : ["--permission-mode", "bypassPermissions"];
      const mode = modeOf(at);
      // A resume's notice is put in place by the launch, never here: a run that stops nothing must not replace the running one's.
      // Written now under its own name, a notice that cannot be written stops this run before anything is stopped.
      const unwritable = mode === "--resume" ? stageResumeNotice(ports, projectId, at) : null;
      if (unwritable !== null) return refused(unwritable);
      const prompt = mode === "--session-id" ? freshTarget?.prompt() ?? null : null;
      if (mode === "--session-id" && prompt === null) return refused("the new conversation's first prompt cannot be read; nothing was written");
      const resume = [mode, at.uuid, ...kept, ...perm, ...(prompt === null ? [] : [prompt])];
      const tmux = freshTarget ? freshTmuxOf(projectId, at.uuid) : target?.tmux ?? earlier?.tmux ?? legacy?.tmux ?? `cto-${projectId}`;
      // The launch writes its own id into this script before tmux starts it; this one is the plan a rerun starts from.
      writeCanonicalLauncher(ports, projectId, { tmux, cwd: at.cwd, claude, keyFile: channel.keyFile, roomId: channel.roomId, resume });
      return ok({ launcher, tmux });
    },
  }, {
    id: "mcp",
    plan: `point the project's local acp-cto entry at conversation ${uuid ?? "<the bound conversation>"} with --expected-binding-generation auto, so the started claude makes the claim itself`,
    done: async () => {
      const at = bound();
      if (typeof at === "string") return false;
      const entry = entriesAt(at.cwd).at(-1)?.entry;
      return entry?.command === runtimeNodeOf(ports) && JSON.stringify(entry.args ?? []) === JSON.stringify(acpCtoEntryArgs(ports, projectId, at.uuid));
    },
    run: async () => {
      const at = bound();
      if (typeof at === "string") return refused(at);
      if (!UUID.test(at.uuid)) return refused("the conversation to start is not known; nothing was changed");
      const earlier = readCanonicalLauncher(ports, projectId);
      const claude = claudeBinaryOf(ports, earlier ? [earlier.claude] : readLegacyLauncher(ports, projectId)?.argv ?? null);
      if (!claude) return refused("the claude binary is not known: set ACP_CLAUDE_BINARY");
      // Absent is fine; the add below is what has to succeed.
      ports.run(claude, ["mcp", "remove", "--scope", "local", "acp-cto"], { cwd: at.cwd, timeoutMs: 30_000 });
      const added = ports.run(claude, ["mcp", "add", "--scope", "local", "acp-cto", "--", runtimeNodeOf(ports), ...acpCtoEntryArgs(ports, projectId, at.uuid)], { cwd: at.cwd, timeoutMs: 30_000 });
      if (added.status !== 0) return refused(`claude mcp add acp-cto failed: ${firstLine(added.stderr)}`);
      return ok();
    },
  }, ...(freshTarget ? [] : [stopStep(ports, projectId, "stop", !restart, stopped)]), {
    id: "launch",
    plan: freshTarget
      ? `check with the shared one-CTO rule that no process of the role runs but the finishing one, then start ${launcher} in its own tmux session beside it and confirm the acp-buzz-channel came up, pressing nothing but its development-channels warning; a start that fails is undone`
      : `check with the shared one-CTO rule that no process of the role runs but the one this run stopped, then start ${launcher} in tmux and confirm the acp-buzz-channel came up, pressing nothing but its development-channels warning`,
    done: async () => {
      const role = await roleProcesses(ports, projectId);
      return role.matches.some((one) => withChannel(role, one.pid) && (!freshTarget || namesNext(role, one.pid)));
    },
    run: async () => {
      const planned = readCanonicalLauncher(ports, projectId);
      if (!planned) return refused(`${launcher} is missing or unreadable; run this again to write it`);
      // The one definition of running, asked with the role's whole scope; only the process this run stopped is excused.
      const one = await assertNoOtherCtoProcess(roleScopeOf(ports, projectId), ports.ctoProcesses, stopped);
      if (!one.ok) return refused(`${one.message}; nothing was started`);
      // This launch's own id, in the script tmux is about to start and so in its channel server's every receipt.
      const launchId = ports.newUuid();
      const historyBefore = planned.resume[0] === "--session-id" ? Math.floor(ports.now() / 1000) : undefined;
      // A resume's first message is written only now, with no process left on the conversation and this one about to start.
      const kept = planned.resume.filter((arg, at) => at < 2 || !isResumeNotice(arg));
      const notice = planned.resume[0] === "--resume" ? resumePrompt(ports, projectId, { cwd: planned.cwd, uuid: planned.resume[1] ?? "" }) : null;
      const argv = writeCanonicalLauncher(ports, projectId, { ...planned, resume: notice === null ? kept : [...kept, notice] }, launchId, historyBefore);
      const tmuxRun = (args: string[]): CtoExecResult => ports.run("tmux", args, { timeoutMs: 10_000 });
      const inSession = !freshTarget && tmuxExists(ports, planned.tmux);
      const started = inSession
        ? tmuxRun(["new-window", "-d", "-P", "-F", "#{pane_id}", "-t", `=${planned.tmux}:`, launcher])
        : tmuxRun(["new-session", "-d", "-s", planned.tmux, "-P", "-F", "#{pane_id}", launcher]);
      const pane = started.stdout.trim();
      if (started.status !== 0 || !/^%\d+$/.test(pane)) return refused(`tmux could not start ${launcher} in ${planned.tmux}: ${firstLine(started.stderr)}`);
      const run = (bin: string, args: string[]): string => {
        const answer = ports.run(bin, args, { timeoutMs: 10_000 });
        if (answer.status !== 0) throw new Error(firstLine(answer.stderr) || `${bin} exited ${answer.status ?? "on timeout"}`);
        return answer.stdout;
      };
      // A backlog flood can scroll the registered line away; a receipt carrying this launch's id proves it too, and nothing older does.
      const registered = channelEmittedBy(ports.stateDir, projectId, launchId, (path) => ports.files.read(path));
      // Immediately before the one keystroke (after the pane reads awaited), a lost hold or a changed role presses nothing.
      const startup = await confirmChannelStartup(tmuxChannelDriver({ tmux: "tmux", target: pane, startCommand: launcher, run, registered }));
      if (!startup.ok) {
        if (freshTarget) {
          return refused(`the new conversation's channel did not come up in tmux ${planned.tmux} (${startup.failure}, screen ${startup.screen}); its session was closed and the old conversation keeps the role`, { tmux: planned.tmux, pane });
        }
        return refused(`the resumed conversation was started in tmux ${planned.tmux} (${pane}) and its channel did not come up (${startup.failure}, screen ${startup.screen}); it was left running there`, { tmux: planned.tmux, pane });
      }
      return ok({ argv, tmux: planned.tmux, pane, launchId, confirmed: startup.confirmed });
    },
  }, claimedStep(ports, projectId,
    `wait for the started claude to claim the PRIMARY_CTO role as conversation ${uuid ?? "<the bound conversation>"} (generation auto)`,
    freshTarget?.next, Boolean(freshTarget))];
  if (!freshTarget) return [idleStep(ports, projectId, IDLE_WAIT_MS), ...steps];
  // A replacement whose start fails at any step is undone: the old conversation keeps the role, nothing changed for it.
  const undone = steps.map((one): CtoStep => ({ ...one, undo: freshTarget.undo, run: async () => {
    let outcome: Outcome;
    try { outcome = await one.run(); } catch (error) { await freshTarget.undo().catch(() => undefined); throw error; }
    if (!outcome.ok) await freshTarget.undo();
    return outcome;
  } }));
  return [...freshTarget.prefix, ...undone, freshTarget.moved];
};

/** The role is held, by `conversation` when one is asked for, in a process the kernel still knows by its recorded start, with the channel. */
const holdsRole = async (ports: CtoPorts, record: CtoRecord | null, conversation?: string | null): Promise<boolean> => {
  if (conversation !== undefined && (conversation === null || record?.conversation !== conversation)) return false;
  const pid = record?.generation !== null ? record?.session?.pid ?? null : null;
  if (!pid || ports.startToken(pid) === null || ports.startToken(pid) !== record!.session!.startedAt) return false;
  return argvCarriesChannel(await ports.ctoProcesses.argv(pid));
};
const claimedStep = (ports: CtoPorts, projectId: string, plan: string, conversation?: () => string | null, undoable = false): CtoStep => ({
  id: "claimed",
  plan,
  done: () => holdsRole(ports, fresh(ports, projectId), conversation?.()),
  run: async () => {
    for (const deadline = ports.now() + CLAIM_WAIT_MS; ;) {
      const record = fresh(ports, projectId);
      if (await holdsRole(ports, record, conversation?.())) return ok({ conversation: record!.conversation, generation: record!.generation, pid: record!.session!.pid });
      if (ports.now() >= deadline) {
        // A replacement that never took the role is undone, unless the role reached it after all.
        if (undoable) return refused(`the new conversation has not claimed the role within ${CLAIM_WAIT_MS / 1000}s; it is stopped and the old conversation keeps the role`);
        return refused(`the started conversation has not claimed the role within ${CLAIM_WAIT_MS / 1000}s; it was left running`);
      }
      await ports.sleep(2_000);
    }
  },
});

/** The roster routes the project's room to this project and Buzz identity, and is active. */
const rosterStep = (ports: CtoPorts, projectId: string): CtoStep => ({
  id: "roster",
  plan: "bind the project's room in the Hermes roster (required-mentions.json) to this project and its Buzz identity, through the provisioner's ensure-routing",
  done: () => {
    const record = fresh(ports, projectId);
    const route = rosterRoute(ports, record?.room ?? null);
    return routeActive(route) && route!.acp_project_id === projectId && route!.peer?.pubkey === record?.actorId;
  },
  run: () => {
    const record = fresh(ports, projectId);
    if (record?.kind !== "resident" || !record.resident?.allocation) {
      return refused("only a resident's allocation names everything ensure-routing writes; a canonical CTO's roster entry is bound with its own launcher");
    }
    const answer = provision(ports, { allocation: record.resident.allocation }, "ensure-routing", null);
    if (answer.status !== 0) return refused(`ensure-routing refused: ${firstLine(answer.stderr)}`);
    return ok();
  },
});

/** Hermes rebuilds channel-cto.map from the roster with its own script; this never writes the map itself. */
const channelMapStep = (ports: CtoPorts, projectId: string, wantRouted: boolean): CtoStep => ({
  id: "channel-map",
  plan: `rebuild ~/.hermes/bridge/channel-cto.map from the roster with buzz-identity-map.sh, so it ${wantRouted ? "names" : "no longer names"} the project's room`,
  done: () => {
    const room = fresh(ports, projectId)?.room ?? null;
    return room === null ? !wantRouted : mapNames(ports, room) === wantRouted;
  },
  run: () => {
    const answer = ports.run(bridgeFile(ports, "buzz-identity-map.sh"), [], { env: { ...ports.env, HOME: ports.home }, timeoutMs: 30_000 });
    if (answer.status !== 0) return refused(`buzz-identity-map.sh refused: ${firstLine(answer.stderr)}`);
    const room = fresh(ports, projectId)?.room ?? null;
    if (room !== null && mapNames(ports, room) !== wantRouted) return refused(`channel-cto.map was rebuilt and still ${wantRouted ? "does not name" : "names"} room ${room}: the roster ${wantRouted ? "does not route" : "still routes"} it`);
    return ok();
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Subcommands.

/**
 * Whether a claude was started with the channel and its channel server, its own child, is still running. Claude Code
 * does not start a dead one again, so a session that has only the launch flag receives nothing. The server is a program
 * whose first argument is the channel script: a shell command of the session that only names that path is not one.
 */
const channelRuns = (snapshot: CtoProcessSnapshot, pid: number): boolean =>
  argvCarriesChannel(snapshot.claude.get(pid)?.argv) &&
  snapshot.rows.some((row) => row.ppid === pid && /^\S+\s+\S*\/buzz-channel\.js(\s|$)/.test(row.command));

const listCtos = async (ports: CtoPorts): Promise<number> => {
  const read = await snapshotCtoProcesses(ports.ctoProcesses);
  if (!read.ok) { ports.write({ refused: `${CTO_PROCESS_TABLE_UNREADABLE}: ${read.detail}` }); return 1; }
  const rows = ports.state.projects().filter((r) => r.kind !== "none" || r.generation !== null).map((record) => {
    const cwd = cwdOf(record);
    const scope = ports.state.roleScope(record.projectId, { conversationIds: record.conversation ? [record.conversation] : [], checkouts: cwd ? [cwd] : [] });
    const live = ctoProcessesFor(scope, read.snapshot);
    const route = rosterRoute(ports, record.room);
    return {
      project: record.projectId,
      name: record.name,
      kind: record.kind,
      generation: record.generation,
      conversation: record.conversation,
      session: live.length === 0 ? null : live.map((one) => ({ pid: one.pid, tmux: one.tmuxSession, channel: channelRuns(read.snapshot, one.pid), matchedBy: one.matchedBy })),
      queuedMessages: ports.state.queuedMessages?.(record.projectId) ?? [],
      // Conversations the role moved away from that still finish what they started (not counted as this CTO's session).
      finishing: (ports.handovers?.unfinished(record.projectId) ?? []).map((one) => ({ conversation: one.conversation, pid: one.pid, tmux: one.tmux, movedAt: one.movedAt ?? null })),
      room: record.room,
      roomRouted: routeActive(route) && route!.acp_project_id === record.projectId,
      lastBuzzAt: record.lastBuzzAt,
    };
  });
  ports.write({ ctos: rows });
  return 0;
};

const addPlan = (ports: CtoPorts, projectId: string, options: { repo: string | null; canonical: boolean }): CtoStep[] => {
  const steps: CtoStep[] = [{
    id: "project",
    plan: options.repo
      ? `register project ${projectId} with ACP (agentctl project register), cloning ${options.repo} into ~/projects/${options.repo.split("/")[1]} first if it is not there`
      : `confirm project ${projectId} is registered with ACP`,
    done: () => fresh(ports, projectId) !== null,
    run: async () => {
      if (!options.repo) return refused(`project ${projectId} is not registered; pass --repo <owner/name> to register it`);
      const checkout = join(ports.home, "projects", options.repo.split("/")[1]!);
      if (!ports.files.exists(checkout)) {
        const cloned = ports.run("gh", ["repo", "clone", options.repo, checkout], { timeoutMs: 300_000 });
        if (cloned.status !== 0) return refused(`gh repo clone ${options.repo} failed: ${firstLine(cloned.stderr)}`);
      }
      // A fresh key per attempt: the client's default key is derived from the parameters, so the daemon would replay a
      // refusal it once gave (a transient one included) to every rerun. Whether it is already done is read from the state.
      const registered = await ports.operator.request("project.register", { name: projectId, checkoutPath: checkout, projectId }, `cto:${ports.newUuid()}`);
      return registered.allowed ? ok({ checkout }) : refused(`project register refused: ${registered.message}`, { reasonCode: registered.reasonCode });
    },
  }, {
    id: "identity",
    plan: options.canonical
      ? "confirm ACP holds a canonical entitlement for the project: its conversation, Buzz identity and room"
      : "confirm ACP holds a resident allocation for the project: its conversation, Buzz identity and room",
    done: () => {
      const record = fresh(ports, projectId);
      return Boolean(record && record.actorId && record.room && record.conversation && (options.canonical ? record.kind !== "none" : record.kind === "resident"));
    },
    run: () => {
      const record = fresh(ports, projectId);
      if (options.canonical && record && record.kind !== "none" && !record.conversation) {
        return refused("this canonical CTO has no conversation yet: cto add only resumes an existing conversation, and starting a first one is out of scope here");
      }
      return refused(options.canonical
        ? "ACP holds no canonical entitlement for this project: a canonical CTO's conversation, Buzz identity and room are granted from ACP_CANONICAL_SESSIONS_JSON at daemon start"
        : "ACP holds no resident allocation for this project: a resident CTO's conversation, Buzz identity and room are allocated by its repo-factory bootstrap; pass --canonical for a canonical CTO");
    },
  }, {
    id: "buzz-key",
    plan: `confirm ~/.hermes/bridge/keys/cto-${projectId}.priv is the Buzz identity ACP holds for the project`,
    done: () => {
      const record = fresh(ports, projectId);
      return Boolean(record?.actorId) && ports.publicKeyOf(keyFileOf(ports, projectId)) === record!.actorId;
    },
    run: () => {
      const record = fresh(ports, projectId);
      const key = ports.publicKeyOf(keyFileOf(ports, projectId));
      return refused(key === null
        ? `the CTO key ${keyFileOf(ports, projectId)} is missing or unreadable; a new key would not be the identity ACP holds (${record?.actorId ?? "none"}): put that identity's key back (a retired one is under ${join(ports.stateDir, "retired-buzz-identities")})`
        : `the CTO key ${keyFileOf(ports, projectId)} is identity ${key}, not ${record?.actorId ?? "none"}, which ACP holds for the project`);
    },
  }, rosterStep(ports, projectId), channelMapStep(ports, projectId, true)];
  if (options.canonical) steps.push(...canonicalResumeSteps(ports, projectId, false));
  else steps.push(residentLaunchStep(ports, projectId));
  return steps;
};

const relaunchPlan = (ports: CtoPorts, record: CtoRecord): CtoStep[] => {
  const projectId = record.projectId;
  // The resident path stays as it is until #1447 replaces it.
  if (record.kind === "resident") return [idleStep(ports, projectId, IDLE_WAIT_MS), stopStep(ports, projectId), residentLaunchStep(ports, projectId)];
  return canonicalResumeSteps(ports, projectId, true);
};

// ---- relaunch --fresh: two conversations overlap (docs/prd/FLOW_ENGINE_PRD.md §9.2) ---------------------------------

/** Where one old conversation's handover lives: the handover itself, the first prompt, the handoff read, the scratchpad copy. */
export const handoverFolderOf = (stateDir: string, conversation: string): string => join(stateDir, "handover", conversation);
const firstPromptOf = firstPromptFileOf;
/** A replacing conversation's own tmux session, beside the old one's. */
const freshTmuxOf = (projectId: string, conversation: string): string => `cto-${projectId}-${conversation.slice(0, 8)}`;
/** What a resident's old tmux session is renamed to, so its own name is free for the new conversation. */
const finishingTmuxOf = (conversation: string): string => `finishing-${conversation}`;
const withoutOption = (options: readonly string[], name: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i < options.length; i++) {
    if (options[i] === name) { i++; continue; }
    out.push(options[i]!);
  }
  return out;
};
const optionOf = (argv: readonly string[] | null | undefined, name: string): string | null => {
  const at = argv?.indexOf(name) ?? -1;
  return at >= 0 && argv![at + 1] !== undefined && !argv![at + 1]!.startsWith("--") ? argv![at + 1]! : null;
};
const RESUME_NOTICE = "ACP handover: this conversation was resumed";
const isResumeNotice = (arg: string): boolean => arg.startsWith(RESUME_NOTICE);
/** Where a start's notice is written before it is put in place, so the running process's own stays as it is until then. */
const stagedNoticeOf = (stateDir: string, uuid: string): string => `${resumeNoticeFileOf(stateDir, uuid)}.next`;
/** Before the stop: the notice written under its own name; why it cannot be, or null. */
const stageResumeNotice = (ports: CtoPorts, projectId: string, at: { cwd: string; uuid: string }): string | null => {
  if (!UUID.test(at.uuid)) return null;
  const staged = stagedNoticeOf(ports.stateDir, at.uuid);
  try {
    ports.files.replace(staged, resumeNotice(transcriptOf(ports, at.cwd, at.uuid), projectId) ?? "", 0o600);
    return null;
  } catch (error) {
    return `the resume notice cannot be written at ${staged} (${error instanceof Error ? error.message : String(error)}); nothing was stopped`;
  }
};
/**
 * A resume's first message: what the previous process of the conversation left unfinished, written to a 0600 file the
 * message names (the command line never carries it), under its own name first and then moved into place; null when nothing.
 */
const resumePrompt = (ports: CtoPorts, projectId: string, at: { cwd: string; uuid: string }): string | null => {
  if (!UUID.test(at.uuid)) return null;
  const notice = resumeNotice(transcriptOf(ports, at.cwd, at.uuid), projectId);
  if (notice === null) return null;
  const file = resumeNoticeFileOf(ports.stateDir, at.uuid);
  const staged = stagedNoticeOf(ports.stateDir, at.uuid);
  ports.files.replace(staged, notice, 0o600);
  ports.files.move(staged, file);
  return resumeNoticePrompt(file);
};
/** Claude Code's tmp folder for a conversation: `<tmp>/claude-<uid>/<folder with dashes>/<conversation>`. */
const sessionTmpOf = (ports: CtoPorts, cwd: string, conversation: string): string =>
  join(ports.env["ACP_CLAUDE_TMP_ROOT"] || (process.platform === "darwin" ? "/private/tmp" : "/tmp"), `claude-${process.getuid?.() ?? 0}`,
    cwd.replace(/[^A-Za-z0-9]/g, "-"), conversation);

/** The tmux pane a process runs in, by its ancestry: `%N`, or null. */
const paneOf = (ports: CtoPorts, pid: number, snapshot: CtoProcessSnapshot): string | null => {
  const listed = ports.run("tmux", ["list-panes", "-a", "-F", "#{pane_pid} #{pane_id}"], { timeoutMs: 5_000 });
  if (listed.status !== 0) return null;
  const panes = new Map(listed.stdout.split("\n").flatMap((line) => {
    const m = /^(\d+) (%\d+)$/.exec(line.trim());
    return m ? [[Number(m[1]), m[2]!] as const] : [];
  }));
  const parent = new Map(snapshot.rows.map((row) => [row.pid, row.ppid]));
  for (let at: number | undefined = pid, hops = 0; at !== undefined && hops < 64; hops++, at = parent.get(at)) {
    const pane = panes.get(at);
    if (pane) return pane;
  }
  return null;
};

/** A process's start in ms, from its `ps` start time; null when it cannot be read. */
const startedMsOf = (snapshot: CtoProcessSnapshot, pid: number): number | null => {
  const at = Date.parse(snapshot.rows.find((row) => row.pid === pid)?.startedAt ?? "");
  return Number.isFinite(at) ? at : null;
};

/**
 * `relaunch --fresh`: the CTO's conversation replaced by a new one while the old one runs on (§9.2 A). The daemon records a
 * pending transfer of the role to a new id (v57); the old conversation is recorded as finishing (`cto_handovers`), with
 * its process, tmux, transcript and the jobs open now, and the new one's first prompt is put together whole
 * (`buildHandover`, `handoverPrompt`). The new conversation starts beside the old in its own tmux session and messaging
 * socket, and its claim takes the role and the live runs; that moment the old channel stops showing anything. Nothing waits
 * for the old conversation's jobs and nothing stops it: the daemon follows it (`src/cto/handover-follow.ts`). A start
 * that fails is undone: the new session closed, the record removed, a resident's request, manifest line and tmux name
 * put back, and the old conversation keeps the role. Running it again continues with the same pending transfer.
 */
const freshPlan = (ports: CtoPorts, record: CtoRecord): CtoStep[] => {
  const projectId = record.projectId;
  const old = record.conversation!;
  const handovers = ports.handovers;
  const handoffFile = ctoHandoffFile(ports.home, projectId);
  const folder = handoverFolderOf(ports.stateDir, old);
  // This start's request: the pending transfer from `old` it found (else the one an earlier run recorded) or the one it made.
  // Read once and kept, so a transfer the operator asks for meanwhile is never taken for it, nor undone with it.
  let next: string | null = null;
  const nextOf = (): string | null => {
    if (next !== null) return next;
    const pending = ports.state.pendingTransfer(projectId);
    next = pending?.from === old ? pending.to : handovers?.get(old)?.next ?? null;
    return next;
  };
  const cwd = cwdOf(record);
  const transcript = cwd ? transcriptOf(ports, cwd, old) : null;
  const tmuxName = tmuxNameOf(projectId);
  const resident = record.kind === "resident";
  const requestFile = residentRequestOf(ports, projectId);
  const manifest = join(fleetDir(ports), "manifest.tsv");
  const pointsAt = (conversation: string, line: string): string => {
    const fields = line.split("\t");
    return fields[0] === fleetNameOf(projectId) && fields.length >= 5 ? [...fields.slice(0, 4), conversation, ...fields.slice(5)].join("\t") : line;
  };
  const pointRequestAt = (conversation: string): void => {
    const request = readResidentRequest(ports, projectId);
    if (request && typeof request.allocation === "object" && request.allocation !== null) {
      ports.files.replace(requestFile, JSON.stringify({ ...request, allocation: { ...request.allocation, sessionUuid: conversation } }));
    }
    if (ports.files.exists(manifest)) ports.files.replace(manifest, ports.files.read(manifest).split("\n").map((line) => pointsAt(conversation, line)).join("\n"));
  };
  /** Where this start moved the handoff to, once it did. */
  let handoffAside: string | null = null;
  /**
   * The handoffs a start of this switch moved aside, oldest first: this run's, and one an earlier run left there when it was
   * cut off before it could put it back. None was used by a finished switch: that one took the role from `old`.
   */
  const asideCopies = (): string[] => [...new Set([...(ports.files.list?.(folder) ?? []).filter((name) => /^handoff-\d+\.md$/.test(name)).map((name) => join(folder, name)),
    ...(handoffAside === null ? [] : [handoffAside])])].filter((path) => ports.files.exists(path))
    .sort((a, b) => Number(/(\d+)\.md$/.exec(a)?.[1]) - Number(/(\d+)\.md$/.exec(b)?.[1]));
  // The launcher the old conversation was started from, as it is before this start writes the new one's: put back by the
  // undo, so the old CTO's own end is read against its own launch and not taken for a crash of the one that failed.
  const launcherPath = canonicalLauncherOf(ports, projectId);
  const launcherBefore = !resident && ports.files.exists(launcherPath) ? ports.files.read(launcherPath) : null;
  /** A start that failed, undone: nothing has changed for the old conversation, unless the role reached the new one after all. */
  const undo = async (): Promise<void> => {
    // Only this start's own request, never one read again now.
    const to = next;
    if (to !== null && fresh(ports, projectId)?.conversation === to) return;
    // Each part on its own: one that throws (tmux gone, say) does not keep the others from being undone.
    const part = async (what: () => unknown): Promise<void> => { try { await what(); } catch { /* the next part still runs */ } };
    if (to !== null) {
      await part(async () => {
        // Only the new conversation's own processes are stopped: one naming its id, never the old one.
        const role = await roleProcesses(ports, projectId).catch(() => null);
        for (const one of role?.matches ?? []) {
          if (!(role!.snapshot.claude.get(one.pid)?.conversationIds ?? []).includes(to)) continue;
          const token = ports.startToken(one.pid);
          if (token !== null) { try { ports.signal(one.pid, "SIGTERM"); } catch { /* gone */ } }
        }
      });
      await part(() => {
        const session = resident ? tmuxName : freshTmuxOf(projectId, to);
        if (tmuxExists(ports, session) && (!resident || tmuxExists(ports, finishingTmuxOf(old)))) ports.run("tmux", ["kill-session", "-t", `=${session}`], { timeoutMs: 5_000 });
      });
    }
    if (resident) {
      await part(() => {
        if (!tmuxExists(ports, tmuxName) && tmuxExists(ports, finishingTmuxOf(old))) ports.run("tmux", ["rename-session", "-t", `=${finishingTmuxOf(old)}`, tmuxName], { timeoutMs: 5_000 });
      });
      await part(() => pointRequestAt(old));
    }
    // The pending transfer is withdrawn: left, it reads as a switch under way, and a death of the old CTO meanwhile would
    // not be answered by a restart.
    await part(async () => {
      if (to === null || ports.state.pendingTransfer(projectId)?.to !== to) return;
      const cancelled = await ports.operator.request("canonicalCto.cancelTransfer", { projectId, fromSessionUuid: old, toSessionUuid: to }, `cto:${ports.newUuid()}`).catch(() => null);
      if (!cancelled?.allowed) ports.write({ warning: `the pending transfer to ${to} could not be withdrawn (${cancelled?.message ?? "no answer"}); after 30 minutes it explains nothing any more` });
    });
    await part(() => {
      if (launcherBefore !== null && ports.files.read(launcherPath) !== launcherBefore) ports.files.replace(launcherPath, launcherBefore, 0o700);
    });
    // The handoff moved aside goes back, this start's or one an earlier start cut off left there, so the next try reads it
    // again. With a newer handoff in its place it stays aside, and the next try reads both.
    await part(() => {
      const newest = asideCopies().at(-1);
      if (newest !== undefined && !ports.files.exists(handoffFile)) ports.files.move(newest, handoffFile);
    });
    await part(() => handovers?.remove(old));
  };

  /** Every step of the start: one that fails or throws, in its run or its check of what is done, undoes it first, whatever way it goes out. */
  const undoing = (step: CtoStep): CtoStep => ({
    ...step,
    undo,
    run: async () => {
      let outcome: Outcome;
      try { outcome = await step.run(); } catch (error) { await undo().catch(() => undefined); throw error; }
      if (!outcome.ok) await undo();
      return outcome;
    },
  });
  const prefix: CtoStep[] = [{
    id: "transfer",
    plan: `have the daemon record a pending transfer of the CTO role from conversation ${old} to a new one: the new conversation's own claim takes the role and its live runs, and until then ${old} keeps both`,
    done: () => nextOf() !== null,
    run: async () => {
      const to = ports.newUuid();
      const answer = await ports.operator.request("canonicalCto.transfer", { projectId, fromSessionUuid: old, toSessionUuid: to }, `cto:${ports.newUuid()}`);
      if (!answer.allowed) return refused(`the daemon refused the transfer (${answer.reasonCode}): ${answer.message}; nothing was changed`);
      next = to;
      // Read back: one taken back between the daemon's yes and here is not started; another request is never taken for it.
      const pending = ports.state.pendingTransfer(projectId);
      if (!(pending?.from === old && pending.to === to) && fresh(ports, projectId)?.conversation?.toLowerCase() !== to.toLowerCase()) {
        return refused(`the transfer to ${to} was withdrawn before this start could use it; nothing was started`);
      }
      return ok({ from: old, to });
    },
  }, {
    id: "record",
    plan: `record conversation ${old} as finishing (its process, tmux, messaging socket, transcript and the jobs open now) and put together the new conversation's first prompt in ${folder}: the handoff ${handoffFile} whole when there is one, with what ACP reads by machine`,
    done: () => {
      const row = handovers?.get(old) ?? null;
      // A handoff there now was written after the record's file was put together: it is put together again with it.
      return row !== null && row.next === nextOf() && ports.files.exists(firstPromptOf(ports.stateDir, old)) && !ports.files.exists(handoffFile);
    },
    run: async () => {
      const to = nextOf();
      if (to === null) return refused("no pending transfer names the new conversation; nothing was written");
      if (!handovers) return refused("the handover records cannot be written here; nothing was written");
      if (!cwd || !transcript) return refused("the CTO's working directory is not recorded; nothing was written");
      const role = await roleProcesses(ports, projectId);
      const target = await stopTargetOf(ports, fresh(ports, projectId), role);
      // A process that cannot be told for sure is never followed or stopped by guess.
      if (target !== null && "refused" in target) return refused(target.refused);
      const live = target;
      const argv = live ? role.snapshot.claude.get(live.pid)?.argv ?? null : null;
      const socket = optionOf(argv, "--messaging-socket-path");
      // The handoff there now, with any an earlier start moved aside and did not put back: each text once.
      const handoffs = [...asideCopies(), ...(ports.files.exists(handoffFile) ? [handoffFile] : [])]
        .map((file) => ({ file, text: ports.files.read(file).trim() })).filter((one) => one.text.length > 0);
      const kept = handoffs.filter((one, at) => !handoffs.slice(at + 1).some((later) => later.text === one.text));
      const text = kept.map((one) => one.text).join("\n\n");
      const since = live ? startedMsOf(role.snapshot, live.pid) : null;
      // One moment, taken before the transcript is read, for the file and the record: what is written to the old
      // conversation after it is forwarded by the daemon, so nothing written while the file is put together is lost.
      const recordedAt = new Date(ports.now()).toISOString();
      const built = await buildHandover({
        projectId, oldConversation: old, newConversation: to, transcript,
        handoff: text.length > 0 ? { text, file: kept.map((one) => one.file).join(" and ") } : { missing: ports.files.exists(handoffFile) ? `${handoffFile} is empty` : `the old CTO wrote no ${handoffFile}` },
        oldSocket: socket, oldPid: live?.pid ?? null, oldTmux: live?.tmux ?? null, folder,
        scratchpad: join(sessionTmpOf(ports, cwd, old), "scratchpad"),
        ledger: () => ports.state.ledger?.(projectId) ?? "the ledger reader is not available here",
        run: ports.run as HandoverExec, ...(ports.runAsync ? { runAsync: ports.runAsync } : {}), now: recordedAt, since,
        earlier: (handovers.earlier?.(projectId) ?? []).filter((one) => one.conversation !== old),
      }, ports.home);
      const file = join(folder, "handover.md");
      ports.files.replace(file, built.document, 0o600);
      ports.files.replace(firstPromptOf(ports.stateDir, old), handoverPrompt({ projectId, file, oldAddress: socket }), 0o600);
      // The same switch recorded again keeps the jobs open at its first writing: one that ended in between is still told.
      const before = handovers.get(old);
      const earlierOpen = before !== null && before.next === to && before.movedAt == null ? before.open : [];
      handovers.record({
        conversation: old, projectId, next: to, pid: live?.pid ?? null, startToken: live?.startToken ?? null,
        tmux: resident ? finishingTmuxOf(old) : live ? paneOf(ports, live.pid, role.snapshot) : null,
        transcript, socket, open: [...new Set([...earlierOpen, ...built.open.map((job) => job.id)])], createdAt: recordedAt,
      });
      return ok({ handover: file, chars: built.document.length, beside: built.files.map((one) => one.name), open: built.open.length, unread: built.unread });
    },
  }, {
    id: "handoff-aside",
    plan: `move ${handoffFile}, once read, into ${folder}, so the next switch does not read it again`,
    done: () => !ports.files.exists(handoffFile),
    run: () => {
      // Never onto a copy an earlier start left there.
      let at = ports.now();
      while (ports.files.exists(join(folder, `handoff-${at}.md`))) at += 1;
      handoffAside = join(folder, `handoff-${at}.md`);
      ports.files.move(handoffFile, handoffAside);
      return ok();
    },
  }];
  const moved: CtoStep = {
    id: "moved",
    plan: `note when the role moved, from which the daemon follows conversation ${old} until what it started has finished`,
    done: () => handovers?.get(old)?.movedAt != null,
    run: () => {
      handovers?.moved(old, new Date(ports.now()).toISOString());
      return ok({ finishing: old, now: nextOf() });
    },
  };
  // After the transfer every step undoes the start when it fails or throws (the transfer itself, refused, made nothing).
  const [transferStep, ...afterTransfer] = prefix;
  if (!resident) {
    return canonicalResumeSteps(ports, projectId, true, {
      prefix: [transferStep!, ...afterTransfer.map(undoing)], next: nextOf, undo, moved,
      prompt: () => (ports.files.exists(firstPromptOf(ports.stateDir, old)) ? ports.files.read(firstPromptOf(ports.stateDir, old)) : null),
    });
  }
  return [transferStep!, ...[...afterTransfer, {
    id: "request",
    plan: `point ${requestFile} and its manifest.tsv line at the new conversation: ensure-resident starts it with its first prompt, and fleet recovery resumes it, never ${old}`,
    done: () => {
      const conversation = nextOf();
      const request = readResidentRequest(ports, projectId) as { allocation?: { sessionUuid?: unknown } } | null;
      const lines = ports.files.exists(manifest) ? ports.files.read(manifest).split("\n") : [];
      return conversation !== null && request?.allocation?.sessionUuid === conversation && lines.every((line) => pointsAt(conversation, line) === line);
    },
    run: () => {
      const conversation = nextOf();
      if (conversation === null) return refused("no pending transfer names the new conversation; nothing was written");
      const request = readResidentRequest(ports, projectId);
      if (!request || typeof request.allocation !== "object" || request.allocation === null) {
        return refused(`${requestFile} is missing: the daemon writes it when it activates this resident; nothing was written`);
      }
      pointRequestAt(conversation);
      return ok({ conversation });
    },
  }, {
    id: "tmux-aside",
    plan: `rename the old conversation's tmux session ${tmuxName} to ${finishingTmuxOf(old)}, so the new one starts under the resident's name while the old one runs on`,
    done: () => tmuxExists(ports, finishingTmuxOf(old)) || !tmuxExists(ports, tmuxName),
    run: () => {
      const renamed = ports.run("tmux", ["rename-session", "-t", `=${tmuxName}`, finishingTmuxOf(old)], { timeoutMs: 5_000 });
      return renamed.status === 0 ? ok() : refused(`tmux could not rename ${tmuxName}: ${firstLine(renamed.stderr)}`);
    },
  }, residentLaunchStep(ports, projectId),
  claimedStep(ports, projectId, "wait for the new conversation to claim the PRIMARY_CTO role through the pending transfer", nextOf, true)].map(undoing), moved];
};

/** Seconds in a `ps` etime: `[[dd-]hh:]mm:ss`. */
const etimeSeconds = (etime: string): number | null => {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  return m ? Number(m[1] ?? 0) * 86_400 + Number(m[2] ?? 0) * 3_600 + Number(m[3]) * 60 + Number(m[4]) : null;
};
/** A shell starts within this of the tool call that asked for it. */
const JOB_START_SLACK_MS = 30_000;

/**
 * The processes holding any of `files` open for writing (only such a one is a job: another may be reading its log, a tail -f),
 * and whether lsof could tell: it answers 1 with nothing on stderr when no process holds them.
 */
const writersOf = (ports: CtoPorts, files: readonly string[]): { pids: Set<number>; read: boolean } => {
  const held = ports.run("lsof", ["-Fpa", "--", ...files], { timeoutMs: 15_000 });
  const pids = new Set<number>();
  let pid: number | null = null;
  for (const line of held.stdout.split("\n")) {
    if (/^p\d+$/.test(line)) pid = Number(line.slice(1));
    else if (pid !== null && /^a[wu]$/.test(line)) pids.add(pid);
  }
  return { pids, read: held.status === 0 || (held.status === 1 && held.stderr.trim() === "") };
};

/** Whether a shell's command, as bashJobsUnder gives it (whitespace joined, past 2,000 characters cut with "…"), can be `command`. */
const couldRun = (shown: string, command: string): boolean => {
  const one = shown.replace(/\s+/g, " ").trim();
  const wanted = command.replace(/\s+/g, " ").trim();
  return one === wanted || (one.endsWith("…") && one.length > 200 && wanted.startsWith(one.slice(0, -1)));
};
/** A command as a shell running it is shown by bashJobsUnder. */
const shownAs = (command: string): string => {
  const one = command.replace(/\s+/g, " ").trim();
  return one.length > 2_000 ? `${one.slice(0, 1_999)}…` : one;
};

/**
 * The one shell of the old process that is certainly `job`: the one holding the job's output file open for writing (the Bash tool
 * points the shell's output there and nothing else writes it). When lsof reads that file and no shell writes it, the job has
 * ended. Only for a job without an output file, or when that file cannot be read: the one shell with its command that started
 * when the job did, never one writing another job's output (`others`), and only when no other shell that would look the same
 * was ever there (`twins`: the conversation's other Bash calls at that time whose command its shell would show alike,
 * foreground ones too): not writing another job's log proves nothing by itself. Two or more alike, or none found though the
 * job never ended: nothing, with the ones there are said. Never a shell whose command merely begins alike.
 */
const jobShellOf = (ports: CtoPorts, job: Job, shells: readonly BashJob[], twins: readonly string[] = [], others: readonly string[] = []): { shell: BashJob | null } | { refused: string } => {
  const listed = (some: readonly BashJob[]): string => some.map((one) => `pid ${one.pid} (running ${one.etime}): ${one.command.slice(0, 160)}`).join("; ");
  if (job.outputFile !== null) {
    const own = writersOf(ports, [job.outputFile]);
    const holding = shells.filter((one) => one.pids.some((process) => own.pids.has(process.pid)));
    if (holding.length === 1) return { shell: holding[0]! };
    if (holding.length > 1) return { refused: `more than one shell holds the output of ${job.id} (${listed(holding)}); nothing was signalled` };
    if (own.read) return { shell: null };
  }
  const elsewhere = others.length === 0 ? new Set<number>() : writersOf(ports, others).pids;
  const started = Date.parse(job.startedAt);
  const same = shells.filter((one) => !one.pids.some((process) => elsewhere.has(process.pid)) && couldRun(one.command, job.purpose));
  const when = same.filter((one) => {
    const seconds = etimeSeconds(one.etime);
    // ps counts from the kernel's clock, not the plan's.
    return seconds !== null && Math.abs(Date.now() - seconds * 1000 - started) <= JOB_START_SLACK_MS;
  });
  const alsoRan = twins.length === 0 ? "" : `; the conversation also ran its command at that time as ${twins.join(", ")}`;
  if (when.length === 1 && twins.length === 0) return { shell: when[0]! };
  if (when.length > 0) return { refused: `${job.id} cannot be told apart from other shells with its command started at the same time (${listed(when)})${alsoRan}; nothing was signalled` };
  if (shells.length === 0) return { shell: null };
  return { refused: `no shell of the old process is certainly ${job.id}, which has not ended; its shells are: ${listed(shells)}. Nothing was signalled` };
};

/**
 * `cto finish`: what the new CTO no longer needs of a conversation the role moved away from. `--job` ends one background
 * command of it (its shell and everything under it, found in the process tree under the old process by its command);
 * a subagent runs inside the old process and cannot be ended alone. Without `--job`, each finishing conversation of the
 * project is ended whole: SIGTERM to exactly its recorded process, its tmux session closed. Its record is finished by the
 * daemon's follower, after it told the new CTO what was written to it last and what it never read, as after its own stop.
 */
const finishPlan = (ports: CtoPorts, projectId: string, job: string | null): CtoStep[] => {
  // One `cto finish` ended already waits only for the daemon to tell what is left; one whose process still runs is ended again.
  const rows = (): HandoverRecord[] => (ports.handovers?.unfinished(projectId) ?? []).filter((row) => row.movedAt !== null
    && !(row.finishReason != null && (row.pid === null || ports.startToken(row.pid) !== row.startToken)));
  if (job !== null) {
    return [{
      id: "finish-job",
      plan: `end job ${job} of the finishing conversation of ${projectId}: its shell and every process under it`,
      run: () => {
        for (const row of rows()) {
          let read;
          try { read = parseTranscript(ports.files.read(row.transcript), projectId); } catch { continue; }
          const found: Job | undefined = jobsOf(read, row.transcript).find((one) => one.id === job || one.taskId === job);
          if (!found) continue;
          if (found.kind === "subagent") return refused(`${job} is a subagent: it runs inside the old process and cannot be ended alone; agentctl cto finish ${projectId} ends the old conversation with it`);
          if (row.pid === null || ports.startToken(row.pid) !== row.startToken) return ok({ alreadyGone: true });
          if (endOf(read, found)) return ok({ running: false, ended: true });
          const ps = ports.run("/bin/ps", ["-A", "-o", "pid=,ppid=,etime=,command="], { timeoutMs: 15_000 });
          const shells = ps.status === 0 ? bashJobsUnder(ps.stdout, row.pid) : null;
          if (shells === null) return refused(`the process table could not be read: ${firstLine(ps.stderr)}; nothing was signalled`);
          // Compared as far as a shell shows its command: two that differ only past its cut look the same in the process table.
          const twins = read.uses.filter((use) => use.name === "Bash" && use.id !== found.id && couldRun(shownAs(String(use.input["command"] ?? "")), found.purpose)
            && Math.abs(Date.parse(use.at) - Date.parse(found.startedAt)) <= JOB_START_SLACK_MS).map((use) => use.id);
          const others = jobsOf(read, row.transcript).flatMap((one) => (one.id !== found.id && one.outputFile !== null ? [one.outputFile] : []));
          const picked = jobShellOf(ports, found, shells, twins, others);
          if ("refused" in picked) return refused(picked.refused);
          if (picked.shell === null) return ok({ running: false });
          // Each process by its exact pid and the start time read when it was picked, never by name: one that has been
          // replaced in between is left alone.
          const tokens = picked.shell.pids.map((one) => ({ pid: one.pid, token: ports.startToken(one.pid) }));
          const signalled: number[] = [];
          for (const one of tokens.reverse()) {
            if (one.token === null || ports.startToken(one.pid) !== one.token) continue;
            try { ports.signal(one.pid, "SIGTERM"); signalled.push(one.pid); } catch { /* gone */ }
          }
          return ok({ signalled });
        }
        return refused(`no finishing conversation of ${projectId} has a job ${job}`);
      },
    }];
  }
  return [{
    id: "finish",
    plan: `end the finishing conversation(s) of ${projectId} with all they still run: SIGTERM to exactly each recorded process, its tmux session closed`,
    done: () => rows().length === 0,
    run: async () => {
      const ended: string[] = [];
      for (const row of rows()) {
        // Recorded before the signal, so that a daemon that sees the process gone first finishes it with this reason too; taken
        // back when the process was not ended, so that what it still runs is told when it ends some other way.
        ports.handovers!.ended(row.conversation, "agentctl cto finish");
        if (row.pid !== null && ports.startToken(row.pid) === row.startToken) {
          try { ports.signal(row.pid, "SIGTERM"); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") { ports.handovers!.ended(row.conversation, null); throw error; }
          }
          for (const deadline = ports.now() + STOP_TIMEOUT_MS; ports.startToken(row.pid) === row.startToken;) {
            if (ports.now() >= deadline) {
              ports.handovers!.ended(row.conversation, null);
              return refused(`pid ${row.pid} did not exit within ${STOP_TIMEOUT_MS / 1000}s of SIGTERM`, { ended });
            }
            await ports.sleep(POLL_MS);
          }
        }
        // Closed once: the record says so, and the daemon does not close it again. One the daemon closed and finished first is left.
        if (row.tmux !== null && ports.handovers!.get(row.conversation)?.finishedAt == null) {
          ports.run("tmux", /^%\d+$/.test(row.tmux) ? ["kill-pane", "-t", row.tmux] : ["kill-session", "-t", `=${row.tmux}`], { timeoutMs: 5_000 });
          ports.handovers!.tmuxClosed(row.conversation);
        }
        ended.push(row.conversation);
      }
      return ok({ ended });
    },
  }];
};

/** The temporary namespace a worker's refs are fetched into, in the project's primary clone. Never counted as work. */
const RETIRE_REFS = "refs/acp-cto-retire/";

/** Uncommitted changes or untracked files, or null; a tree that cannot be read counts as holding work. */
const dirtyTree = (run: CtoExec, path: string): string | null => {
  const status = run("git", ["-C", path, "status", "--porcelain=v1", "--untracked-files=all"], { timeoutMs: 60_000 });
  if (status.status !== 0) return `${path}'s working tree could not be read: ${firstLine(status.stderr)}`;
  return status.stdout.trim() ? `${path} has uncommitted or untracked files` : null;
};

/**
 * A namespace no other check has used, under RETIRE_REFS: one check's refs are never read by another, so refs an
 * earlier check could not clear are never taken as this one's (they stay under RETIRE_REFS, which no check counts).
 */
const freshNamespace = (): string => `${RETIRE_REFS}${randomUUID()}/`;
/** The refs under `prefix`, or null when git cannot list them. */
const refsUnder = (run: CtoExec, repo: string, prefix: string): string[] | null => {
  const listed = run("git", ["-C", repo, "for-each-ref", "--format=%(refname)", prefix], { timeoutMs: 60_000 });
  return listed.status === 0 ? listed.stdout.split("\n").filter((ref) => ref.startsWith(prefix)) : null;
};
/** Deletes every ref under `prefix`; true only when git said so and none is left. */
const clearRefs = (run: CtoExec, repo: string, prefix: string): boolean => {
  const refs = refsUnder(run, repo, prefix);
  if (refs === null) return false;
  if (refs.length > 0) {
    const deleted = run("git", ["-C", repo, "update-ref", "--stdin"], { timeoutMs: 60_000, input: refs.map((ref) => `delete ${ref}\n`).join("") });
    if (deleted.status !== 0) return false;
  }
  return refsUnder(run, repo, prefix)?.length === 0;
};
const uncleared = (repo: string, prefix: string): string => `temp refs could not be cleared from ${repo} (${prefix}); the checkout is kept`;

/**
 * Runs `check` against a fresh namespace of `repo` and clears that namespace afterwards. The answer stands only if the
 * namespace was empty when the check began and is empty again when it ends: anything else is held work.
 */
const inFreshNamespace = (run: CtoExec, repo: string, check: (namespace: string) => string | null): string | null => {
  const namespace = freshNamespace();
  const before = refsUnder(run, repo, namespace);
  if (before === null || before.length > 0) return `temp refs could not be listed or were not empty in ${repo} (${namespace}); the checkout is kept`;
  let answer: string | null = null;
  try {
    answer = check(namespace);
  } finally {
    if (!clearRefs(run, repo, namespace)) answer = uncleared(repo, namespace);
  }
  return answer;
};

/**
 * The first commit reachable from `positives` that `repo`'s remotes do not contain, as held work, or null. A notes ref
 * (CommitLore's records) is never a remote-tracking branch, so when the positives hold notes, origin's own notes refs
 * are fetched into `namespace` by this check and count as published too; notes that cannot be compared with origin's
 * are held work. Nothing but what this check fetched is ever read as origin's.
 */
const unpublishedCommit = (run: CtoExec, repo: string, positives: readonly string[], notes: boolean, namespace: string): string | null => {
  const originNotes = `${namespace}origin-notes/`;
  if (notes) {
    const fetched = run("git", ["-C", repo, "fetch", "--no-tags", "--quiet", "origin", `+refs/notes/*:${originNotes}*`], { timeoutMs: 120_000 });
    if (fetched.status !== 0) return `its notes could not be compared with origin's: ${firstLine(fetched.stderr)}`;
  }
  const ahead = run("git", ["-C", repo, "rev-list", "--max-count=1", ...positives, "--not", "--remotes", ...(notes ? [`--glob=${originNotes}*`] : [])], { timeoutMs: 120_000 });
  if (ahead.status !== 0) return `its commits could not be compared with ${repo}'s remotes: ${firstLine(ahead.stderr)}`;
  const commit = ahead.stdout.trim();
  return commit ? `commit ${commit.slice(0, 12)} is on no remote-tracking branch or notes ref of ${repo}'s origin` : null;
};

/**
 * Why a checkout holds work no remote has, or null only on proof that it holds none: its tree is clean, and every
 * commit reachable from HEAD or any of its refs (`--all`, stash and private refs included) is contained in its
 * remote-tracking refs, or for its notes in origin's notes refs. Neither the archive nor a worker is removed while
 * this answers, unless the repository goes too.
 */
export const checkoutHeldWork = (run: CtoExec, path: string): string | null => {
  const dirty = dirtyTree(run, path);
  if (dirty) return dirty;
  const notes = refsUnder(run, path, "refs/notes/");
  if (notes === null) return `${path}'s notes refs could not be listed`;
  return inFreshNamespace(run, path, (namespace) => unpublishedCommit(run, path, [`--exclude=${RETIRE_REFS}*`, "--all"], notes.length > 0, namespace));
};

/**
 * The same question for a worker checkout. A worker clone keeps no remote-tracking refs of its own, so its HEAD and
 * every one of its refs are fetched into a fresh namespace of the project's primary clone and compared there with that
 * clone's remote-tracking refs and origin's notes; the namespace is cleared again either way. Anything that cannot be
 * established, a fetch or a clear that git refuses included, answers as held work.
 */
export const workerHeldWork = (run: CtoExec, primary: string | null, worker: string): string | null => {
  const dirty = dirtyTree(run, worker);
  if (dirty) return dirty;
  if (primary === null) return "there is no primary clone to compare its commits with";
  return inFreshNamespace(run, primary, (namespace) => {
    const workerRefs = `${namespace}worker/`;
    const fetched = run("git", ["-C", primary, "fetch", "--no-tags", "--quiet", worker, `+refs/*:${workerRefs}*`, `+HEAD:${workerRefs}HEAD`], { timeoutMs: 120_000 });
    if (fetched.status !== 0) return `its commits could not be read into ${primary}: ${firstLine(fetched.stderr)}`;
    const refs = refsUnder(run, primary, workerRefs);
    if (refs === null || refs.length === 0) return `its commits could not be read into ${primary}`;
    return unpublishedCommit(run, primary, refs, refs.some((ref) => ref.startsWith(`${workerRefs}notes/`)), namespace);
  });
};

const retirePlan = (ports: CtoPorts, record: CtoRecord, options: { reason: string; deleteRepo: string | null }): CtoStep[] => {
  const projectId = record.projectId;
  const clone = cloneOf(record);
  const repoName = clone ? basename(clone) : null;
  const archive = repoName ? join(ports.home, "projects", ".retired", `${repoName}-${projectId}`) : null;
  const workerCheckouts = (): string[] => {
    const now = fresh(ports, projectId) ?? record;
    const from = cloneOf(now);
    return from ? now.repositories.map((r) => residentWorkerCheckoutPath(from, r.repositoryId)).filter((p) => ports.files.exists(p)) : [];
  };
  const fleetLines = (): { lines: string[]; ours: string[] } => {
    const manifest = join(fleetDir(ports), "manifest.tsv");
    const lines = ports.files.exists(manifest) ? ports.files.read(manifest).split("\n") : [];
    const conversation = fresh(ports, projectId)?.conversation ?? record.conversation;
    // The provisioner's own retirement rule, and an entry naming the conversation under any name.
    const ours = lines.filter((line) => {
      const fields = line.split("\t");
      return !line.startsWith("#") && (fields[0] === fleetNameOf(projectId) || (conversation !== null && fields[4] === conversation));
    });
    return { lines, ours };
  };
  const steps: CtoStep[] = [idleStep(ports, projectId), {
    id: "project-retire",
    plan: `agentctl project retire ${projectId}: ACP cancels the project's runs, stops the session, archives its Buzz room, retires its roster route, takes it off the fleet, moves its clone to ~/projects/.retired, and releases the PRIMARY_CTO binding`,
    done: () => fresh(ports, projectId)?.retiredAt != null,
    run: async () => {
      // A fresh key per attempt, as for project.register: a rerun asks the daemon again rather than reading its old answer.
      const retired = await ports.operator.request("project.retire", { projectId, reason: options.reason }, `cto:${ports.newUuid()}`);
      if (retired.allowed) return ok();
      const order = retired.evidence["requiredOrder"];
      return refused(`project retire refused: ${retired.message}`, { reasonCode: retired.reasonCode, ...(Array.isArray(order) ? { requiredOrder: order } : {}) });
    },
  }, stopStep(ports, projectId, "session-stopped"), {
    id: "roster",
    plan: "confirm the Hermes roster no longer routes the project's room",
    done: () => !routeActive(rosterRoute(ports, fresh(ports, projectId)?.room ?? record.room)),
    run: () => refused("the roster still routes the project's room as active; project retire retires it, so run this again or retire the route in required-mentions.json"),
  }, channelMapStep(ports, projectId, false), {
    id: "fleet",
    plan: `take the CTO off the fleet: no manifest.tsv entry for ${fleetNameOf(projectId)} or its conversation, and no ${fleetNameOf(projectId)}.resident.json for fleet recovery to relaunch it from`,
    done: () => fleetLines().ours.length === 0 && !ports.files.exists(residentRequestOf(ports, projectId)),
    run: () => {
      const { lines, ours } = fleetLines();
      if (ours.length > 0) ports.files.replace(join(fleetDir(ports), "manifest.tsv"), lines.filter((line) => !ours.includes(line)).join("\n"));
      ports.files.remove(residentRequestOf(ports, projectId));
      return ok({ removedEntries: ours.length });
    },
  }, {
    id: "tmux",
    plan: `end tmux session ${tmuxNameOf(projectId)} once nothing in it runs the conversation`,
    done: () => !tmuxExists(ports, tmuxNameOf(projectId)),
    run: async () => {
      if ((await roleProcesses(ports, projectId)).matches.length > 0) return refused("a process of this CTO role is still running; nothing was killed");
      const killed = ports.run("tmux", ["kill-session", "-t", `=${tmuxNameOf(projectId)}`], { timeoutMs: 5_000 });
      return killed.status === 0 || !tmuxExists(ports, tmuxNameOf(projectId)) ? ok() : refused(`tmux kill-session failed: ${firstLine(killed.stderr)}`);
    },
  }, {
    id: "worker-checkouts",
    plan: options.deleteRepo
      ? "remove the project's worker checkouts under ~/projects/.acp-worker-checkouts, each only if it is the worker clone ACP made from this project's clone"
      : "remove the project's worker checkouts under ~/projects/.acp-worker-checkouts, each only if it is the worker clone ACP made from this project's clone; one with uncommitted or untracked files, or a commit on HEAD or any ref that the primary clone's remotes do not have, is moved beside the archived clone instead, and listed",
    done: () => workerCheckouts().length === 0,
    run: () => {
      if (fresh(ports, projectId)?.retiredAt == null) return refused("the project is not retired yet; its worker checkouts may still be in use");
      const from = cloneOf(fresh(ports, projectId) ?? record);
      // The project's primary clone: archived by project retire, or still in place.
      const primary = archive !== null && ports.files.exists(archive) ? archive : from !== null && ports.files.exists(from) ? from : null;
      const removed: string[] = [];
      const kept: Array<{ path: string; movedTo: string; why: string }> = [];
      for (const path of workerCheckouts()) {
        const madeFrom = ports.run("git", ["-C", path, "config", "--get", "acp.residentClone"], { timeoutMs: 10_000 });
        if (madeFrom.status !== 0 || madeFrom.stdout.trim() !== from) return refused(`${path} is not a worker clone made from ${from}; it was left as it is`, { removed, kept });
        const repositoryId = basename(path);
        // The whole repository goes with --delete-repo, so its unpublished work is already given up.
        const why = options.deleteRepo ? null : workerHeldWork(ports.run, primary, path);
        if (why === null) {
          ports.files.remove(path);
          removed.push(path);
          continue;
        }
        const movedTo = `${archive ?? join(ports.home, "projects", ".retired", projectId)}.worker-${repositoryId}`;
        if (ports.files.exists(movedTo)) return refused(`${path} holds work no remote has (${why}) and ${movedTo} already exists; it was left as it is`, { removed, kept });
        ports.files.move(path, movedTo);
        kept.push({ path, movedTo, why });
      }
      return ok({ removed, kept });
    },
  }, {
    id: "local-checkout",
    plan: options.deleteRepo
      ? `remove the archived clone ${archive ?? "(none recorded)"} that project retire left`
      : `remove the archived clone ${archive ?? "(none recorded)"} that project retire left, unless it holds work no remote has`,
    // Before retirement the clone is still where it was and is not done; a path a later project reuses is never touched.
    done: () => (archive === null || !ports.files.exists(archive)) && !(clone !== null && ports.files.exists(clone) && fresh(ports, projectId)?.retiredAt == null),
    run: () => {
      if (fresh(ports, projectId)?.retiredAt == null) return refused("the project is not retired yet: its clone is still its CTO's");
      if (archive === null || !ports.files.exists(archive)) return ok();
      if (!options.deleteRepo) {
        const held = checkoutHeldWork(ports.run, archive);
        if (held) return refused(`${held}; push it or move it aside, or delete the repository too (--delete-repo)`);
      }
      ports.files.remove(archive);
      return ok({ removed: archive });
    },
  }];
  if (options.deleteRepo) {
    const repo = options.deleteRepo;
    const gone = (): boolean => {
      const read = ports.run("gh", ["api", `repos/${repo}`, "--jq", ".full_name"], { timeoutMs: 30_000 });
      return read.status !== 0 && /HTTP 404|Not Found/.test(read.stderr);
    };
    steps.push({
      id: "github-repo",
      plan: `delete the GitHub repository ${repo} (gh repo delete): irreversible`,
      done: gone,
      run: () => {
        const deleted = ports.run("gh", ["repo", "delete", repo, "--yes"], { timeoutMs: 60_000 });
        if (deleted.status !== 0) return refused(`gh repo delete ${repo} failed: ${firstLine(deleted.stderr)}`);
        return gone() ? ok({ deleted: repo }) : refused(`gh repo delete ${repo} answered, and the repository still reads back`);
      },
    });
  }
  return steps;
};

/** Prints the plan; applied, runs it in order, stopping at the first failure. */
export const executeCtoPlan = async (ports: CtoPorts, header: Record<string, unknown>, steps: CtoStep[], apply: boolean, rerun: string): Promise<number> => {
  ports.write({ ...header, mode: apply ? "apply" : "dry-run", steps: steps.map((s) => s.id) });
  if (!apply) {
    for (const step of steps) {
      let already: boolean | "unknown" = false;
      try { already = step.done ? await step.done() : false; } catch { already = "unknown"; }
      ports.write({ step: step.id, plan: step.plan, already });
    }
    ports.write({ result: "dry-run", note: "nothing was changed; add --apply to run this plan" });
    return 0;
  }
  for (const step of steps) {
    let outcome: Outcome;
    try {
      let already = false;
      try { already = step.done ? await step.done() : false; } catch (error) { await step.undo?.().catch(() => undefined); throw error; }
      if (already) { ports.write({ step: step.id, result: "skipped" }); continue; }
      outcome = await step.run();
    } catch (error) {
      outcome = refused(error instanceof Error ? error.message : String(error));
    }
    if (!outcome.ok) {
      ports.write({ step: step.id, result: "failed", reason: outcome.reason, ...(outcome.detail ? { detail: outcome.detail } : {}) });
      ports.write({ result: "stopped", at: step.id, rerun });
      return 1;
    }
    ports.write({ step: step.id, result: "done", ...(outcome.detail ? { detail: outcome.detail } : {}) });
  }
  ports.write({ result: "done" });
  return 0;
};

const BOOLEAN_FLAGS = new Set(["--apply", "--canonical", "--delete-repo", "--fresh"]);
const VALUE_FLAGS = new Set(["--reason", "--repo", "--yes-delete-repo", "--job"]);
const ALLOWED: Record<string, readonly string[]> = {
  add: ["--apply", "--repo", "--canonical"],
  relaunch: ["--apply", "--fresh"],
  retire: ["--apply", "--reason", "--delete-repo", "--yes-delete-repo"],
  finish: ["--apply", "--job"],
};

const refuse = (ports: CtoPorts, message: string): number => {
  ports.write({ refused: message, nothingChanged: true });
  return 2;
};

export const runCtoCommand = async (args: readonly string[], ports: CtoPorts): Promise<number> => {
  const [sub, ...rest] = args;
  if (!sub || sub === "help" || sub === "--help") { ports.write({ usage: CTO_USAGE }); return sub ? 0 : 2; }
  if (sub === "list") return rest.length === 0 ? await listCtos(ports) : refuse(ports, "cto list takes no arguments");
  const allowed = ALLOWED[sub];
  if (!allowed) return refuse(ports, `unknown cto subcommand: ${sub}`);
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    if (!allowed.includes(arg)) return refuse(ports, `cto ${sub} does not take ${arg}`);
    if (flags.has(arg)) return refuse(ports, `${arg} is given twice`);
    if (BOOLEAN_FLAGS.has(arg)) { flags.set(arg, true); continue; }
    const value = rest[i + 1];
    if (!VALUE_FLAGS.has(arg) || value === undefined || value.startsWith("--") || !value.trim()) return refuse(ports, `${arg} needs a value`);
    flags.set(arg, value);
    i++;
  }
  const value = (flag: string): string | null => { const v = flags.get(flag); return typeof v === "string" ? v : null; };
  if (positional.length !== 1 || !PROJECT_ID.test(positional[0]!)) return refuse(ports, `cto ${sub} takes exactly one project id`);
  const projectId = positional[0]!;
  const apply = flags.has("--apply");
  const rerun = `agentctl cto ${args.map((a) => (/^[A-Za-z0-9._/:=@-]+$/.test(a) ? a : JSON.stringify(a))).join(" ")}`;
  const record = fresh(ports, projectId);

  if (sub === "add") {
    const repo = value("--repo");
    if (repo !== null && !REPO.test(repo)) return refuse(ports, "--repo must be <owner/name>");
    if (record?.retiredAt) return refuse(ports, `project ${projectId} is retired; a retired project is not added back`);
    return executeCtoPlan(ports, { command: "add", project: projectId }, addPlan(ports, projectId, { repo, canonical: flags.has("--canonical") }), apply, rerun);
  }
  if (!record) return refuse(ports, `unknown project: ${projectId}`);
  if (sub === "finish") {
    return executeCtoPlan(ports, { command: "finish", project: projectId, ...(value("--job") ? { job: value("--job") } : {}) }, finishPlan(ports, projectId, value("--job")), apply, rerun);
  }
  if (sub === "relaunch") {
    if (record.retiredAt) return refuse(ports, `project ${projectId} is retired`);
    if (record.kind === "none") return refuse(ports, `project ${projectId} has no CTO allocation or entitlement to relaunch`);
    if (!flags.has("--fresh")) {
      if (!apply) return executeCtoPlan(ports, { command: "relaunch", project: projectId, kind: record.kind }, relaunchPlan(ports, record), apply, rerun);
      // A relaunch of the same conversation takes the project's one relaunch lock too: the daemon starting a dead CTO again
      // and a person doing it at the same moment start one claude, and neither runs beside a switch.
      const lock = new SingleInstanceLock(join(ports.stateDir, `cto-fresh-${projectId}.lock`));
      const taken = lock.acquire(new Date(ports.now()).toISOString());
      if (!taken.allowed) {
        const holder = (taken.evidence["holder"] ?? null) as LockInfo | null;
        ports.write({ command: "relaunch", project: projectId, alreadyRunning: holder === null ? null : { pid: holder.pid, since: holder.startedAt }, nothingChanged: true });
        return holder === null ? 1 : 0;
      }
      try { return await executeCtoPlan(ports, { command: "relaunch", project: projectId, kind: record.kind }, relaunchPlan(ports, record), apply, rerun); } finally { lock.release(); }
    }
    if (!record.conversation || !UUID.test(record.conversation)) return refuse(ports, `project ${projectId}'s CTO has no conversation to replace`);
    const header = { command: "relaunch", project: projectId, kind: record.kind, fresh: true };
    if (!apply) return executeCtoPlan(ports, header, freshPlan(ports, record), apply, rerun);
    // #1596 — one applied run per project at a time: two at once each stopped the old claude and each started the new
    // conversation. The lock is the daemon's own kind (an open exclusive SQLite transaction), which the kernel ends with
    // its holder however it exits, so a crashed run leaves nothing to clear. A run that cannot take it changes nothing.
    const log = join(ports.stateDir, `cto-fresh-${projectId}.log`);
    const lock = new SingleInstanceLock(join(ports.stateDir, `cto-fresh-${projectId}.lock`));
    const taken = lock.acquire(new Date(ports.now()).toISOString());
    if (!taken.allowed) {
      const holder = (taken.evidence["holder"] ?? null) as LockInfo | null;
      if (holder === null) return refuse(ports, `the relaunch --fresh lock of ${projectId} could not be taken (${taken.reasonCode}); see ${log}`);
      ports.write({ command: "relaunch", project: projectId, fresh: true, alreadyRunning: { pid: holder.pid, since: holder.startedAt }, log, nothingChanged: true });
      return 0;
    }
    try {
      // The CTO that asks for its own replacement is the process the plan stops, and its shell's children go with it, so an
      // applied run goes on in its own session, which takes the lock again; the command it was asked from returns at once.
      if (ports.detach && !ports.env["ACP_CTO_FRESH_DETACHED"]) {
        lock.release();
        ports.write({ command: "relaunch", project: projectId, fresh: true, detached: ports.detach(log), log });
        return 0;
      }
      return await executeCtoPlan(ports, header, freshPlan(ports, record), apply, rerun);
    } finally {
      lock.release();
    }
  }
  // retire
  const reason = value("--reason");
  if (!reason) return refuse(ports, "cto retire needs --reason <text>");
  const confirmation = value("--yes-delete-repo");
  let deleteRepo: string | null = null;
  if (flags.has("--delete-repo") || confirmation !== null) {
    const repos = record.repositories.map((r) => githubRepoOf(r.identity)).filter((r): r is string => r !== null);
    if (!flags.has("--delete-repo")) return refuse(ports, "--yes-delete-repo confirms --delete-repo, which was not given");
    if (repos.length !== 1) return refuse(ports, `--delete-repo needs the project to have exactly one GitHub repository; it has ${repos.length}`);
    if (confirmation !== repos[0]) return refuse(ports, `--delete-repo deletes ${repos[0]} and needs --yes-delete-repo ${repos[0]} exactly; nothing was changed`);
    deleteRepo = repos[0]!;
  }
  return executeCtoPlan(ports, { command: "retire", project: projectId, kind: record.kind, ...(deleteRepo ? { deletesRepository: deleteRepo } : {}) },
    retirePlan(ports, record, { reason, deleteRepo }), apply, rerun);
};

// ---------------------------------------------------------------------------------------------------------------
// Production ports.

/** The install-time binary pins the daemon's launcher was rendered with, read when the caller set none: paths only. */
const launcherPins = (stateDir: string, env: Readonly<Record<string, string | undefined>>): Record<string, string> => {
  const pins: Record<string, string> = {};
  let text = "";
  try { text = readFileSync(join(stateDir, "agentcpd-launch.sh"), "utf8"); } catch { return pins; }
  for (const name of ["CLAUDE", "BUZZ"]) {
    if (env[`ACP_${name}_BINARY`] || env[`ACP_RESOLVED_${name}_BINARY`]) continue;
    const pin = new RegExp(`^ACP_RESOLVED_${name}_BINARY=(/[^\\s'"$;]+)$`, "m").exec(text)?.[1];
    if (pin) pins[`ACP_RESOLVED_${name}_BINARY`] = pin;
  }
  return pins;
};

const firstExisting = (paths: readonly (string | undefined)[]): string | null => paths.find((p) => p && existsSync(p)) ?? null;

interface ProjectRow { project_id: string; name: string; retired_at: string | null }

/** ACP's database, read only and opened for each read, so every answer is current. */
export const openCtoState = async (databasePath: string): Promise<CtoStateReader> => {
  const { default: Database } = await import("better-sqlite3");
  const withDb = <T>(read: (db: InstanceType<typeof Database>) => T): T => {
    const db = new Database(databasePath, { readonly: true, fileMustExist: true });
    try { return read(db); } finally { db.close(); }
  };
  const recordOf = (db: InstanceType<typeof Database>, p: ProjectRow): CtoRecord => {
    const id = p.project_id;
    const get = <T>(sql: string, ...params: unknown[]): T | undefined => db.prepare(sql).get(...params) as T | undefined;
    const repositories = db.prepare(`SELECT repository_id AS repositoryId, identity, checkout_path AS checkoutPath FROM repositories WHERE project_id = ? ORDER BY repository_id`).all(id) as CtoRepository[];
    const binding = get<{ generation: number; locator: string | null; pid: number | null; startedAt: string | null; workdir: string | null }>(
      `SELECT a.binding_generation AS generation, tb.target_locator AS locator, s.os_pid AS pid, s.os_process_started_at AS startedAt, s.workdir AS workdir
         FROM assignments a JOIN conversational_actors c ON c.actor_id = a.actor_id
         LEFT JOIN sessions s ON s.session_id = c.current_session_id
         LEFT JOIN actor_target_bindings tb ON tb.target_actor_id = a.actor_id
        WHERE a.project_id = ? AND a.role = 'PRIMARY_CTO' AND a.status = 'ACTIVE'`, id);
    const entitlement = get<{ sessionUuid: string; actorId: string; room: string }>(
      `SELECT session_uuid AS sessionUuid, buzz_actor_id AS actorId, buzz_address AS room FROM canonical_session_entitlements WHERE project_id = ?`, id);
    const claimed = get<{ sessionUuid: string; actorId: string; room: string }>(
      `SELECT to_session_uuid AS sessionUuid, buzz_actor_id AS actorId, buzz_address AS room FROM canonical_entitlement_transfers
        WHERE project_id = ? AND claimed_at IS NOT NULL ORDER BY claimed_binding_generation DESC, claimed_at DESC, transfer_id DESC LIMIT 1`, id);
    const provisioning = get<{ status: string; allocation: string; steps: string }>(
      `SELECT status, allocation_json AS allocation, steps_json AS steps FROM resident_project_provisioning
        WHERE project_id = ? ORDER BY status = 'RETIRED', updated_at DESC, run_id DESC LIMIT 1`, id);
    let allocation: Record<string, unknown> | null = null;
    if (provisioning) {
      const parsed = JSON.parse(provisioning.allocation) as Record<string, unknown>;
      const bound = (JSON.parse(provisioning.steps) as { roomBinding?: { roomId?: string } }).roomBinding?.roomId;
      allocation = typeof parsed["sessionUuid"] === "string" ? { ...parsed, ...(bound ? { roomId: bound } : {}) } : null;
    }
    const locator = binding?.locator && UUID.test(binding.locator) ? binding.locator : null;
    // #1445 — with no ACTIVE binding, the newest binding's runtime, when its target is the conversation named below.
    const newest = binding ? undefined : get<{ locator: string | null; pid: number | null; startedAt: string | null; workdir: string | null }>(
      `SELECT tb.target_locator AS locator, s.os_pid AS pid, s.os_process_started_at AS startedAt, s.workdir AS workdir
         FROM assignments a JOIN conversational_actors c ON c.actor_id = a.actor_id
         LEFT JOIN sessions s ON s.session_id = c.current_session_id
         LEFT JOIN actor_target_bindings tb ON tb.target_actor_id = a.actor_id
        WHERE a.project_id = ? AND a.role = 'PRIMARY_CTO' ORDER BY a.binding_generation DESC LIMIT 1`, id);
    const room = claimed?.room ?? entitlement?.room ?? (typeof allocation?.["roomId"] === "string" ? allocation["roomId"] as string : null);
    const last = room ? get<{ at: number | null }>(
      `SELECT MAX(json_extract(e.payload_json, '$.created_at')) AS at FROM buzz_events e, json_each(json_extract(e.payload_json, '$.tags')) t
        WHERE json_extract(t.value, '$[0]') = 'h' AND json_extract(t.value, '$[1]') = ?`, room) : undefined;
    const conversation = locator ?? claimed?.sessionUuid ?? entitlement?.sessionUuid ??
      (typeof allocation?.["sessionUuid"] === "string" ? allocation["sessionUuid"] as string : null);
    return {
      projectId: id,
      name: p.name,
      retiredAt: p.retired_at,
      kind: provisioning ? "resident" : entitlement ? "canonical" : "none",
      repositories,
      conversation,
      generation: binding?.generation ?? null,
      session: binding ? { pid: binding.pid, startedAt: binding.startedAt, workdir: binding.workdir } : null,
      lastSession: newest && conversation !== null && newest.locator === conversation
        ? { pid: newest.pid, startedAt: newest.startedAt, workdir: newest.workdir }
        : null,
      room,
      actorId: claimed?.actorId ?? entitlement?.actorId ?? null,
      resident: provisioning ? { status: provisioning.status, allocation } : null,
      lastBuzzAt: typeof last?.at === "number" ? new Date(last.at * 1000).toISOString() : null,
    };
  };
  return {
    projects: () => withDb((db) => (db.prepare(`SELECT project_id, name, retired_at FROM projects WHERE retired_at IS NULL ORDER BY name, project_id`).all() as ProjectRow[]).map((p) => recordOf(db, p))),
    project: (projectId) => withDb((db) => {
      const row = db.prepare(`SELECT project_id, name, retired_at FROM projects WHERE project_id = ?`).get(projectId) as ProjectRow | undefined;
      return row ? recordOf(db, row) : null;
    }),
    openRuns: (projectId) => withDb((db) => (db.prepare(
      `SELECT run_id AS runId, state, kind FROM runs WHERE (project_id = ? OR owner_role_key = ?) AND state NOT IN ('COMPLETED','FAILED','CANCELLED') ORDER BY created_at DESC, run_id LIMIT 10`)
      .all(projectId, `PRIMARY_CTO:${projectId}`) as Array<{ runId: string; state: string; kind: string }>)),
    queuedMessages: (projectId) => withDb((db) => (db.prepare(
      `SELECT message_id AS id FROM outbox WHERE role_key = ? AND kind IN ('OWNER_MESSAGE','PEER_MESSAGE') AND status IN ('PENDING','SENT') ORDER BY created_at, rowid`)
      .all(`PRIMARY_CTO:${projectId}`) as Array<{ id: string }>).map((row) => row.id)),
    roleScope: (projectId, extra) => withDb((db) => ctoRoleScope(<T>(sql: string, params: readonly unknown[]) => db.prepare(sql).all(...params) as T[], projectId, extra)),
    pendingTransfer: (projectId) => withDb((db) => (db.prepare(
      `SELECT from_session_uuid AS "from", to_session_uuid AS "to" FROM canonical_entitlement_transfers
        WHERE project_id = ? AND claimed_at IS NULL AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`)
      .get(projectId) as { from: string; to: string } | undefined) ?? null),
    ledger: (projectId) => {
      try {
        return withDb((db) => ({
          items: db.prepare(`SELECT id, title, node, flow, pr_number AS pr, due_at AS due FROM work_items WHERE project_id = ? AND state = 'open' ORDER BY id`)
            .all(projectId) as LedgerRead["items"],
          steps: db.prepare(`SELECT s.id, s.node, s.started_at AS startedAt, s.again_at AS againAt, s.note FROM work_steps s JOIN work_items i ON i.id = s.item_id
              WHERE i.project_id = ? AND s.ended_at IS NULL ORDER BY s.started_at`).all(projectId) as LedgerRead["steps"],
        }));
      } catch (error) { return error instanceof Error ? error.message : String(error); }
    },
  };
};

interface HandoverRow {
  conversation: string; project_id: string; next_conversation: string; pid: number | null; start_token: string | null; tmux: string | null;
  transcript: string; socket: string | null; open_json: string; created_at: string; moved_at: string | null; finished_at: string | null; finish_reason: string | null;
}
const handoverOf = (row: HandoverRow): HandoverRecord => ({
  conversation: row.conversation, projectId: row.project_id, next: row.next_conversation, pid: row.pid, startToken: row.start_token, tmux: row.tmux,
  transcript: row.transcript, socket: row.socket, open: (JSON.parse(row.open_json) as string[]), createdAt: row.created_at, movedAt: row.moved_at, finishedAt: row.finished_at,
  finishReason: row.finish_reason,
});

/** `cto_handovers`, written straight to ACP's database (the table has no trigger): one short connection per call. */
export const openHandoverStore = async (databasePath: string): Promise<HandoverStore> => {
  const { default: Database } = await import("better-sqlite3");
  const withDb = <T>(work: (db: InstanceType<typeof Database>) => T): T => {
    const db = new Database(databasePath, { fileMustExist: true });
    try { db.pragma("busy_timeout = 10000"); return work(db); } finally { db.close(); }
  };
  return {
    get: (conversation) => withDb((db) => {
      const row = db.prepare("SELECT * FROM cto_handovers WHERE conversation = ?").get(conversation) as HandoverRow | undefined;
      return row ? handoverOf(row) : null;
    }),
    record: (row) => withDb((db) => {
      // A new start of the same old conversation whose role never moved opens its record again: a first switch that never
      // finished (closed after the half hour) must not keep the follower from the second.
      db.prepare(`INSERT INTO cto_handovers (conversation, project_id, next_conversation, pid, start_token, tmux, transcript, socket, open_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(conversation) DO UPDATE SET next_conversation = excluded.next_conversation, pid = excluded.pid, start_token = excluded.start_token,
            tmux = excluded.tmux, transcript = excluded.transcript, socket = excluded.socket, open_json = excluded.open_json, created_at = excluded.created_at,
            finished_at = NULL, finish_reason = NULL, told_json = '[]'
          WHERE cto_handovers.moved_at IS NULL`)
        .run(row.conversation, row.projectId, row.next, row.pid, row.startToken, row.tmux, row.transcript, row.socket, JSON.stringify(row.open), row.createdAt);
    }),
    moved: (conversation, at) => withDb((db) => { db.prepare("UPDATE cto_handovers SET moved_at = ? WHERE conversation = ? AND moved_at IS NULL").run(at, conversation); }),
    remove: (conversation) => withDb((db) => { db.prepare("DELETE FROM cto_handovers WHERE conversation = ? AND moved_at IS NULL").run(conversation); }),
    ended: (conversation, reason) => withDb((db) => {
      db.prepare("UPDATE cto_handovers SET finish_reason = ? WHERE conversation = ? AND finished_at IS NULL").run(reason, conversation);
    }),
    tmuxClosed: (conversation) => withDb((db) => { db.prepare("UPDATE cto_handovers SET tmux = NULL WHERE conversation = ?").run(conversation); }),
    unfinished: (projectId) => withDb((db) => (db.prepare("SELECT * FROM cto_handovers WHERE project_id = ? AND finished_at IS NULL ORDER BY created_at")
      .all(projectId) as HandoverRow[]).map(handoverOf)),
    earlier: (projectId) => withDb((db) => {
      // Every switch is a transfer of the role; those from before cto_handovers existed are recorded there alone.
      const rows = db.prepare(`SELECT from_session_uuid AS conversation, to_session_uuid AS next, claimed_at AS at FROM canonical_entitlement_transfers
        WHERE project_id = ? AND claimed_at IS NOT NULL ORDER BY claimed_at`).all(projectId) as Array<{ conversation: string; next: string; at: string }>;
      return rows.map((row) => ({ conversation: row.conversation, from: rows.find((one) => one.next === row.conversation)?.at ?? null, to: row.at }));
    }),
  };
};

/**
 * The daemon requests `agentctl cto` makes, over the work socket and without a token (src/cto/handover-daemon.ts): the
 * transfer as `cto.transfer`, every other method as `cto.operator`.
 */
export const workSocketOperator = (socketPath: string, timeoutMs = 30_000): CtoOperator => ({
  request: (method, params = {}, idempotencyKey) => new Promise((resolveAnswer) => {
    const body = method === "canonicalCto.transfer" ? { method: "cto.transfer", params }
      : method === "canonicalCto.cancelTransfer" ? { method: "cto.cancelTransfer", params }
      : { method: "cto.operator", params: { method, params, ...(idempotencyKey ? { idempotencyKey } : {}) } };
    const failed = (why: string): void => resolveAnswer({ allowed: false, reasonCode: "DAEMON_UNREACHABLE", message: why, evidence: {} } as unknown as Decision<unknown>);
    let text = "";
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => { socket.destroy(); failed(`the daemon did not answer on ${socketPath} within ${timeoutMs / 1000}s`); }, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(body)}\n`));
    socket.on("data", (chunk: string) => { text += chunk; });
    socket.on("error", (error) => { clearTimeout(timer); failed(`the daemon cannot be reached on ${socketPath}: ${error.message}`); });
    socket.on("close", () => {
      clearTimeout(timer);
      try { resolveAnswer(JSON.parse(text.trim().split("\n")[0] ?? "") as Decision<unknown>); } catch { failed(`the daemon's answer could not be read: ${text.slice(0, 200)}`); }
    });
  }),
});

/** Subprocesses as the command runs them on the host: bounded, no shell, stdout and stderr captured. */
export const hostRunner = (env: Readonly<Record<string, string | undefined>>): CtoExec => (bin, args, options = {}) => {
  const result = spawnSync(bin, [...args], {
    encoding: "utf8", timeout: options.timeoutMs ?? 30_000, maxBuffer: 8_000_000, cwd: options.cwd,
    env: (options.env ?? env) as NodeJS.ProcessEnv, ...(options.input !== undefined ? { input: options.input } : { stdio: ["ignore", "pipe", "pipe"] }),
  });
  return { status: result.error ? null : result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? (result.error ? String(result.error.message) : "") };
};

export const createCtoPorts = async (input: {
  databasePath: string; operator?: CtoOperator; env: Readonly<Record<string, string | undefined>>;
}): Promise<CtoPorts> => {
  const stateDir = join(input.databasePath, "..");
  const home = input.env["HOME"] ?? "";
  const env = { ...input.env, ...launcherPins(stateDir, input.env) };
  const runner = hostRunner(env);
  return {
    home, stateDir, databasePath: input.databasePath, env, operator: workSocketOperator(join(stateDir, "agentcpd.work.sock")), run: runner,
    runAsync: (bin, args, options = {}) => new Promise((resolveRun) => {
      execFile(bin, [...args], { encoding: "utf8", timeout: options.timeoutMs ?? 30_000, maxBuffer: 8_000_000, cwd: options.cwd, env: (options.env ?? env) as NodeJS.ProcessEnv },
        (error, stdout, stderr) => resolveRun({ status: error ? (typeof error.code === "number" ? error.code : null) : 0, stdout: stdout ?? "", stderr: stderr ?? "" }));
    }),
    state: await openCtoState(input.databasePath),
    handovers: await openHandoverStore(input.databasePath),
    ctoProcesses: systemCtoProcessReader(),
    startToken: processStartToken,
    kernelGone: (pid) => {
      try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    },
    signal: (pid, signal) => { process.kill(pid, signal); },
    files: {
      exists: existsSync,
      read: (path) => readFileSync(path, "utf8"),
      // The directory is made first: <state>/cto-refresh does not exist until a handoff is first written, by ACP or by the CTO.
      replace: (path, body, mode = 0o600) => { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`; writeFileSync(tmp, body, { mode }); renameSync(tmp, path); },
      move: (from, to) => { mkdirSync(dirname(to), { recursive: true, mode: 0o700 }); renameSync(from, to); },
      remove: (path) => rmSync(path, { recursive: true, force: true }),
      mtimeMs: (path) => { try { return statSync(path).mtimeMs; } catch { return null; } },
      list: (dir) => { try { return readdirSync(dir); } catch { return []; } },
      tail: (path, maxBytes) => {
        const fd = openSync(path, "r");
        try {
          const size = fstatSync(fd).size;
          const bytes = Buffer.alloc(Math.min(size, maxBytes));
          readSync(fd, bytes, 0, bytes.length, size - bytes.length);
          return bytes.toString("utf8");
        } finally { closeSync(fd); }
      },
      real: (path) => { try { const at = realpathSync(path); return { path: at, directory: statSync(at).isDirectory() }; } catch { return null; } },
    },
    publicKeyOf: (keyFile) => { try { return daemonBuzzSigner(readFileSync(keyFile, "utf8")); } catch { return null; } },
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    newUuid: () => randomUUID(),
    write: (line) => { process.stdout.write(`${JSON.stringify(line)}\n`); },
    node: process.execPath,
    detach: (log) => {
      mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
      const out = openSync(log, "a", 0o600);
      try {
        const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
          detached: true, stdio: ["ignore", out, out], env: { ...process.env, ACP_CTO_FRESH_DETACHED: "1" },
        });
        child.unref();
        return child.pid ?? 0;
      } finally { closeSync(out); }
    },
    scripts: {
      // The packaged copy beside this build, then the source tree (a generation keeps both).
      provisioner: firstExisting([env["ACP_HOST_PROJECT_PROVISIONER"], fileURLToPath(new URL("../host/host-project-provisioner.mjs", import.meta.url)),
        fileURLToPath(new URL("../../scripts/host-project-provisioner.mjs", import.meta.url))]),
    },
  };
};
