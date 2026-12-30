import { basename } from "node:path";

/**
 * Which waiting `heavy` jobs start now (docs/prd/FLOW_ENGINE_PRD.md §9.3). Pure: the daemon gives the queue, what runs, one
 * machine reading and the settings, and acts on the answer. It admits by each job's expected peak memory, never by load
 * average, which also counts jobs that have ended and so held work back on a half-idle CPU.
 *
 * A front job that waits for memory keeps its turn without stopping the queue: a job behind it starts now when it fits now
 * and either ends before the front job could start or fits beside it then (backfill). A replay of a week's 9,720 jobs with
 * a full stop instead left a front build waiting 17,315 s and 3,668 jobs behind it.
 */

export const GB = 1024 ** 3;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** A kind of command never seen before is expected to reach this. */
export const UNSEEN_PEAK = 4 * GB;
/** Kept free whatever the jobs expect. */
export const KEEP_FREE = 1 * GB;
/** The expected peak and run are the largest of this many last runs. */
export const PEAK_RUNS = 10;
/** Below this idle share of the CPU over the last 30 seconds nothing new starts beside running work... */
export const MIN_IDLE = 0.1;
/** ...for at most this long: a busy CPU only slows work, and work outside heavy must not starve heavy jobs. */
export const CPU_HOLD_MS = 5 * MINUTE;
/** Swap that grew this much in ten minutes is swapping now, not swap a long-lived app left behind. */
export const SWAP_GROWTH_CRITICAL = 1 * GB;
export const DEFAULT_PRIORITY = 5;
export const DEFAULT_AT_ONCE = 8;
/** The settings key of the jobs that belong to no project. */
export const NO_PROJECT = "none";

export type JobClass = "short" | "normal" | "test";
const CLASS_RANK: Record<JobClass, number> = { short: 0, normal: 1, test: 2 };

export interface WaitingJob {
  job: string;
  project: string | null;
  cls: JobClass;
  /** When the caller started waiting, ms since the epoch: arrival order survives a daemon restart. */
  since: number;
  expectedPeak: number;
  /** The longest of the last runs of its kind, ms; null when never seen. */
  expectedRun: number | null;
  /** Since when the CPU alone has held it back, ms; null otherwise. */
  cpuSince?: number | null;
}

export interface RunningJob {
  job: string;
  project: string | null;
  expectedPeak: number;
  /** Its footprint when the machine was read, 0 until its first beat: a newer one would count memory as free twice. */
  footprint: number;
  expectedRun: number | null;
  startedAt: number;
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
  /** By project id; `NO_PROJECT` for the jobs of none. */
  projects: Record<string, ProjectLoad>;
  /** Jobs the CEO put first, in this order. */
  order: string[];
}

