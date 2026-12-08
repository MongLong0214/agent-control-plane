import { execFile, spawn } from "node:child_process";
import { accessSync, constants as fsConstants, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { sha256 } from "../core/digest.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { acpScratchDir } from "../core/scratch-root.ts";
import {
  isVerificationCommandRefused,
  verificationExecutableRefusalMessage,
  verificationExecutableSearchPath,
  type VerificationCommand,
} from "../contracts/verification-command.ts";

const exec = promisify(execFile);

export interface VerificationRunRequest {
  command: VerificationCommand;
  /** Disposable worktree the command runs in. */
  worktreePath: string;
  /**
   * Directories the command may not write below: the daemon's state root and Hermes's home
   * (`verificationProtectedRoots` in app/control-plane.ts). The worktree and scratch stay writable
   * when they sit inside one.
   */
  protectedRoots: readonly string[];
  /** Extra environment values, filtered through the command's own allowlist. */
  env?: Record<string, string>;
  /** Aborting stops the command as its timeout does: its process group is signalled, then killed. */
  signal?: AbortSignal;
}

export interface VerificationRunOutcome {
  status: "PASS" | "FAIL" | "TIMEOUT" | "ERROR";
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  stdout: string;
  stderr: string;
  outputDigest: string;
  outputTruncated: boolean;
  /** Peak summed RSS of the command's process group, or null when it ended before a sample. */
  peakRssMb: number | null;
  reasonCode: string | null;
}

const SAFE_NODE_ENV = new Set(["development", "test", "production"]);
const SAFE_BOOLEAN_ENV = new Set(["0", "1"]);
/** The only values a contract can pass through to a verification process. */
const SAFE_COMMAND_ENV: ReadonlyMap<string, (value: string) => boolean> = new Map([
  ["NODE_ENV", (value) => SAFE_NODE_ENV.has(value)],
  ["NO_COLOR", (value) => SAFE_BOOLEAN_ENV.has(value)],
  ["FORCE_COLOR", (value) => SAFE_BOOLEAN_ENV.has(value)],
  ["TZ", (value) => /^[A-Za-z0-9_+\-/]{1,64}$/.test(value)],
]);

const RSS_SAMPLE_INTERVAL_MS = 100;
const PROCESS_PROBE_TIMEOUT_MS = 5_000;
const TERM_GRACE_MS = 5_000;
/** How long the command's output may stay open after it exits before the rest of its group is killed. */
const STDIO_DRAIN_GRACE_MS = 1_000;

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

const quote = (value: string): string => `"${value.replace(/(["\\])/g, "\\$1")}"`;

/** `path` resolved through its nearest existing ancestor: seatbelt matches resolved paths. */
const resolvedPath = (path: string): string => {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(resolvedPath(parent), basename(absolute));
  }
};

/**
 * The seatbelt profile every verification command runs under. Everything stays writable except below
 * the protected roots, so a test that defaults to a path under the daemon's state root cannot write
 * live state while toolchain caches keep working; the run's own worktree and scratch, which live
 * under the state root, are re-opened. A `network: "deny"` command also has the network denied,
 * except a unix socket inside its worktree or scratch, so a tool's local IPC (tsx's socket, a test
 * server on a socket path) keeps working. Every path is resolved, because seatbelt matches resolved
 * paths.
 */
export const verificationProfile = (
  worktree: string,
  scratch: string,
  protectedRoots: readonly string[],
  denyNetwork: boolean,
): string =>
  [
    "(version 1)",
    "(allow default)",
    ...protectedRoots.map((root) => `(deny file-write* (subpath ${quote(resolvedPath(root))}))`),
    ...[worktree, scratch].map((root) => `(allow file-write* (subpath ${quote(root)}))`),
    ...(denyNetwork
      ? [
        "(deny network*)",
        ...[worktree, scratch].flatMap((root) => [
          `(allow network-bind (local unix-socket (subpath ${quote(root)})))`,
          `(allow network-outbound (remote unix-socket (subpath ${quote(root)})))`,
        ]),
      ]
      : []),
  ].join("\n");

