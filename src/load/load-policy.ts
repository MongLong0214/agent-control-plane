import { basename } from "node:path";

/**
 * Which waiting `heavy` jobs start now (docs/prd/FLOW_ENGINE_PRD.md §9.3). Pure: the daemon gives the queue, what runs, one
 * machine reading and the settings, and acts on the answer. It admits by each job's expected peak memory, never by load
 * average, which also counts jobs that have ended and so held work back on a half-idle CPU.
 */

export const GB = 1024 ** 3;
/** A kind of command never seen before is expected to reach this. */
export const UNSEEN_PEAK = 4 * GB;
/** Kept free whatever the jobs expect. */
export const KEEP_FREE = 1 * GB;
/** The expected peak is the largest of this many last runs. */
export const PEAK_RUNS = 10;
/** Below this idle share of the CPU over the last 30 seconds nothing new starts beside running work. */
export const MIN_IDLE = 0.1;
/** Swap that grew this much in ten minutes is swapping now, not swap a long-lived app left behind. */
export const SWAP_GROWTH_CRITICAL = 1 * GB;
export const DEFAULT_PRIORITY = 5;
export const DEFAULT_AT_ONCE = 8;

export type JobClass = "short" | "normal" | "test";
const CLASS_RANK: Record<JobClass, number> = { short: 0, normal: 1, test: 2 };

export interface WaitingJob {
  job: string;
  project: string | null;
  cls: JobClass;
  /** When the caller started waiting, ms since the epoch: arrival order survives a daemon restart. */
  since: number;
  expectedPeak: number;
}

export interface RunningJob {
  job: string;
  project: string | null;
  expectedPeak: number;
  /** Its present footprint, 0 until its first beat. */
  footprint: number;
}

export interface Machine {
  /** Memory the kernel can give without pressure, bytes. */
  free: number;
  pressure: "normal" | "warn" | "critical";
  /** How much swap grew over the last ten minutes, bytes. */
  swapGrowth: number;
  /** Idle share of all cores over the last 30 seconds, 0..1; null when not yet known. */
  idle: number | null;
}

export interface ProjectLoad {
  /** Smaller goes first. */
  priority: number;
  cap: number | null;
  held: boolean;
}

export interface LoadSettings {
  atOnce: number;
  holdAll: boolean;
  projects: Record<string, ProjectLoad>;
  /** Jobs the CEO put first, in this order. */
  order: string[];
}

export interface LoadInput {
  waiting: readonly WaitingJob[];
  running: readonly RunningJob[];
  machine: Machine;
  settings: LoadSettings;
  /** The daemon started under ten seconds ago and may not have heard from every running job yet. */
  settling: boolean;
}

export type WaitCode = "memory_critical" | "settling" | "held" | "project_cap" | "at_once" | "memory" | "cpu" | "behind";

export interface LoadDecision {
  start: string[];
  wait: Record<string, { code: WaitCode; reason: string }>;
}

const gb = (bytes: number): string => `${(bytes / GB).toFixed(1)} GB`;

export const projectLoad = (settings: LoadSettings, project: string | null): ProjectLoad =>
  (project !== null && Object.hasOwn(settings.projects, project) ? settings.projects[project] : undefined)
  ?? { priority: DEFAULT_PRIORITY, cap: null, held: false };

/** The CEO's order first, then project priority, class and arrival. */
export const queueOrder = <T extends WaitingJob>(waiting: readonly T[], settings: LoadSettings): T[] => {
  const placed = (job: WaitingJob): number => {
    const at = settings.order.indexOf(job.job);
    return at === -1 ? Number.POSITIVE_INFINITY : at;
  };
  return [...waiting].sort((a, b) =>
    placed(a) - placed(b)
    || projectLoad(settings, a.project).priority - projectLoad(settings, b.project).priority
    || CLASS_RANK[a.cls] - CLASS_RANK[b.cls]
    || a.since - b.since
    || (a.job < b.job ? -1 : a.job > b.job ? 1 : 0));
};

export const memoryCritical = (machine: Machine): string | null =>
  machine.pressure === "critical" ? "memory pressure is critical"
    : machine.swapGrowth >= SWAP_GROWTH_CRITICAL ? `swap grew ${gb(machine.swapGrowth)} in ten minutes`
      : null;

