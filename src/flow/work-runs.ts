import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { enqueueCeoNotice } from "../ceo/ceo-incident-notices.ts";
import type { Clock } from "../core/clock.ts";
import { processStartedAt } from "../core/process-identity.ts";
import type { Db } from "../db/database.ts";
import { Role, roleKeyFor } from "../domain/types.ts";
import { MessageKind } from "../outbox/envelope.ts";
import type { Outbox } from "../outbox/outbox.ts";
import { probeSessionLiveness, type SessionLiveness } from "../session/session-liveness.ts";
import type { WorkLedger } from "./ledger.ts";
import { currentHolder } from "./step-delivery.ts";

/**
 * `agentctl work run w12.3 -- <command…>` (docs/prd/FLOW_ENGINE_PRD.md §12). A small supervisor, detached in a process group
 * of its own, writes `<state dir>/work-runs/<id>.json` before it starts the command, sends the command's output to
 * `<id>.log` beside it, and at the end writes the exit code and time by rename; then it pokes the work socket if a daemon
 * answers. The files are the truth: the daemon reads the folder at start, on the poke and on every tick. A run whose
 * supervisor is gone without a result ended with its result unknown. Each end is told to the step's holder once, and the
 * files go 14 days after their item closed.
 */

export interface RunRecord {
  id: string;
  step: string;
  argv: string[];
  cwd: string;
  /** The supervisor's pid and start time: the run is running while that process lives. */
  pid: number;
  pidStartedAt: string | null;
  startedAt: string;
  log: string;
  exitCode?: number | null;
  signal?: string | null;
  /** Why the command could not start. */
  error?: string;
  /** The supervisor went without writing a result: when the daemon found it gone. */
  unknown?: boolean;
  endedAt?: string;
}

const TAIL_CHARACTERS = 2_000;
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const POKE_TIMEOUT_MS = 5_000;
const TOLD = "work-run:";

export const workRunsDir = (stateDir: string): string => join(stateDir, "work-runs");

/** A new run's id: its step, the time and a few random letters, so a caller can know it before the run starts. */
export const workRunId = (step: string): string => `${step}-${Date.now()}-${randomBytes(3).toString("hex")}`;

/** Written whole or not at all: a reader never sees half a record. */
const writeRecord = (dir: string, record: RunRecord): void => {
  const temporary = join(dir, `.${record.id}.${process.pid}.tmp`);
  writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  renameSync(temporary, join(dir, `${record.id}.json`));
};

const readRecord = (path: string): RunRecord | null => {
  try {
    const record = JSON.parse(readFileSync(path, "utf8")) as RunRecord;
    return typeof record.id === "string" && typeof record.step === "string" && typeof record.pid === "number" ? record : null;
  } catch {
    return null;
  }
};

/** The last `limit` characters of a file, or what could be read. */
const tailOf = (path: string, limit: number): string => {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return "";
  }
  try {
    const size = fstatSync(fd).size;
    // Four bytes a character at most: enough bytes for `limit` characters of any text.
    const from = Math.max(0, size - limit * 4);
    const buffer = Buffer.alloc(size - from);
    let got = 0;
    while (got < buffer.length) {
      const n = readSync(fd, buffer, got, buffer.length - got, from + got);
      if (n === 0) break;
      got += n;
    }
    return buffer.subarray(0, got).toString("utf8").slice(-limit);
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
};

/** One line to the work socket so a daemon reads the folder now; nothing when none answers. */
const poke = (socketPath: string): Promise<void> =>
  new Promise((resolve) => {
    const socket = createConnection(socketPath);
    const done = (): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve();
    };
    const timer = setTimeout(done, POKE_TIMEOUT_MS);
    socket.once("connect", () => socket.write(`${JSON.stringify({ method: "work.ran", params: {} })}\n`));
    socket.once("data", done);
    socket.once("error", done);
    socket.once("close", done);
  });

/**
 * Starts the supervisor of one run, detached, and answers once it runs: the run's id and its log. The command runs in `cwd`
 * with this process's environment and outlives it.
 */
