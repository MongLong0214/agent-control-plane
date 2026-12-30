import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { cpus, freemem } from "node:os";
import { promisify } from "node:util";

import { z } from "zod";

import type { Clock } from "../core/clock.ts";
import { allow, deny, type Decision } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { Db } from "../db/database.ts";
import type { WorkLedger } from "../flow/ledger.ts";
import type { StepDelivery } from "../flow/step-delivery.ts";
import {
  DEFAULT_AT_ONCE,
  DEFAULT_PRIORITY,
  GB,
  NO_PROJECT,
  PEAK_RUNS,
  SWAP_GROWTH_CRITICAL,
  classOf,
  decide,
  expectedPeak,
  expectedRun,
  kindOf,
  queueOrder,
  roomNow,
  type JobClass,
  type LoadSettings,
  type Machine,
  type WaitCode,
} from "./load-policy.ts";

/**
 * Load control on the daemon's side (docs/prd/FLOW_ENGINE_PRD.md §9.3), over `agentcpd.work.sock`. `heavy` asks every two
 * seconds until it is told to start, beats while its job runs and says when it ended. What runs is held in memory and rebuilt
 * from the beats after a restart; finished jobs, a machine reading a minute and the CEO's settings are in the database.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** A waiting caller that has not asked for this long has gone. */
const ASK_GONE_MS = 10 * SECOND;
/** From the first request on: every running job beats well within it. */
const SETTLE_MS = 10 * SECOND;
/** A job not heard from for longer is not signalled: its heavy may be gone and its pid another process's. */
const HEARD_MS = 10 * SECOND;
const CPU_WINDOW_MS = 30 * SECOND;
const SWAP_WINDOW_MS = 10 * MINUTE;
const CALL_AFTER_MS = 5 * MINUTE;
const CALL_EVERY_MS = 60 * MINUTE;
const FOLLOW_AFTER_MS = 15 * MINUTE;
const KEEP_MS = 30 * 24 * 60 * MINUTE;
const ROOM_IDLE = 0.4;
/** A running job with no beat for this long is over: its heavy was killed and its pid may be another process's now. */
const BEAT_GONE_MS = 2 * MINUTE;
/** The machine is read every two seconds while anything runs or waits, else once a minute; a first ask wants it fresh. */
const IDLE_READ_MS = MINUTE;
const FRESH_MS = 5 * SECOND;
const FRONT_CALL_MS = 20 * MINUTE;
const ORIGIN = "load:";

/** One raw reading; the service turns readings into idle share and swap growth. */
export interface MachineReading {
  free: number;
  pressure: Machine["pressure"];
  swap: number;
  /** Cumulative CPU time of all cores; null when it cannot be read. */
  cpu: { idle: number; total: number } | null;
}

export interface MachinePort {
  read(): Promise<MachineReading>;
}

const exec = promisify(execFile);

/** macOS: the kernel's own free percentage and pressure level; elsewhere the free page list and no pressure. */
export const systemMachine = (): MachinePort => ({
  async read() {
    const times = cpus().map((cpu) => cpu.times);
    const cpu = times.length === 0 ? null : {
      idle: times.reduce((sum, t) => sum + t.idle, 0),
      total: times.reduce((sum, t) => sum + t.user + t.nice + t.sys + t.idle + t.irq, 0),
    };
    try {
      const [pressure, sysctl] = await Promise.all([
        exec("memory_pressure", [], { encoding: "utf8", timeout: 5_000 }),
        exec("sysctl", ["-n", "hw.memsize", "kern.memorystatus_vm_pressure_level", "vm.swapusage"], { encoding: "utf8", timeout: 5_000 }),
      ]);
      const [memsize, level] = sysctl.stdout.split("\n").map((line) => Number.parseInt(line, 10));
      const percent = Number(/System-wide memory free percentage:\s*(\d+)%/u.exec(pressure.stdout)?.[1] ?? NaN);
      const swap = /used = ([\d.]+)([MG])/u.exec(sysctl.stdout);
      if (!Number.isFinite(percent) || !Number.isFinite(memsize)) throw new Error("unreadable");
      return {
        free: Math.round((memsize! * percent) / 100),
        pressure: level === 4 ? "critical" : level === 2 ? "warn" : "normal",
        swap: swap ? Number(swap[1]) * (swap[2] === "G" ? GB : 1024 ** 2) : 0,
        cpu,
      };
    } catch {
      return { free: freemem(), pressure: "normal", swap: 0, cpu };
    }
  },
});

const alivePid = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const job = z.string().regex(/^[\w.-]{1,64}$/u, "a job is named like j1234");
const identity = {
  job,
  pid: z.number().int().positive(),
  cwd: z.string().min(1).max(4096),
  argv: z.array(z.string().max(4096)).min(1).max(256),
  priority: z.string().max(32).optional(),
  estimate: z.number().positive().optional(),
  redo: z.boolean().optional(),
  since: z.number().nonnegative(),
  /** ACP_PROJECT_ID of the caller; it wins over the directory. */
  project: z.string().trim().min(1).max(200).optional(),
  /** The git common directory of `cwd`, found by the caller so the daemon runs no git. */
  gitDir: z.string().min(1).max(4096).optional(),
};
const projectRef = z.string().trim().min(1);

