import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The daemon's side of a detached job (`job.ts`): start it once, find it again after a restart, wait for its end. Everything
 * about a job is in its directory, so a daemon that comes back reads what happened instead of starting it again.
 */

export interface JobSpec {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  limitMs: number;
  stdin?: string | null;
  /** Standard error to `err` instead of interleaved with standard output in `out`. */
  separateErr?: boolean;
}

export interface JobEnd {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  /** The command could not be started, or the job was stopped from outside. */
  error: string | null;
  endedAt: number;
}

/** `lost`: the job was claimed but its wrapper is gone without an end, as after the whole Mac stopped. */
export type JobState = { kind: "new" } | { kind: "running" } | { kind: "lost" } | { kind: "done"; end: JobEnd };

/** How often a waiting review looks at its job. */
const POLL_MS = 200;
/** A wrapper that has not claimed its job this long after it was started never will. */
const CLAIM_MS = 30_000;
/** A wrapper ends its command at the limit and itself 5 s later; past this it is gone, whatever its pid now names. */
const GRACE_MS = 60_000;

const jobScript = (): string => {
  const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  return fileURLToPath(new URL(`./job${extension}`, import.meta.url));
};

const readJson = <T>(path: string): T | null => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

export const writeAtomically = (path: string, content: string): void => {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600 });
  renameSync(temporary, path);
};

export const jobState = (dir: string): JobState => {
  const end = readJson<JobEnd>(join(dir, "exit.json"));
  if (end) return { kind: "done", end };
  const claim = readJson<{ pid: number; startedAt: number; limitMs: number }>(join(dir, "pid.json"));
  if (!claim) {
    if (!existsSync(join(dir, "spec.json"))) return { kind: "new" };
    // Started and not claimed yet: give the wrapper its time, then call it lost.
    return Date.now() - statSync(join(dir, "spec.json")).mtimeMs < CLAIM_MS ? { kind: "running" } : { kind: "lost" };
  }
  if (alive(claim.pid) && Date.now() < claim.startedAt + claim.limitMs + GRACE_MS) return { kind: "running" };
  // It may have ended between the two reads.
  const late = readJson<JobEnd>(join(dir, "exit.json"));
  return late ? { kind: "done", end: late } : { kind: "lost" };
};

/** Starts the wrapper for a job that has none; a second start of the same job finds the first one's claim and exits. */
export const startJob = (dir: string, spec: JobSpec): void => {
  mkdirSync(dir, { recursive: true });
  writeAtomically(join(dir, "spec.json"), JSON.stringify({ stdin: null, separateErr: false, ...spec }));
  const wrapper = spawn(process.execPath, [jobScript(), dir], { detached: true, stdio: "ignore" });
  wrapper.on("error", () => undefined);
  wrapper.unref();
};

/** Forgets a lost or finished job so that it can be started afresh. */
export const clearJob = (dir: string): void => rmSync(dir, { recursive: true, force: true });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The end of the job in `dir`, waiting while it runs; `lost` for one that is gone without an end or was never started. */
export const waitJob = async (dir: string): Promise<JobEnd | "lost"> => {
  for (;;) {
    const state = jobState(dir);
    if (state.kind === "done") return state.end;
    if (state.kind !== "running") return "lost";
    await sleep(POLL_MS);
  }
};

/** The last `characters` of a job's file, or "" when there is none. */
export const tailOf = (path: string, characters: number): string => {
  try {
    const text = readFileSync(path, "utf8");
    return text.length > characters ? text.slice(-characters) : text;
  } catch {
    return "";
  }
};

/** Keeps only the end of a large output file: what a reproduction printed is all that is kept of it. */
export const trimFile = (path: string, bytes: number): void => {
  try {
    if (statSync(path).size <= bytes) return;
    const text = readFileSync(path);
    writeFileSync(path, text.subarray(text.length - bytes));
  } catch {
    // nothing to trim
  }
};