export const startWorkRun = async (input: { stateDir: string; socketPath: string; step: string; argv: readonly string[]; cwd: string; env?: NodeJS.ProcessEnv; id?: string }): Promise<{ id: string; log: string }> => {
  const dir = workRunsDir(input.stateDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = input.id ?? workRunId(input.step);
  const child = spawn(
    process.execPath,
    [...process.execArgv, fileURLToPath(import.meta.url), "supervise", dir, id, input.step, input.socketPath, "--", ...input.argv],
    { cwd: input.cwd, detached: true, stdio: "ignore", env: input.env ?? process.env },
  );
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref();
  return { id, log: join(dir, `${id}.log`) };
};

/** The supervisor: the record first, then the command, then its end by rename, then the poke. */
const supervise = async (dir: string, id: string, step: string, socketPath: string, argv: string[]): Promise<void> => {
  const log = join(dir, `${id}.log`);
  const record: RunRecord = {
    id, step, argv, cwd: process.cwd(), pid: process.pid, pidStartedAt: processStartedAt(process.pid), startedAt: new Date().toISOString(), log,
  };
  writeRecord(dir, record);
  const out = openSync(log, "a", 0o600);
  const end = await new Promise<Pick<RunRecord, "exitCode" | "signal" | "error">>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(argv[0]!, argv.slice(1), { stdio: ["ignore", out, out], env: process.env });
    } catch (error) {
      resolve({ exitCode: null, signal: null, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => child.kill(signal));
    child.once("error", (error) => resolve({ exitCode: null, signal: null, error: error.message }));
    child.once("exit", (code, signal) => resolve({ exitCode: code, signal }));
  });
  closeSync(out);
  writeRecord(dir, { ...record, ...end, endedAt: new Date().toISOString() });
  await poke(socketPath);
};