/** Null when `profile` applies here; otherwise why it cannot (absent, or refused, as inside another sandbox). */
const sandboxUnavailable = async (sandboxExec: string, profile: string): Promise<string | null> => {
  if (process.platform !== "darwin") return `platform ${process.platform} has no sandbox-exec`;
  if (!executableFileAt(sandboxExec)) return `${sandboxExec} is not available`;
  try {
    await exec(sandboxExec, ["-p", profile, "/usr/bin/true"], { encoding: "utf8", timeout: PROCESS_PROBE_TIMEOUT_MS });
    return null;
  } catch (error) {
    const failed = error as { code?: unknown; stderr?: string };
    return `${sandboxExec} could not apply the profile (exit ${String(failed.code)}): ${String(failed.stderr ?? "").trim().slice(0, 200)}`;
  }
};

/**
 * The environment is constructed, never inherited, so a verification run behaves the same whatever
 * the daemon was started with: the daemon's credentials (`GH_TOKEN`, provider keys) do not reach a
 * project's tests, and git and npm read no user configuration. HOME is the daemon's home, so a
 * toolchain finds what it installed there; TMPDIR is the run's scratch.
 */
export const buildVerificationEnvironment = (
  command: VerificationCommand,
  scratch: string,
  extra: Record<string, string> | undefined,
  worktreePath?: string,
): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    PATH: [
      dirname(process.execPath),
      ...(worktreePath ? [worktreePath] : []),
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ].join(delimiter),
    HOME: homedir(),
    TMPDIR: scratch,
    LANG: "C.UTF-8",
    LC_ALL: "C",
    CI: "true",
    npm_config_update_notifier: "false",
    npm_config_userconfig: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.excludesFile",
    GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CONFIG_KEY_1: "core.attributesFile",
    GIT_CONFIG_VALUE_1: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const name of command.envAllowlist) {
    const accepts = SAFE_COMMAND_ENV.get(name);
    const value = extra?.[name];
    if (accepts && value !== undefined && accepts(value)) env[name] = value;
  }
  return env;
};