const requests = {
  "load.ask": z.object(identity).strict(),
  "load.beat": z.object({ ...identity, footprint: z.number().nonnegative(), peak: z.number().nonnegative(), startedAt: z.number().nonnegative() }).strict(),
  "load.end": z.object({
    ...identity,
    peak: z.number().nonnegative(),
    startedAt: z.number().nonnegative(),
    exit: z.number().int().nullable(),
    waited: z.number().nonnegative(),
    why: z.string().max(400).nullable(),
    /** The code of the longest reason; `why` is its text, whose numbers differ each time. */
    code: z.string().max(40).nullable().optional(),
  }).strict(),
  "load.status": z.object({}).strict(),
  "load.set": z.object({ at_once: z.number().int().min(1).max(64) }).strict(),
  "load.project": z.object({ project: projectRef, priority: z.number().int().min(0).max(99).optional(), cap: z.number().int().min(1).max(64).nullable().optional() }).strict(),
  "load.move": z.object({ job }).strict(),
  "load.hold": z.object({ project: projectRef.optional() }).strict(),
  "load.release": z.object({ project: projectRef.optional() }).strict(),
  "load.stop": z.object({ job }).strict(),
} as const;

export type LoadMethod = keyof typeof requests;
export const LOAD_METHODS = Object.keys(requests) as LoadMethod[];
export const isLoadMethod = (method: unknown): method is LoadMethod => typeof method === "string" && Object.hasOwn(requests, method);

type Identity = z.infer<typeof requests["load.ask"]>;

interface Job {
  job: string;
  pid: number;
  project: string | null;
  kind: string;
  cls: JobClass;
  redo: boolean;
  since: number;
  expectedPeak: number;
  expectedRun: number | null;
}

interface Waiting extends Job {
  lastAsk: number;
  code: WaitCode | null;
  reason: string | null;
  cpuSince: number | null;
  /** From when its wait counts as something to call the CEO for: his own hold or cap is not. */
  from: number;
  /** Time it waited since then while the CPU was 40 % idle and its memory free. */
  roomMs: number;
}

interface Running extends Job {
  startedAt: number;
  footprint: number;
  /** The footprint known when the machine was last read: what of its memory that reading already counts as used. */
  readAs: number;
  peak: number;
  lastBeat: number;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const orderKey = (job: Pick<Job, "job" | "since">): string => `${job.job}@${job.since}`;

export class LoadService {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #machine: MachinePort;
  readonly #ledger: Pick<WorkLedger, "add" | "edit" | "get"> | null;
  readonly #delivery: Pick<StepDelivery, "deliverOpenSteps"> | null;
  readonly #alive: (pid: number) => boolean;
  readonly #kill: (pid: number, signal: NodeJS.Signals) => void;
  /** When the first job was heard from: a daemon opens its socket seconds after it made this service. */
  #heardAt: number | null = null;
  readonly #waiting = new Map<string, Waiting>();
  readonly #running = new Map<string, Running>();
  readonly #projects = new Map<string, { project: string | null; at: number }>();
  #cpu: { at: number; idle: number; total: number }[] = [];
  #swap: { at: number; swap: number }[] = [];
  #reading: Machine | null = null;
  #lastSample = 0;
  #pressuredSince: number | null = null;
  #timers: NodeJS.Timeout[] = [];
  #sampling = false;

  constructor({ db, clock, machine = systemMachine(), ledger = null, delivery = null, alive = alivePid, kill = (pid, signal) => process.kill(pid, signal) }: {
    db: Db;
    clock: Clock;
    machine?: MachinePort;
    /** Where the CEO's item goes; none, and nobody is called. */
    ledger?: Pick<WorkLedger, "add" | "edit" | "get"> | null;
    delivery?: Pick<StepDelivery, "deliverOpenSteps"> | null;
    alive?: (pid: number) => boolean;
    kill?: (pid: number, signal: NodeJS.Signals) => void;
  }) {
    this.#db = db;
    this.#clock = clock;
    this.#machine = machine;
    this.#ledger = ledger;
    this.#delivery = delivery;
    this.#alive = alive;
    this.#kill = kill;
  }