const elapsed = (from: string, to: string): string => {
  const seconds = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours}h ${minutes % 60}m` : minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
};

/** The daemon's side: what runs, when each step's last run ended, and the one message each end gives its step's holder. */
export class WorkRuns {
  readonly dir: string;
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #outbox: Outbox;
  readonly #ledger: WorkLedger;
  readonly #liveness: (pid: number, startedAt: string | null) => SessionLiveness;
  readonly #onProblem: (problem: string) => void;
  #running = new Map<string, number>();
  #lastEnd = new Map<string, string>();
  /** When the log of a run still running last grew, by step: a command that keeps writing is at work. */
  #output = new Map<string, string>();
  /** Runs whose end was told, or needs telling to nobody: their item ended. */
  readonly #told = new Set<string>();
  readonly #reported = new Map<string, string>();

  constructor({ stateDir, db, clock, outbox, ledger, liveness = (pid, startedAt) => probeSessionLiveness(pid, startedAt), onProblem = (problem) => process.stderr.write(`work: ${problem}\n`) }: {
    stateDir: string;
    db: Db;
    clock: Clock;
    outbox: Outbox;
    ledger: WorkLedger;
    liveness?: (pid: number, startedAt: string | null) => SessionLiveness;
    onProblem?: (problem: string) => void;
  }) {
    this.dir = workRunsDir(stateDir);
    this.#db = db;
    this.#clock = clock;
    this.#outbox = outbox;
    this.#ledger = ledger;
    this.#liveness = liveness;
    this.#onProblem = onProblem;
  }

  running(step: string): boolean {
    return (this.#running.get(step) ?? 0) > 0;
  }

  lastEnd(step: string): string | null {
    return this.#lastEnd.get(step) ?? null;
  }

  /** When the log of a run of the step that still runs last grew; null when none runs. */
  lastOutput(step: string): string | null {
    return this.#output.get(step) ?? null;
  }

  /** Reads the folder: what runs, what ended (told once), and what is old enough to go. */
  scan(): void {
    let names: string[];
    try {
      names = readdirSync(this.dir).filter((name) => name.endsWith(".json") && !name.startsWith("."));
    } catch {
      names = [];
    }
    const running = new Map<string, number>();
    const lastEnd = new Map<string, string>();
    const output = new Map<string, string>();
    for (const name of names) {
      const path = join(this.dir, name);
      let record = readRecord(path);
      if (record === null) continue;
      try {
        if (record.endedAt === undefined) {
          // Only a process proven gone ends a run: one that cannot be identified is left running.
          if (this.#liveness(record.pid, record.pidStartedAt) !== "DEAD") {
            running.set(record.step, (running.get(record.step) ?? 0) + 1);
            let grew = record.startedAt;
            try {
              grew = new Date(Math.max(Date.parse(record.startedAt), statSync(record.log).mtimeMs)).toISOString();
            } catch {
              // No log yet: it started then.
            }
            if ((output.get(record.step) ?? "") < grew) output.set(record.step, grew);
            continue;
          }
          // Read again: the supervisor may have written its end since.
          const again = readRecord(path);
          record = again?.endedAt !== undefined ? again : { ...record, exitCode: null, signal: null, unknown: true, endedAt: this.#clock.nowIso() };
          if (again?.endedAt === undefined) writeRecord(this.dir, record);
        }
        const endedAt = record.endedAt!;
        if ((lastEnd.get(record.step) ?? "") < endedAt) lastEnd.set(record.step, endedAt);
        this.#tell(record);
        this.#prune(record);
        this.#reported.delete(record.id);
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        if (this.#reported.get(record.id) !== why) {
          this.#reported.set(record.id, why);
          this.#onProblem(`work run ${record.id} could not be read or told, which is tried again on the next tick: ${why}`);
        }
      }
    }
    this.#running = running;
    this.#lastEnd = lastEnd;
    this.#output = output;
  }

  /**
   * Tells the end to the holder of the step, or of the item's open step once it closed; nobody once the item ended. Told means
   * shown or still on its way, read from the outbox on every scan: a row withdrawn before it was shown is followed by another.
   */
  #tell(record: RunRecord): void {
    if (this.#told.has(record.id)) return;
    // A `run` node's run ends its step through the engine (`effects/run.ts`), and the next step says so: told once, there.
    if (this.#db.get("SELECT 1 FROM work_effects WHERE step_id = ? AND kind = 'run'", [record.step])) {
      this.#told.add(record.id);
      return;
    }
    const prefix = `${TOLD}${record.id}:`;
    const rows = this.#db.get<{ all: number; live: number }>(
      `SELECT COUNT(*) AS "all", COALESCE(SUM(status NOT IN ('REJECTED','EXPIRED')), 0) AS live FROM outbox WHERE idempotency_key >= ? AND idempotency_key < ?`,
      [prefix, `${prefix.slice(0, -1)};`],
    )!;
    if (rows.live > 0) return;
    const target = this.#db.get<{ id: string; node: string; role_key: string | null; item_id: number; project_id: string }>(
      `SELECT s.id, s.node, s.role_key, s.item_id, i.project_id FROM work_steps s JOIN work_items i ON i.id = s.item_id
        WHERE s.ended_at IS NULL AND s.item_id = (SELECT item_id FROM work_steps WHERE id = ?)`,
      [record.step],
    );
    if (!target) {
      // An item that ended needs it no more; one that waits for others with no step of its own is told once it has one.
      if (this.#db.get("SELECT 1 FROM work_items WHERE id = (SELECT item_id FROM work_steps WHERE id = ?) AND state <> 'open'", [record.step])) this.#told.add(record.id);
      return;
    }
    const ctoKey = roleKeyFor(Role.PRIMARY_CTO, { projectId: target.project_id });
    const roleKey = target.role_key ?? (this.#db.get("SELECT 1 FROM assignments WHERE role_key = ? LIMIT 1", [ctoKey]) ? ctoKey : roleKeyFor(Role.CEO));
    const holder = currentHolder(this.#db, roleKey);
    // Nobody holds the role: told to the next holder, on a later tick.
    if (holder === null) return;
    const result = record.unknown === true ? "ended without a result: its supervisor is gone, so the exit code is unknown"
      : record.error !== undefined ? `could not start: ${record.error}`
        : `ended with exit code ${record.exitCode ?? `none (signal ${record.signal ?? "unknown"})`}`;
    const tail = tailOf(record.log, TAIL_CHARACTERS);
    const text = [
      `[work run ${record.id}] ${record.step}: ${record.argv.join(" ").slice(0, 300)}`,
      `${result}, after ${elapsed(record.startedAt, record.endedAt!)}.${target.id === record.step ? "" : ` ${record.step} has closed since; the item's open step is ${target.id}.`}`,
      `log: ${record.log}`,
      ...(tail === "" ? ["the log is empty"] : [`last ${TAIL_CHARACTERS.toLocaleString("en-US")} characters of the log:`, tail]),
    ].join("\n");
    const payload = { workStep: target.id, runs: [record.id], item: `w${target.item_id}`, project: target.project_id, node: target.node, text };
    // A row withdrawn before it was shown (its step closed, its holder changed) is followed by one with a key of its own.
    const key = `${prefix}${holder.generation}:${holder.sessionId}:${target.id}:${rows.all}`;
    const queued = roleKey === roleKeyFor(Role.CEO)
      ? enqueueCeoNotice(this.#outbox, { roleKey, bindingGeneration: holder.generation, sessionId: holder.sessionId }, { idempotencyKey: key, runId: null, payload })
      : this.#outbox.enqueue({ idempotencyKey: key, roleKey, bindingGeneration: holder.generation, targetSessionId: holder.sessionId, runId: null, kind: MessageKind.WORK_STEP, payload });
    if (!queued.allowed) throw new Error(queued.message);
  }

  /** An ended run's files go 14 days after its item closed. */
  #prune(record: RunRecord): void {
    const item = this.#ledger.get(Number(/^w(\d+)\./.exec(record.step)?.[1] ?? NaN));
    if (item === null || item.state === "open" || this.#clock.now().getTime() - Date.parse(item.updatedAt) < KEEP_MS) return;
    rmSync(join(this.dir, `${record.id}.json`), { force: true });
    rmSync(record.log, { force: true });
  }
}

// As a program: the supervisor of one run.
if (process.argv[2] === "supervise" && process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , , dir, id, step, socketPath, separator, ...argv] = process.argv;
  if (dir === undefined || id === undefined || step === undefined || socketPath === undefined || separator !== "--" || argv.length === 0) {
    process.stderr.write("usage: work-runs supervise <dir> <id> <step> <socket> -- <command…>\n");
    process.exitCode = 2;
  } else {
    void supervise(dir, id, step, socketPath, argv);
  }
}