const executableFileAt = (path: string): boolean => {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * argv[0] as an absolute path: a declared path (a relative one against the command's cwd), or a bare
 * name looked up in the daemon-built search path, since the command's own PATH does not carry the
 * daemon's. The path itself runs, not its realpath: a tool that dispatches on argv[0] (a multiplexer
 * behind a `pnpm` symlink) must see the name it was declared by.
 */
const launchPath = (argv0: string, cwd: string, worktree: string): string | null => {
  const raw = argv0.replaceAll("\\", sep);
  if (raw.includes(sep)) return isAbsolute(raw) ? raw : resolve(cwd, raw);
  for (const root of verificationExecutableSearchPath([worktree])) {
    const candidate = resolve(root, raw);
    if (executableFileAt(candidate)) return candidate;
  }
  return null;
};

/** Summed resident set size of a process group, in MB; null when the group has no members. */
const groupRssMb = async (pgid: number): Promise<number | null> => {
  try {
    const { stdout } = await exec("ps", ["-o", "rss=", "-g", String(pgid)], {
      encoding: "utf8",
      timeout: PROCESS_PROBE_TIMEOUT_MS,
    });
    const kilobytes = stdout
      .split("\n")
      .map((line) => Number.parseInt(line.trim(), 10))
      .filter((value) => Number.isFinite(value));
    return kilobytes.length === 0 ? null : kilobytes.reduce((total, value) => total + value, 0) / 1024;
  } catch {
    return null;
  }
};

const refused = (startedMs: number, startedAt: string, reasonCode: ReasonCode, reason: string): VerificationRunOutcome => ({
  status: "ERROR",
  exitCode: null,
  signal: null,
  startedAt,
  endedAt: new Date().toISOString(),
  durationMs: Date.now() - startedMs,
  stdout: "",
  stderr: reason,
  outputDigest: sha256(""),
  outputTruncated: false,
  peakRssMb: null,
  reasonCode,
});

/**
 * Runs one declared verification command in its disposable worktree, in its own process group, with
 * a constructed environment, its timeout (SIGTERM, then SIGKILL after 5s), its output cap and its
 * memory cap (polled RSS of the group). Anything still in the group once the command exits is killed,
 * and the command does not pass: its exit status cannot speak for a process still running. Every
 * command runs under `verificationProfile`, or is refused with SANDBOX_NETWORK_DENIED when that
 * profile cannot be applied here. `options.sandboxExec` exists so a test can name a sandbox-exec that
 * is absent or refuses.
 */
export const runVerificationCommand = async (
  request: VerificationRunRequest,
  options: { sandboxExec?: string } = {},
): Promise<VerificationRunOutcome> => {
  const { command, worktreePath } = request;
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const cwd = resolve(worktreePath, command.cwd);
  const executableContext = { cwd, additionalRoots: [worktreePath] };
  if (isVerificationCommandRefused(command.argv, executableContext)) {
    return refused(startedMs, startedAt, ReasonCode.INVALID_ARGUMENT, verificationExecutableRefusalMessage(command.argv, executableContext));
  }
  const executable = launchPath(command.argv[0] ?? "", cwd, worktreePath);
  if (executable === null) {
    return refused(startedMs, startedAt, ReasonCode.INVALID_ARGUMENT, verificationExecutableRefusalMessage(command.argv, executableContext));
  }

  const scratch = acpScratchDir("acp-verify-");
  // The profile is enforced, never assumed: it is applied to a probe first, and a command it cannot
  // be put in force for is refused before it starts.
  const sandboxExec = options.sandboxExec ?? SANDBOX_EXEC;
  const profile = verificationProfile(
    realpathSync(worktreePath),
    realpathSync(scratch),
    request.protectedRoots,
    command.network === "deny",
  );
  const unavailable = await sandboxUnavailable(sandboxExec, profile);
  if (unavailable !== null) {
    rmSync(scratch, { recursive: true, force: true });
    return refused(startedMs, startedAt, ReasonCode.SANDBOX_NETWORK_DENIED,
      `the verification sandbox cannot be applied, so the command was not started: ${unavailable}`);
  }
  const child = spawn(sandboxExec, ["-p", profile, executable, ...command.argv.slice(1)], {
    cwd,
    env: buildVerificationEnvironment(command, scratch, request.env, worktreePath),
    detached: true, // its own process group, so the timeout and the caps reach the whole tree
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pgid = child.pid;

  const signalGroup = (signal: NodeJS.Signals): void => {
    if (pgid === undefined) return;
    try {
      process.kill(-pgid, signal);
    } catch {
      /* already gone */
    }
  };

  let closed = false;
  let timedOut = false;
  let memoryLimitExceeded = false;
  let descendantOutlived = false;
  let escalation: NodeJS.Timeout | undefined;
  let drain: NodeJS.Timeout | undefined;

  let spawnError = "";
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.on("error", (error) => {
      spawnError = error.message;
      resolveExit({ code: null, signal: null });
    });
    child.on("close", (code, signal) => resolveExit({ code, signal }));
  });

  // A process left in the group can hold the output open after the command itself exits.
  child.on("exit", () => {
    drain = setTimeout(() => {
      if (closed) return;
      descendantOutlived = true;
      signalGroup("SIGKILL");
      drain = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, STDIO_DRAIN_GRACE_MS);
    }, STDIO_DRAIN_GRACE_MS);
  });

  const maxBytes = command.maxOutputBytes;
  let outBytes = 0;
  let truncated = false;
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const collect = (chunks: string[]) => (buf: Buffer) => {
    if (truncated) return;
    outBytes += buf.length;
    if (outBytes > maxBytes) {
      truncated = true;
      chunks.push(buf.toString("utf8").slice(0, Math.max(0, maxBytes - (outBytes - buf.length))));
      signalGroup("SIGKILL");
      return;
    }
    chunks.push(buf.toString("utf8"));
  };
  child.stdout?.on("data", collect(stdoutChunks));
  child.stderr?.on("data", collect(stderrChunks));

  const stop = (): void => {
    if (timedOut || closed) return;
    timedOut = true;
    signalGroup("SIGTERM");
    escalation = setTimeout(() => signalGroup("SIGKILL"), TERM_GRACE_MS);
    escalation.unref();
  };
  const timer = setTimeout(stop, command.timeoutSeconds * 1000);
  request.signal?.addEventListener("abort", stop, { once: true });
  if (request.signal?.aborted) stop();

  let peakRssMb: number | null = null;
  let sampling: Promise<void> | null = null;
  const sampleRss = (): Promise<void> => {
    if (sampling || closed || pgid === undefined) return sampling ?? Promise.resolve();
    sampling = (async () => {
      const rss = await groupRssMb(pgid);
      if (rss === null) return;
      peakRssMb = Math.max(peakRssMb ?? 0, rss);
      if (rss > command.maxMemoryMb && !memoryLimitExceeded) {
        memoryLimitExceeded = true;
        signalGroup("SIGKILL");
      }
    })().finally(() => {
      sampling = null;
    });
    return sampling;
  };
  void sampleRss();
  const memoryPoll = setInterval(() => void sampleRss(), RSS_SAMPLE_INTERVAL_MS);
  memoryPoll.unref();

  const exit = await exitPromise;
  closed = true;
  clearTimeout(timer);
  clearInterval(memoryPoll);
  if (escalation) clearTimeout(escalation);
  if (drain) clearTimeout(drain);
  request.signal?.removeEventListener("abort", stop);
  if (sampling) await sampling;
  // Whatever is still in the group outlived the command.
  if (pgid !== undefined && (await groupRssMb(pgid)) !== null) {
    descendantOutlived = true;
    signalGroup("SIGKILL");
  }
  rmSync(scratch, { recursive: true, force: true });

  const stdout = stdoutChunks.join("");
  const stderr = stderrChunks.join("") + spawnError;
  // sandbox-exec refusing its profile at launch (65: does not compile, 71: not applied) starts nothing.
  if ((exit.code === 65 || exit.code === 71) && stderr.startsWith("sandbox-exec:")) {
    return refused(startedMs, startedAt, ReasonCode.SANDBOX_NETWORK_DENIED,
      `the verification sandbox cannot be applied, so the command was not started: ${stderr.trim().slice(0, 500)}`);
  }
  const status: VerificationRunOutcome["status"] = memoryLimitExceeded
    ? "ERROR"
    : timedOut
      ? "TIMEOUT"
      : exit.code === 0 && !descendantOutlived
        ? "PASS"
        : exit.code == null
          ? "ERROR"
          : "FAIL";
  return {
    status,
    exitCode: exit.code,
    signal: exit.signal,
    startedAt,
    endedAt: new Date().toISOString(),
    durationMs: Date.now() - startedMs,
    stdout,
    stderr,
    outputDigest: sha256(`${stdout}\u0000${stderr}`),
    outputTruncated: truncated,
    peakRssMb,
    reasonCode: memoryLimitExceeded
      ? ReasonCode.SANDBOX_RESOURCE_LIMIT_EXCEEDED
      : timedOut
        ? ReasonCode.VERIFICATION_TIMEOUT
        : descendantOutlived
          ? ReasonCode.VERIFICATION_COMMAND_FAILED
          : truncated
            ? ReasonCode.VERIFICATION_OUTPUT_TRUNCATED
            : null,
  };
};