  start(): void {
    if (this.#timers.length > 0) return;
    const quietly = (what: string, run: () => unknown): void => {
      Promise.resolve().then(run).catch((error: unknown) => {
        process.stderr.write(`load: the ${what} pass failed and runs again: ${error instanceof Error ? error.message : String(error)}\n`);
      });
    };
    const every = (ms: number, what: string, run: () => unknown): void => {
      const timer = setInterval(() => quietly(what, run), ms);
      timer.unref();
      this.#timers.push(timer);
    };
    every(2 * SECOND, "sample", async () => {
      const busy = this.#running.size > 0 || this.#waiting.size > 0;
      if (busy || this.#clock.now().getTime() - this.#lastSample >= IDLE_READ_MS) await this.#sampleOnce();
      if (busy) this.sweep();
    });
    every(MINUTE, "minute", () => this.minute());
    quietly("sample", () => this.#sampleOnce());
  }

  async #sampleOnce(): Promise<void> {
    if (this.#sampling) return;
    this.#sampling = true;
    try {
      await this.sample();
    } finally {
      this.#sampling = false;
    }
  }

  stop(): void {
    for (const timer of this.#timers) clearInterval(timer);
    this.#timers = [];
  }

  handle(method: unknown, params: unknown): Decision<unknown> {
    if (!isLoadMethod(method)) return deny(ReasonCode.INVALID_ARGUMENT, `unknown load method ${String(method)}; one of ${LOAD_METHODS.join(", ")}`);
    const parsed = requests[method].safeParse(params ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      return deny(ReasonCode.INVALID_ARGUMENT, `${issue.path.join(".") || "request"}: ${issue.message}`);
    }
    const p = parsed.data as Record<string, unknown>;
    switch (method) {
      case "load.ask": return this.#ask(p as Identity);
      case "load.beat": return this.#beat(p as Identity & { footprint: number; peak: number; startedAt: number });
      case "load.end": return this.#end(p as Identity & { peak: number; startedAt: number; exit: number | null; waited: number; why: string | null; code?: string | null });
      case "load.status": return allow(ReasonCode.OK, this.status());
      case "load.set": return this.#change(`at_once=${String(p["at_once"])}`, () => this.#put("at_once", String(p["at_once"])));
      case "load.project": return this.#setProject(p["project"] as string, p["priority"] as number | undefined, p["cap"] as number | null | undefined);
      case "load.move": return this.#moveFirst(p["job"] as string);
      case "load.hold": return this.#hold(p["project"] as string | undefined, true);
      case "load.release": return this.#hold(p["project"] as string | undefined, false);
      case "load.stop": return this.#stopJob(p["job"] as string);
    }
  }

  // ---- jobs -------------------------------------------------------------------------------------------------------

  #ask(p: Identity): Decision<unknown> {
    const now = this.#clock.now().getTime();
    this.#claim(p);
    if (this.#running.has(p.job)) return allow(ReasonCode.OK, { start: true });
    const idle = this.#running.size === 0 && this.#waiting.size === 0;
    const known = this.#waiting.get(p.job);
    const entry: Waiting = known ?? { ...this.#describe(p), lastAsk: now, from: p.since, code: null, reason: null, cpuSince: null, roomMs: 0 };
    entry.lastAsk = now;
    this.#waiting.set(p.job, entry);
    // After a quiet spell the reading may be a minute old: the caller asks again in two seconds, on a fresh one.
    if ((idle || this.#sampling) && now - this.#lastSample > FRESH_MS) {
      void this.#sampleOnce().catch(() => undefined);
      return allow(ReasonCode.OK, { start: false, code: "reading", reason: "reading the machine", position: 1 });
    }
    this.#evaluate(now, p.job);
    if (this.#running.has(p.job)) return allow(ReasonCode.OK, { start: true });
    const ordered = queueOrder([...this.#waiting.values()], this.#settings());
    return allow(ReasonCode.OK, {
      start: false,
      code: entry.code ?? "no_reading",
      reason: entry.reason ?? "no machine reading yet",
      position: ordered.findIndex((job) => job.job === p.job) + 1,
    });
  }

  #beat(p: Identity & { footprint: number; peak: number; startedAt: number }): Decision<unknown> {
    this.#claim(p);
    let entry = this.#running.get(p.job);
    // A daemon that restarted, or that took the job for over, learns what runs from the beats.
    if (!entry) {
      this.#waiting.delete(p.job);
      entry = { ...this.#describe(p), startedAt: p.startedAt, footprint: 0, readAs: 0, peak: 0, lastBeat: 0 };
      this.#running.set(p.job, entry);
    }
    entry.lastBeat = this.#clock.now().getTime();
    entry.footprint = p.footprint;
    entry.peak = Math.max(entry.peak, p.peak, p.footprint);
    return allow(ReasonCode.OK, { known: true });
  }

  #end(p: Identity & { peak: number; startedAt: number; exit: number | null; waited: number; why: string | null; code?: string | null }): Decision<unknown> {
    this.#claim(p);
    const entry = this.#running.get(p.job) ?? { ...this.#describe(p), startedAt: p.startedAt, footprint: 0, readAs: 0, peak: 0, lastBeat: 0 };
    this.#record(entry, { peak: Math.max(entry.peak, p.peak), exit: p.exit, waited: p.waited, why: p.why, code: p.code ?? null, startedAt: p.startedAt });
    this.#running.delete(p.job);
    this.#waiting.delete(p.job);
    return allow(ReasonCode.OK, { recorded: true });
  }

  /** A pid is used again: an entry under the same job id that arrived at another time is another job, and it is over. */
  #claim(p: Identity): void {
    this.#heardAt ??= this.#clock.now().getTime();
    const running = this.#running.get(p.job);
    if (running && running.since !== p.since) {
      this.#record(running, { peak: running.peak, exit: null, waited: 0, why: null, startedAt: running.startedAt });
      this.#running.delete(p.job);
    }
    if (this.#waiting.get(p.job)?.since !== p.since) this.#waiting.delete(p.job);
  }

  #describe(p: Identity): Job {
    // A name no project has would keep every item about its jobs from the CEO.
    const named = p.project !== undefined && this.#db.get("SELECT 1 FROM projects WHERE project_id = ? AND retired_at IS NULL", [p.project]) !== undefined;
    const project = named ? p.project! : this.projectOf(p.cwd, p.gitDir);
    const kind = kindOf(p.argv);
    return {
      job: p.job,
      pid: p.pid,
      project,
      kind,
      cls: classOf(p.priority, p.estimate),
      redo: p.redo === true,
      since: p.since,
      ...this.#expected(project, kind),
    };
  }

  /** What a job of this kind is expected to take, from the last runs recorded. */
  #expected(project: string | null, kind: string): Pick<Job, "expectedPeak" | "expectedRun"> {
    const last = this.#db.all<{ peak_bytes: number; ran_s: number }>(
      "SELECT peak_bytes, ran_s FROM load_jobs WHERE project_id IS ? AND kind = ? AND exit_code IS NOT NULL ORDER BY ended_at DESC, id DESC LIMIT ?",
      [project, kind, PEAK_RUNS],
    );
    return { expectedPeak: expectedPeak(last.map((row) => row.peak_bytes)), expectedRun: expectedRun(last.map((row) => row.ran_s * SECOND)) };
  }

  #record(job: Job, end: { peak: number; exit: number | null; waited: number; why: string | null; code?: string | null; startedAt: number }): void {
    const now = this.#clock.now().getTime();
    // A job taken for over that comes back and ends has its real end recorded in the same row.
    this.#db.run(
      `INSERT INTO load_jobs (job, project_id, kind, class, waited_s, wait_code, wait_why, ran_s, peak_bytes, exit_code, arrived_at, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (job, arrived_at) DO UPDATE SET waited_s = max(waited_s, excluded.waited_s), wait_code = coalesce(excluded.wait_code, wait_code), wait_why = coalesce(excluded.wait_why, wait_why),
         ran_s = excluded.ran_s, peak_bytes = max(peak_bytes, excluded.peak_bytes), exit_code = excluded.exit_code, ended_at = excluded.ended_at`,
      [job.job, job.project, job.kind, job.cls, end.waited, end.code ?? null, end.why, Math.max(0, (now - end.startedAt) / SECOND), Math.round(end.peak), end.exit, iso(job.since), iso(end.startedAt), iso(now)],
    );
    // The ones of its kind that wait are judged by this run too.
    for (const entry of this.#waiting.values()) {
      if (entry.project === job.project && entry.kind === job.kind) Object.assign(entry, this.#expected(entry.project, entry.kind));
    }
  }

  /**
   * Starts the job that asks when the policy starts it, counted as running before anyone else asks. Another one the policy
   * would start has its place kept and is told when it asks itself, within two seconds, by what is true then.
   */
  #evaluate(now: number, asking: string): void {
    this.#forgetGone(now);
    const settings = this.#settings();
    if (this.#reading === null) return;
    const settling = this.#heardAt === null || now - this.#heardAt < SETTLE_MS;
    // After a restart the jobs put first ask again one by one: none has gone before all had the time to.
    if (!settling) {
      const live = new Set([...this.#waiting.values()].map(orderKey));
      this.#keepOrder(this.#order().filter((key) => live.has(key)));
    }
    const decision = decide({
      now,
      waiting: [...this.#waiting.values()],
      running: [...this.#running.values()].map((entry) => ({ ...entry, footprint: entry.readAs })),
      machine: this.#reading,
      settings,
      settling,
    });
    if (decision.start.includes(asking)) {
      const entry = this.#waiting.get(asking)!;
      this.#waiting.delete(asking);
      this.#running.set(asking, { ...entry, startedAt: now, footprint: 0, readAs: 0, peak: 0, lastBeat: now });
      this.#keepOrder(this.#order().filter((key) => key !== orderKey(entry)));
    }
    for (const [id, wait] of Object.entries(decision.wait)) {
      const entry = this.#waiting.get(id);
      if (!entry) continue;
      Object.assign(entry, wait);
      entry.cpuSince = wait.code === "cpu" ? (entry.cpuSince ?? now) : null;
      if (wait.code === "held" || wait.code === "project_cap") Object.assign(entry, { from: now, roomMs: 0 });
    }
  }

  #forgetGone(now: number): void {
    for (const [id, entry] of this.#waiting) {
      if (now - entry.lastAsk > ASK_GONE_MS || !this.#alive(entry.pid)) this.#waiting.delete(id);
    }
  }

  /** A running job whose process is gone, or that has not beaten for two minutes, is over. */
  sweep(): void {
    const now = this.#clock.now().getTime();
    this.#forgetGone(now);
    for (const [id, entry] of this.#running) {
      if (this.#alive(entry.pid) && now - entry.lastBeat <= BEAT_GONE_MS) continue;
      this.#record(entry, { peak: entry.peak, exit: null, waited: 0, why: null, startedAt: entry.startedAt });
      this.#running.delete(id);
    }
  }

  // ---- the machine ------------------------------------------------------------------------------------------------

  async sample(): Promise<Machine> {
    const footprints = new Map([...this.#running].map(([id, entry]) => [id, entry.footprint]));
    const raw = await this.#machine.read();
    for (const [id, entry] of this.#running) entry.readAs = footprints.get(id) ?? 0;
    const now = this.#clock.now().getTime();
    if (raw.cpu) this.#cpu = [...this.#cpu.filter((s) => now - s.at <= CPU_WINDOW_MS), { at: now, ...raw.cpu }];
    this.#swap = [...this.#swap.filter((s) => now - s.at <= SWAP_WINDOW_MS), { at: now, swap: raw.swap }];
    const first = this.#cpu[0];
    const last = this.#cpu[this.#cpu.length - 1];
    const span = first && last ? last.total - first.total : 0;
    const machine: Machine = {
      free: raw.free,
      pressure: raw.pressure,
      swapGrowth: Math.max(0, raw.swap - Math.min(...this.#swap.map((s) => s.swap))),
      idle: first && last && span > 0 ? (last.idle - first.idle) / span : null,
    };
    const pressured = machine.pressure !== "normal" || machine.swapGrowth >= SWAP_GROWTH_CRITICAL;
    this.#pressuredSince = pressured ? (this.#pressuredSince ?? now) : null;
    const elapsed = this.#lastSample === 0 ? 0 : now - this.#lastSample;
    const room = roomNow(machine.free, [...this.#running.values()].map((entry) => ({ ...entry, footprint: entry.readAs })));
    for (const entry of this.#waiting.values()) {
      if (machine.idle !== null && machine.idle >= ROOM_IDLE && entry.expectedPeak <= room) entry.roomMs += elapsed;
    }
    this.#lastSample = now;
    this.#reading = machine;
    return machine;
  }

  /** Once a minute: the reading is kept, old rows go, and the CEO is called or told what a change did. */
  minute(): void {
    const now = this.#clock.now().getTime();
    const m = this.#reading;
    if (m !== null) {
      this.#db.run(
        "INSERT OR REPLACE INTO load_machine (at, free_bytes, pressure, swap_bytes, swap_growth, cpu_idle, running, waiting) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [iso(now), Math.round(m.free), m.pressure, Math.round(this.#swap.at(-1)?.swap ?? 0), Math.round(m.swapGrowth), m.idle, this.#running.size, this.#waiting.size],
      );
    }
    const cutoff = iso(now - KEEP_MS);
    this.#db.run("DELETE FROM load_jobs WHERE ended_at < ?", [cutoff]);
    this.#db.run("DELETE FROM load_machine WHERE at < ?", [cutoff]);
    this.#db.run("DELETE FROM load_changes WHERE at < ?", [cutoff]);
    this.#follow(now);
    this.#call(now);
  }

  // ---- the CEO ----------------------------------------------------------------------------------------------------

  /** Something to decide: pressure for five minutes, or a job that waited five minutes with the CPU and its memory free. */
  #call(now: number): void {
    if (this.#ledger === null) return;
    let why: string | null = null;
    let project: string | null = null;
    if (this.#pressuredSince !== null && now - this.#pressuredSince >= CALL_AFTER_MS) {
      why = `memory or swap has been under pressure for ${Math.round((now - this.#pressuredSince) / MINUTE)} minutes`;
      project = [...this.#running.values()].sort((a, b) => b.footprint - a.footprint)[0]?.project ?? null;
    } else {
      const stuck = [...this.#waiting.values()].filter((entry) => now - entry.from >= CALL_AFTER_MS && entry.roomMs >= CALL_AFTER_MS).sort((a, b) => a.since - b.since);
      const front = queueOrder([...this.#waiting.values()], this.#settings()).find((entry) => entry.code !== "held" && entry.code !== "project_cap");
      if (stuck.length > 0) {
        why = `${stuck.length} job(s) waited over 5 minutes while 40 % of the CPU and the memory they need were free: ${stuck.map((entry) => `${entry.job} (${entry.reason ?? "?"})`).join("; ")}`;
        project = stuck.find((entry) => entry.project !== null)?.project ?? null;
      } else if (front && now - front.from >= FRONT_CALL_MS) {
        why = `the front job ${front.job} (${front.kind}) has waited ${Math.round((now - front.from) / MINUTE)} minutes: ${front.reason ?? "?"}`;
        project = front.project;
      }
    }
    if (why === null) return;
    if (this.#db.get("SELECT 1 FROM work_items WHERE origin LIKE ? AND state = 'open'", [`${ORIGIN}%`])) return;
    const last = this.#db.get<{ created_at: string }>("SELECT created_at FROM work_items WHERE origin LIKE ? ORDER BY id DESC LIMIT 1", [`${ORIGIN}%`]);
    if (last && now - Date.parse(last.created_at) < CALL_EVERY_MS) return;
    project ??= [...this.#running.values(), ...this.#waiting.values()].find((entry) => entry.project !== null)?.project
      ?? this.#db.get<{ project_id: string }>("SELECT project_id FROM projects WHERE retired_at IS NULL ORDER BY created_at, project_id LIMIT 1")?.project_id
      ?? null;
    if (project === null) return;
    const pending = this.#db.all<{ id: number; line: string }>("SELECT id, line FROM load_changes WHERE line IS NOT NULL AND attached_at IS NULL ORDER BY id");
    const request = [
      `Load: ${why}.`,
      "",
      this.#hourNumbers(now),
      ...(pending.length > 0 ? ["", "After earlier changes:", ...pending.map((row) => `- ${row.line}`)] : []),
      "",
      "Change what needs changing with agentctl load (set at_once=N, project <p> priority=N cap=N, move <job> first, hold/release [<p>], stop <job>), and answer with what you changed, or that nothing needs changing.",
    ].join("\n");
    const added = this.#ledger.add({ projectId: project, title: `Load: ${why}`.slice(0, 120), request, flow: "decide", origin: `${ORIGIN}${iso(now)}` });
    if (!added.allowed) {
      process.stderr.write(`load: the item for the CEO was not added: ${added.message}\n`);
      return;
    }
    for (const row of pending) this.#db.run("UPDATE load_changes SET attached_at = ? WHERE id = ?", [iso(now), row.id]);
    this.#deliver();
  }

  /** Fifteen minutes after a change: waits, pressure and failures of the fifteen minutes before and after, on the open item. */
  #follow(now: number): void {
    for (const change of this.#db.all<{ id: number; at: string; change: string }>("SELECT id, at, change FROM load_changes WHERE line IS NULL AND at <= ? ORDER BY id", [iso(now - FOLLOW_AFTER_MS)])) {
      const at = Date.parse(change.at);
      const before = this.#window(at - FOLLOW_AFTER_MS, at);
      const after = this.#window(at, at + FOLLOW_AFTER_MS);
      const line = `${change.change} at ${change.at}, 15 minutes before / after: waits over a minute ${before.waits} / ${after.waits} (${before.waited} s / ${after.waited} s), minutes under pressure ${before.pressure} / ${after.pressure}, failures ${before.failures} / ${after.failures}`;
      this.#db.run("UPDATE load_changes SET line = ? WHERE id = ?", [line, change.id]);
    }
    const open = this.#db.get<{ id: number }>("SELECT id FROM work_items WHERE origin LIKE ? AND state = 'open' ORDER BY id DESC LIMIT 1", [`${ORIGIN}%`]);
    if (open === undefined || this.#ledger === null) return;
    const pending = this.#db.all<{ id: number; line: string }>("SELECT id, line FROM load_changes WHERE line IS NOT NULL AND attached_at IS NULL ORDER BY id");
    if (pending.length === 0) return;
    const item = this.#ledger.get(open.id);
    if (item === null) return;
    const edited = this.#ledger.edit(open.id, [item.request, "", ...pending.map((row) => `After the change: ${row.line}`)].join("\n"));
    if (!edited.allowed) return;
    for (const row of pending) this.#db.run("UPDATE load_changes SET attached_at = ? WHERE id = ?", [iso(now), row.id]);
    this.#deliver();
  }

  #window(from: number, to: number): { waits: number; waited: number; pressure: number; failures: number } {
    const jobs = this.#db.get<{ waits: number; waited: number | null }>(
      "SELECT count(*) AS waits, sum(waited_s) AS waited FROM load_jobs WHERE started_at >= ? AND started_at < ? AND waited_s > 60",
      [iso(from), iso(to)],
    )!;
    const failures = this.#db.get<{ n: number }>(
      "SELECT count(*) AS n FROM load_jobs WHERE ended_at >= ? AND ended_at < ? AND (exit_code IS NULL OR exit_code <> 0)",
      [iso(from), iso(to)],
    )!.n;
    const pressure = this.#db.get<{ n: number }>(
      "SELECT count(*) AS n FROM load_machine WHERE at >= ? AND at < ? AND (pressure <> 'normal' OR swap_growth >= ?)",
      [iso(from), iso(to), SWAP_GROWTH_CRITICAL],
    )!.n;
    // One that still runs has no row yet, and the comparison is written once.
    const still = [...this.#running.values()].filter((entry) => entry.startedAt >= from && entry.startedAt < to)
      .map((entry) => (entry.startedAt - entry.since) / SECOND).filter((waited) => waited > 60);
    return { waits: jobs.waits + still.length, waited: Math.round((jobs.waited ?? 0) + still.reduce((sum, waited) => sum + waited, 0)), pressure, failures };
  }

  #hourNumbers(now: number): string {
    const from = iso(now - 60 * MINUTE);
    const jobs = this.#db.get<{ n: number; waits: number; waited: number | null; longest: number | null; failures: number; killed: number }>(
      `SELECT count(*) AS n, sum(waited_s > 60) AS waits, sum(waited_s) AS waited, max(waited_s) AS longest,
              sum(exit_code IS NULL OR exit_code <> 0) AS failures, sum(exit_code = 137) AS killed
         FROM load_jobs WHERE ended_at >= ?`,
      [from],
    )!;
    const machine = this.#db.get<{ minutes: number; pressured: number | null; least: number | null; idle: number | null; growth: number | null }>(
      `SELECT count(*) AS minutes, sum(pressure <> 'normal' OR swap_growth >= ?) AS pressured, min(free_bytes) AS least,
              avg(cpu_idle) AS idle, max(swap_growth) AS growth
         FROM load_machine WHERE at >= ?`,
      [SWAP_GROWTH_CRITICAL, from],
    )!;
    const s = this.#settings();
    const gb = (bytes: number | null): string => (bytes === null ? "?" : `${(bytes / GB).toFixed(1)} GB`);
    return [
      "The last hour:",
      `- jobs ended ${jobs.n}, failed ${jobs.failures}, killed over their memory limit ${jobs.killed}`,
      `- waits over a minute ${jobs.waits ?? 0}, waited ${Math.round(jobs.waited ?? 0)} s in all, longest ${Math.round(jobs.longest ?? 0)} s`,
      `- now ${this.#running.size} running, ${this.#waiting.size} waiting`,
      `- minutes read ${machine.minutes}, under pressure ${machine.pressured ?? 0}; least free ${gb(machine.least)}; most swap growth ${gb(machine.growth)}; CPU idle on average ${machine.idle === null ? "?" : `${Math.round(machine.idle * 100)}%`}`,
      `- settings: at_once=${s.atOnce}${s.holdAll ? ", all held" : ""}${Object.entries(s.projects).map(([p, v]) => `, ${p}: priority=${v.priority} cap=${v.cap ?? "none"}${v.held ? " held" : ""}`).join("")}`,
    ].join("\n");
  }

  #deliver(): void {
    try {
      this.#delivery?.deliverOpenSteps();
    } catch (error) {
      process.stderr.write(`load: the delivery pass failed and is retried on the next pass: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  // ---- settings ---------------------------------------------------------------------------------------------------

  #settings(): LoadSettings {
    const values = new Map(this.#db.all<{ key: string; value: string }>("SELECT key, value FROM load_settings").map((row) => [row.key, row.value]));
    const projects: LoadSettings["projects"] = {};
    for (const row of this.#db.all<{ project_id: string; priority: number | null; cap: number | null; held: number }>("SELECT project_id, priority, cap, held FROM load_projects")) {
      projects[row.project_id] = { priority: row.priority ?? DEFAULT_PRIORITY, cap: row.cap, held: row.held === 1 };
    }
    return {
      atOnce: Number(values.get("at_once") ?? DEFAULT_AT_ONCE),
      holdAll: values.get("hold_all") === "1",
      projects,
      order: this.#order().flatMap((key) => [...this.#waiting.values()].filter((entry) => orderKey(entry) === key).map((entry) => entry.job)),
    };
  }

  /** The jobs the CEO put first, by pid and arrival: a pid used again is another job. */
  #order(): string[] {
    return JSON.parse(this.#db.get<{ value: string }>("SELECT value FROM load_settings WHERE key = 'order'")?.value ?? "[]") as string[];
  }

  #keepOrder(order: string[]): void {
    if (order.length !== this.#order().length) this.#put("order", JSON.stringify(order));
  }

  #put(key: string, value: string): void {
    this.#db.run("INSERT INTO load_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [key, value]);
  }

  #change(what: string, write: () => void): Decision<unknown> {
    write();
    this.#db.run("INSERT INTO load_changes (at, change) VALUES (?, ?)", [this.#clock.nowIso(), what]);
    return allow(ReasonCode.OK, { changed: what, settings: this.#settings() });
  }

  #setProject(ref: string, priority: number | undefined, cap: number | null | undefined): Decision<unknown> {
    const project = this.#project(ref);
    if (!project.allowed) return project;
    if (priority === undefined && cap === undefined) return deny(ReasonCode.INVALID_ARGUMENT, "give priority=N, cap=N or cap=none");
    const id = project.value;
    return this.#change(`project ${id}${priority === undefined ? "" : ` priority=${priority}`}${cap === undefined ? "" : ` cap=${cap ?? "none"}`}`, () => {
      this.#db.run("INSERT OR IGNORE INTO load_projects (project_id) VALUES (?)", [id]);
      if (priority !== undefined) this.#db.run("UPDATE load_projects SET priority = ? WHERE project_id = ?", [priority, id]);
      if (cap !== undefined) this.#db.run("UPDATE load_projects SET cap = ? WHERE project_id = ?", [cap, id]);
    });
  }

  #moveFirst(id: string): Decision<unknown> {
    const entry = this.#waiting.get(id);
    if (!entry) return deny(ReasonCode.NOT_FOUND, `${id} is not waiting`);
    const key = orderKey(entry);
    return this.#change(`move ${id} first`, () => this.#put("order", JSON.stringify([key, ...this.#order().filter((other) => other !== key)])));
  }

  #hold(ref: string | undefined, held: boolean): Decision<unknown> {
    if (ref === undefined) {
      return this.#change(held ? "hold all" : "release all", () => {
        this.#put("hold_all", held ? "1" : "0");
        if (!held) this.#db.run("UPDATE load_projects SET held = 0");
      });
    }
    const project = this.#project(ref);
    if (!project.allowed) return project;
    const id = project.value;
    return this.#change(`${held ? "hold" : "release"} ${id}`, () => {
      this.#db.run("INSERT OR IGNORE INTO load_projects (project_id) VALUES (?)", [id]);
      this.#db.run("UPDATE load_projects SET held = ? WHERE project_id = ?", [held ? 1 : 0, id]);
    });
  }

  /** Only a job started with HEAVY_REDO=1, which says it may be run again, is ended; `heavy` passes the signal to its tree. */
  #stopJob(id: string): Decision<unknown> {
    const entry = this.#running.get(id);
    if (!entry) return deny(ReasonCode.NOT_FOUND, `${id} is not running`);
    if (!entry.redo) return deny(ReasonCode.CONFLICT, `${id} was not started with HEAVY_REDO=1, so it is not stopped`);
    const silent = this.#clock.now().getTime() - entry.lastBeat;
    if (silent > HEARD_MS) return deny(ReasonCode.CONFLICT, `${id} was last heard from ${Math.round(silent / SECOND)} s ago, so its pid may be another process's now; nothing was signalled`);
    try {
      this.#kill(entry.pid, "SIGTERM");
    } catch (error) {
      return deny(ReasonCode.CONFLICT, `${id} could not be signalled: ${error instanceof Error ? error.message : String(error)}`);
    }
    return this.#change(`stop ${id}`, () => undefined);
  }

  /** A project by id, or by name when exactly one has it; `none` is the jobs of no project. */
  #project(ref: string): Decision<string> {
    if (ref === NO_PROJECT) return allow(ReasonCode.OK, NO_PROJECT);
    if (this.#db.get("SELECT 1 FROM projects WHERE project_id = ?", [ref])) return allow(ReasonCode.OK, ref);
    const named = this.#db.all<{ project_id: string }>("SELECT project_id FROM projects WHERE name = ? AND retired_at IS NULL", [ref]);
    if (named.length === 1) return allow(ReasonCode.OK, named[0]!.project_id);
    return named.length === 0
      ? deny(ReasonCode.NOT_FOUND, `there is no project ${ref}`)
      : deny(ReasonCode.INVALID_ARGUMENT, `${named.length} projects are named ${ref}; give its id: ${named.map((row) => row.project_id).join(", ")}`);
  }

  // ---- reading ----------------------------------------------------------------------------------------------------

  /**
   * The project of the registered repository, or of a worktree of it, that `cwd` is in. `gitDir` is the git common
   * directory the caller found: a worktree elsewhere is matched by the checkout that holds it. No git runs here.
   */
  projectOf(cwd: string, gitDir?: string): string | null {
    const now = this.#clock.now().getTime();
    const key = `${cwd}\0${gitDir ?? ""}`;
    const cached = this.#projects.get(key);
    if (cached && now - cached.at < MINUTE) return cached.project;
    const real = (path: string): string => {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    };
    const places = [real(cwd), ...(gitDir === undefined ? [] : [real(gitDir)])];
    const repositories = this.#db.all<{ project_id: string; checkout_path: string }>(
      "SELECT project_id, checkout_path FROM repositories WHERE retired_at IS NULL AND project_id IS NOT NULL AND checkout_path IS NOT NULL",
    ).map((row) => ({ project: row.project_id, path: real(row.checkout_path) }));
    let found: { project: string; path: string } | undefined;
    for (const place of places) {
      for (const repository of repositories) {
        if ((place === repository.path || place.startsWith(`${repository.path}/`)) && repository.path.length > (found?.path.length ?? -1)) found = repository;
      }
      if (found) break;
    }
    const project = found?.project ?? null;
    this.#projects.set(key, { project, at: now });
    return project;
  }

  status(): Record<string, unknown> {
    const now = this.#clock.now().getTime();
    const settings = this.#settings();
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    const today = this.#db.get<{ jobs: number; waits: number | null; waited: number | null; longest: number | null; failures: number | null }>(
      `SELECT count(*) AS jobs, sum(waited_s > 60) AS waits, sum(waited_s) AS waited, max(waited_s) AS longest,
              sum(exit_code IS NULL OR exit_code <> 0) AS failures
         FROM load_jobs WHERE ended_at >= ?`,
      [midnight.toISOString()],
    )!;
    const why = this.#db.all<{ why: string; n: number }>(
      "SELECT wait_code AS why, count(*) AS n FROM load_jobs WHERE ended_at >= ? AND waited_s > 60 AND wait_code IS NOT NULL GROUP BY wait_code ORDER BY n DESC, wait_code",
      [midnight.toISOString()],
    );
    return {
      running: [...this.#running.values()].map((entry) => ({
        job: entry.job, project: entry.project, kind: entry.kind, class: entry.cls, redo: entry.redo,
        seconds: Math.round((now - entry.startedAt) / SECOND), footprint: entry.footprint, expectedPeak: entry.expectedPeak,
      })),
      waiting: queueOrder([...this.#waiting.values()], settings).map((entry) => ({
        job: entry.job, project: entry.project, kind: entry.kind, class: entry.cls,
        seconds: Math.round((now - entry.since) / SECOND), expectedPeak: entry.expectedPeak, reason: entry.reason,
      })),
      machine: this.#reading,
      settings,
      today: { jobs: today.jobs, waits: today.waits ?? 0, waited: Math.round(today.waited ?? 0), longest: Math.round(today.longest ?? 0), failures: today.failures ?? 0, why },
    };
  }
}