export interface LoadInput {
  now: number;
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
const about = (ms: number): string =>
  ms < 90 * SECOND ? `${Math.max(1, Math.round(ms / SECOND))} s` : ms < 90 * MINUTE ? `${Math.round(ms / MINUTE)} min` : `${(ms / (60 * MINUTE)).toFixed(1)} h`;

export const projectKey = (project: string | null): string => project ?? NO_PROJECT;

export const projectLoad = (settings: LoadSettings, project: string | null): ProjectLoad =>
  (Object.hasOwn(settings.projects, projectKey(project)) ? settings.projects[projectKey(project)] : undefined)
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

/** What a running job has left: an overrun is given a quarter of its time again, a job never seen as long as it ran. */
export const timeLeft = (job: Pick<RunningJob, "expectedRun" | "startedAt">, now: number): number => {
  const elapsed = Math.max(0, now - job.startedAt);
  return job.expectedRun === null ? Math.max(elapsed, MINUTE) : Math.max(job.expectedRun - elapsed, elapsed / 4, 30 * SECOND);
};

/** What a new job may use: free memory less what the running jobs may still grow to and what is always kept. */
export const roomNow = (free: number, running: readonly Pick<RunningJob, "expectedPeak" | "footprint">[]): number =>
  free - KEEP_FREE - running.reduce((sum, job) => sum + Math.max(0, job.expectedPeak - job.footprint), 0);

export const decide = (input: LoadInput): LoadDecision => {
  const { machine, settings, now } = input;
  const ordered = queueOrder(input.waiting, settings);
  const decision: LoadDecision = { start: [], wait: {} };
  const all = (code: WaitCode, reason: string): LoadDecision => {
    for (const job of ordered) decision.wait[job.job] = { code, reason };
    return decision;
  };
  const critical = memoryCritical(machine);
  if (critical !== null) return all("memory_critical", critical);
  // A job that waits for the disk or sleeps leaves the machine as idle as no job at all, so an idle one is not taken for empty.
  if (input.settling) return all("settling", "the daemon has just started and is hearing from the jobs that run");

  let running = input.running.length;
  const perProject = new Map<string, number>();
  for (const job of input.running) perProject.set(projectKey(job.project), (perProject.get(projectKey(job.project)) ?? 0) + 1);
  let budget = roomNow(machine.free, input.running);
  // What each running job gives back when it ends, and when that is.
  const occupants = input.running.map((job) => ({ hold: Math.max(job.expectedPeak, job.footprint), left: timeLeft(job, now) }));
  /** A front job that waits for memory: when it fits, and what is then left beside it. */
  let front: { job: string; project: string; at: number; leftover: number } | null = null;
  /** A front job that waits for anything else stops the ones behind it. */
  let blockedBy: string | null = null;

  for (const job of ordered) {
    if (blockedBy !== null) {
      decision.wait[job.job] = { code: "behind", reason: `behind ${blockedBy}, which goes first` };
      continue;
    }
    const project = projectLoad(settings, job.project);
    if (settings.holdAll || project.held) {
      decision.wait[job.job] = { code: "held", reason: settings.holdAll ? "new jobs are held" : `new jobs of ${projectKey(job.project)} are held` };
      continue;
    }
    const mine = perProject.get(projectKey(job.project)) ?? 0;
    if (project.cap !== null && mine >= project.cap) {
      decision.wait[job.job] = { code: "project_cap", reason: `${projectKey(job.project)} runs ${mine}, its cap` };
      continue;
    }
    const isFront = front === null;
    let stop: { code: WaitCode; reason: string } | null = null;
    if (running > 0) {
      const cpuWaived = isFront && job.cpuSince != null && now - job.cpuSince >= CPU_HOLD_MS;
      if (running >= settings.atOnce) stop = { code: "at_once", reason: `${running} run, the most at once` };
      else if (job.expectedPeak > budget) {
        stop = { code: "memory", reason: `needs ${gb(job.expectedPeak)}; ${gb(Math.max(0, budget))} is free once running jobs grow and 1 GB is kept` };
      } else if (machine.idle !== null && machine.idle < MIN_IDLE && !cpuWaived) {
        stop = { code: "cpu", reason: `the CPU was ${Math.round(machine.idle * 100)}% idle over 30 seconds` };
      }
    }
    if (front !== null) {
      const endsFirst = job.expectedRun !== null && job.expectedRun <= front.at;
      // Beside the front job only with memory to spare, and never in the last place under the cap of its project.
      const takesItsPlace = projectKey(job.project) === front.project && project.cap !== null && mine + 1 >= project.cap;
      if (stop !== null || (!endsFirst && (job.expectedPeak > front.leftover || takesItsPlace))) {
        decision.wait[job.job] = { code: "behind", reason: `behind ${front.job}, which starts in about ${about(front.at)}` };
        continue;
      }
      if (!endsFirst) front.leftover -= job.expectedPeak;
    } else if (stop !== null) {
      if (stop.code === "memory") {
        front = { ...reserve(job, budget, occupants), project: projectKey(job.project) };
        stop.reason += front.leftover < 0 ? "; it starts when nothing else runs" : `; enough should be free in about ${about(front.at)}`;
        front.leftover = Math.max(0, front.leftover);
      } else {
        blockedBy = job.job;
      }
      decision.wait[job.job] = stop;
      continue;
    }
    decision.start.push(job.job);
    running += 1;
    perProject.set(projectKey(job.project), mine + 1);
    budget -= job.expectedPeak;
    occupants.push({ hold: job.expectedPeak, left: job.expectedRun ?? MINUTE });
  }
  return decision;
};

/**
 * Takes the running jobs in the order they end until the front job fits: that time, and the memory left beside it then. A
 * job that would not fit even alone waits until nothing runs, so nothing fits beside it (a negative left-over says so).
 */
const reserve = (job: WaitingJob, budget: number, occupants: readonly { hold: number; left: number }[]): { job: string; at: number; leftover: number } => {
  let free = budget;
  let at = 0;
  for (const occupant of [...occupants].sort((a, b) => a.left - b.left)) {
    free += occupant.hold;
    at = occupant.left;
    if (free >= job.expectedPeak) return { job: job.job, at, leftover: free - job.expectedPeak };
  }
  return { job: job.job, at, leftover: -1 };
};

/** The largest of the last runs of the same kind in the same project, newest first; a kind never seen gets `UNSEEN_PEAK`. */
export const expectedPeak = (lastPeaks: readonly number[]): number =>
  lastPeaks.length === 0 ? UNSEEN_PEAK : Math.max(...lastPeaks.slice(0, PEAK_RUNS));

/** The longest of the last runs of the same kind, newest first; null for a kind never seen. */
export const expectedRun = (lastRuns: readonly number[]): number | null =>
  lastRuns.length === 0 ? null : Math.max(...lastRuns.slice(0, PEAK_RUNS));

const bare = (token: string): string =>
  basename(token.trim().split(/\s+/u)[0] ?? "").replace(/\d+/gu, "").replace(/^[._-]+|[._-]+$/gu, "").slice(0, 60);

/** Commands that run the command after them, with their options that take a value. */
const WRAPPERS: Record<string, readonly string[]> = {
  env: ["-u", "-P", "-S", "-C"],
  nice: ["-n"],
  time: ["-o", "-f"],
  caffeinate: ["-t", "-w"],
  taskpolicy: ["-c", "-d", "-g", "-t", "-l", "-p"],
};
const SHELLS = new Set(["bash", "sh", "zsh"]);

/** The first command of a shell line, after any `cd …` and variable assignments. */
const firstCommand = (line: string): string[] => {
  for (const part of line.split(/&&|\|\||;|\|/u)) {
    const words = part.trim().split(/\s+/u).map((word) => word.replace(/^['"]+|['"]+$/gu, "")).filter((word) => word !== "");
    while (words.length > 0 && /^\w+=/u.test(words[0]!)) words.shift();
    if (words[0] === "exec") words.shift();
    if (words.length > 0 && words[0] !== "cd") return words;
  }
  return [];
};

/**
 * Program and subcommand, without paths, numbers and values: `/x/bin/python3 -u tools/render_04.py --n 3` is `python
 * render_.py`. A wrapper (`env`, `nice`, `time`, `caffeinate`, `taskpolicy`, `perl -e '… exec @ARGV'`, `sh -c`) has the
 * kind of the command it runs; it hid a thousand of a week's jobs.
 */
export const kindOf = (argv: readonly string[], depth = 0): string => {
  const program = bare(argv[0] ?? "") || "?";
  const rest = argv.slice(1);
  if (depth < 4) {
    const valued = Object.hasOwn(WRAPPERS, program) ? WRAPPERS[program]! : null;
    if (valued !== null) {
      let at = 0;
      while (at < rest.length && (rest[at]!.startsWith("-") || (program === "env" && rest[at]!.includes("=")))) at += valued.includes(rest[at]!) ? 2 : 1;
      return at < rest.length ? kindOf(rest.slice(at), depth + 1) : program;
    }
    if (program === "perl" && rest.includes("-e")) {
      const exec = rest.findIndex((token, index) => index > rest.indexOf("-e") && token.includes("@ARGV"));
      if (exec !== -1 && exec + 1 < rest.length) return kindOf(rest.slice(exec + 1), depth + 1);
    }
    if (SHELLS.has(program)) {
      const flag = rest.findIndex((token) => /^-[a-z]*c[a-z]*$/u.test(token));
      const inner = flag === -1 ? [] : firstCommand(rest.slice(flag + 1).join(" "));
      if (inner.length > 0) return kindOf(inner, depth + 1);
    }
  }
  for (const token of rest) {
    if (token === "-c" && program.startsWith("python")) return `${program} -c`;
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
