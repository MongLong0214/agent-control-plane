import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { withoutCredentials } from "../core/daemon-credentials.ts";

/**
 * Processes for the exam: git without the caller's git or ACP settings, and commands that run detached with their output
 * and exit code in a directory, so that an exam stopped and started again waits for a model run that is still going
 * instead of starting it a second time.
 */

export class ExamError extends Error {}

/** This process's environment without credentials and what would point git or a child at another repository or at ACP's live state. */
export const cleanEnv = (extra: Record<string, string> = {}): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(withoutCredentials(process.env))) {
    if (value === undefined || name.startsWith("GIT_") || name.startsWith("ACP_") || name === "CLAUDECODE" || name.startsWith("CLAUDE_CODE_")) continue;
    env[name] = value;
  }
  return { ...env, ...extra };
};

const PLAIN = ["-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat", "-c", "color.ui=false", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false"];

/**
 * For every git the exam runs, above all in a checkout ACP registered: a partial clone's missing objects are not fetched
 * into it, and no index refresh is written there.
 */
export const READ_ONLY_GIT = { GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };

export const git = (cwd: string, args: string[], options: { input?: string | Buffer; env?: Record<string, string> } = {}): string => {
  const result = spawnSync("git", [...PLAIN, ...args], {
    cwd, env: cleanEnv({ ...READ_ONLY_GIT, ...options.env }), input: options.input, encoding: "utf8", maxBuffer: 1024 * 1024 * 1024,
  });
  if (result.error) throw new ExamError(`git ${args[0]} could not start: ${result.error.message}`);
  if (result.status !== 0) throw new ExamError(`git ${args.join(" ").slice(0, 200)}: ${(result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ")}`);
  return result.stdout;
};

export const tryGit = (cwd: string, args: string[]): string | null => {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
};

export const writeAtomically = (path: string, text: string): void => {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, path);
};

export const readJson = <T>(path: string): T | null => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
};

export const tail = (path: string, characters: number): string => {
  try {
    const text = readFileSync(path, "utf8");
    return text.length <= characters ? text : text.slice(-characters);
  } catch {
    return "";
  }
};

export interface JobSpec {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /** A file whose content is the command's standard input. */
  stdin?: string;
  limitMs: number;
}

export interface JobEnd {
  code: number | null;
  timedOut: boolean;
}

/** Process groups this process started, stopped with it when the exam is interrupted. */
const started = new Set<number>();

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const killGroup = (pid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(-pid, signal);
  } catch {
    // already gone
  }
};

/** Stops every job this process started; for an interrupted exam. A job of an earlier process is left to finish. */
export const stopStartedJobs = (): void => {
  for (const pid of started) killGroup(pid, "SIGTERM");
};

/**
 * Starts the command detached in its own process group: `out`, `err` and, when it ends, `code` in `dir`. A job that already
 * has a `pid.json` is not started again.
 */
export const startJob = (dir: string, spec: JobSpec): void => {
  mkdirSync(dir, { recursive: true });
  if (existsSync(join(dir, "pid.json"))) return;
  const script = '"$@" <"$JOB_IN" >"$JOB_DIR/out" 2>"$JOB_DIR/err"; echo $? >"$JOB_DIR/code.tmp" && mv "$JOB_DIR/code.tmp" "$JOB_DIR/code"';
  const child = spawn("/bin/sh", ["-c", script, "sh", ...spec.argv], {
    cwd: spec.cwd,
    env: { ...spec.env, JOB_DIR: dir, JOB_IN: spec.stdin ?? "/dev/null" },
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  if (child.pid === undefined) throw new ExamError(`${spec.argv[0]} could not start`);
  started.add(child.pid);
  writeAtomically(join(dir, "pid.json"), JSON.stringify({ pid: child.pid, startedAt: Date.now(), limitMs: spec.limitMs }));
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for the job in `dir`; "lost" when its process is gone without an exit code, as after a reboot. */
export const waitJob = async (dir: string, pollMs = 500): Promise<JobEnd | "lost"> => {
  const meta = readJson<{ pid: number; startedAt: number; limitMs: number }>(join(dir, "pid.json"));
  if (meta === null) return "lost";
  let killedAt: number | null = existsSync(join(dir, "timed-out")) ? Date.now() : null;
  for (;;) {
    if (existsSync(join(dir, "code"))) {
      started.delete(meta.pid);
      const code = Number(readFileSync(join(dir, "code"), "utf8").trim());
      return { code: Number.isFinite(code) ? code : null, timedOut: existsSync(join(dir, "timed-out")) };
    }
    if (!alive(meta.pid)) {
      // The exit code is written just before the shell ends; read once more before calling it lost.
      if (existsSync(join(dir, "code"))) continue;
      started.delete(meta.pid);
      return existsSync(join(dir, "timed-out")) ? { code: null, timedOut: true } : "lost";
    }
    if (killedAt === null && Date.now() - meta.startedAt > meta.limitMs) {
      writeFileSync(join(dir, "timed-out"), "");
      killGroup(meta.pid, "SIGTERM");
      killedAt = Date.now();
    } else if (killedAt !== null && Date.now() - killedAt > 10_000) {
      killGroup(meta.pid, "SIGKILL");
    }
    await sleep(pollMs);
  }
};

export const runJob = async (dir: string, spec: JobSpec): Promise<JobEnd | "lost"> => {
  startJob(dir, spec);
  return waitJob(dir);
};

/** Removes a job's files so that it can be started afresh. */
export const clearJob = (dir: string): void => rmSync(dir, { recursive: true, force: true });