/** Nothing is known to run and the machine shows it: a restart need not wait to hear from anyone. */
const plainlyEmpty = (input: LoadInput): boolean =>
  input.running.length === 0 && input.machine.pressure === "normal" && input.machine.idle !== null && input.machine.idle >= 0.9;

export const decide = (input: LoadInput): LoadDecision => {
  const { machine, settings } = input;
  const ordered = queueOrder(input.waiting, settings);
  const decision: LoadDecision = { start: [], wait: {} };
  const all = (code: WaitCode, reason: string): LoadDecision => {
    for (const job of ordered) decision.wait[job.job] = { code, reason };
    return decision;
  };
  const critical = memoryCritical(machine);
  if (critical !== null) return all("memory_critical", critical);
  if (input.settling && !plainlyEmpty(input)) return all("settling", "the daemon has just started and is hearing from the jobs that run");

  let running = input.running.length;
  const perProject = new Map<string | null, number>();
  for (const job of input.running) perProject.set(job.project, (perProject.get(job.project) ?? 0) + 1);
  // What the running jobs may still grow to is not free for a new one.
  let budget = machine.free - KEEP_FREE - input.running.reduce((sum, job) => sum + Math.max(0, job.expectedPeak - job.footprint), 0);
  let blockedBy: string | null = null;

  for (const job of ordered) {
    if (blockedBy !== null) {
      decision.wait[job.job] = { code: "behind", reason: `behind ${blockedBy}, which goes first` };
      continue;
    }
    const project = projectLoad(settings, job.project);
    if (settings.holdAll || project.held) {
      decision.wait[job.job] = { code: "held", reason: settings.holdAll ? "new jobs are held" : `new jobs of ${job.project} are held` };
      continue;
    }
    const mine = perProject.get(job.project) ?? 0;
    if (project.cap !== null && mine >= project.cap) {
      decision.wait[job.job] = { code: "project_cap", reason: `${job.project} runs ${mine}, its cap` };
      continue;
    }
    let stop: { code: WaitCode; reason: string } | null = null;
    if (running > 0) {
      if (running >= settings.atOnce) stop = { code: "at_once", reason: `${running} run, the most at once` };
      else if (job.expectedPeak > budget) {
        stop = { code: "memory", reason: `needs ${gb(job.expectedPeak)}; ${gb(Math.max(0, budget))} is free once running jobs grow and 1 GB is kept` };
      } else if (machine.idle !== null && machine.idle < MIN_IDLE) {
        stop = { code: "cpu", reason: `the CPU was ${Math.round(machine.idle * 100)}% idle over 30 seconds` };
      }
    }
    if (stop !== null) {
      decision.wait[job.job] = stop;
      blockedBy = job.job;
      continue;
    }
    decision.start.push(job.job);
    running += 1;
    perProject.set(job.project, mine + 1);
    budget -= job.expectedPeak;
  }
  return decision;
};

/** The largest of the last runs of the same kind in the same project, newest first; a kind never seen gets `UNSEEN_PEAK`. */
export const expectedPeak = (lastPeaks: readonly number[]): number =>
  lastPeaks.length === 0 ? UNSEEN_PEAK : Math.max(...lastPeaks.slice(0, PEAK_RUNS));

const bare = (token: string): string =>
  basename(token.trim().split(/\s+/u)[0] ?? "").replace(/\d+/gu, "").replace(/^[._-]+|[._-]+$/gu, "").slice(0, 60);

/** Program and subcommand, without paths, numbers and values: `/x/bin/python3 -u tools/render_04.py --n 3` is `python render_.py`. */
export const kindOf = (argv: readonly string[]): string => {
  const program = bare(argv[0] ?? "") || "?";
  for (const token of argv.slice(1)) {
    if (token.startsWith("-") || token.includes("=")) continue;
    const word = bare(token);
    if (word !== "") return `${program} ${word}`;
  }
  return program;
};

/** `HEAVY_PRIORITY` names the class; any other value is normal. `HEAVY_ESTIMATE_S` under 300 also makes a job short. */
export const classOf = (priority: string | undefined, estimateS: number | undefined): JobClass => {
  const named = (priority ?? "").trim().toLowerCase();
  if (named === "short" || (estimateS !== undefined && Number.isFinite(estimateS) && estimateS > 0 && estimateS < 300)) return "short";
  return named === "test" ? "test" : "normal";
};
