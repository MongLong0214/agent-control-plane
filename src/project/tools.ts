import { spawnSync } from "node:child_process";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

/**
 * The outside programs `project create` and `cto create` run (`gh`, `git`, `buzz`, `claude`, `tmux`), one call at a time,
 * by argument list and never through a shell. A test runs both commands with fake programs first on PATH.
 */

export interface ExecResult {
  /** null when the program did not exit by itself or could not start. */
  status: number | null;
  stdout: string;
  stderr: string;
  /** Why there is no exit status: not found, timed out, killed. */
  failure: string | null;
}

export type Exec = (bin: string, args: readonly string[], options?: { input?: string; cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => ExecResult;

export const exec: Exec = (bin, args, options = {}) => {
  const result = spawnSync(bin, [...args], {
    encoding: "utf8",
    input: options.input ?? "",
    cwd: options.cwd,
    env: options.env ?? process.env,
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const error = result.error as NodeJS.ErrnoException | undefined;
  const failure = error ? (error.code === "ENOENT" ? `${bin} was not found` : error.code === "ETIMEDOUT" ? `${bin} did not answer in time` : `${bin} could not run: ${error.message}`)
    : result.status === null ? `${bin} was stopped by ${result.signal ?? "a signal"}` : null;
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", failure };
};

const firstLine = (text: string): string => text.trim().split("\n")[0]?.slice(0, 300) ?? "";

/** What a program said when it failed, in one line. */
export const why = (bin: string, result: ExecResult): string =>
  result.failure ?? `${bin} exited ${result.status}${firstLine(result.stderr) ? `: ${firstLine(result.stderr)}` : ""}`;

/** A step that could not be done; the command stops, says this and exits 1, and running it again goes on from there. */
export class StepFailed extends Error {}

/** Runs a program that must succeed and returns what it printed. */
export const must = (run: Exec, bin: string, args: readonly string[], options?: Parameters<Exec>[2]): string => {
  const result = run(bin, args, options);
  if (result.status !== 0) throw new StepFailed(`${bin} ${args.slice(0, 3).join(" ")}: ${why(bin, result)}`);
  return result.stdout;
};

export type GhAnswer = { status: number; body: unknown };

/**
 * `gh api`: GitHub's answer with its HTTP status, 200 for a success. A failure with no HTTP status (no network, no `gh`,
 * not signed in) is no answer at all and stops the command.
 */
export const ghApi = (run: Exec, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): GhAnswer => {
  const args = ["api", "--method", method, path, ...(body === undefined ? [] : ["--input", "-"])];
  const result = run("gh", args, {
    ...(body === undefined ? {} : { input: JSON.stringify(body) }),
    env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
  });
  if (result.status === 0) {
    const out = result.stdout.trim();
    return { status: 200, body: out === "" ? null : JSON.parse(out) as unknown };
  }
  const status = /\(HTTP (\d{3})\)/u.exec(result.stderr)?.[1];
  if (status === undefined) throw new StepFailed(`gh api ${method} ${path}: ${why("gh", result)}`);
  let answer: unknown = null;
  try {
    answer = JSON.parse(result.stdout) as unknown;
  } catch {
    answer = result.stdout;
  }
  return { status: Number(status), body: answer };
};

/** `ghApi` for a call that must succeed. */
export const ghOk = (run: Exec, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): unknown => {
  const answer = ghApi(run, method, path, body);
  if (answer.status >= 300) {
    const message = (answer.body as { message?: unknown } | null)?.message;
    throw new StepFailed(`gh api ${method} ${path}: GitHub answered ${answer.status}${typeof message === "string" ? ` (${message})` : ""}`);
  }
  return answer.body;
};

/** A file replaced whole: written beside it, flushed, renamed into place. */
export const writeWhole = (path: string, body: string, mode = 0o600): void => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", mode);
  try {
    writeSync(fd, body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
};
