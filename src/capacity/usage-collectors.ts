import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

import type { Clock } from "../core/clock.ts";
import { sha256 } from "../core/digest.ts";
import type { CapacityBucket, CapacityReading } from "../runtime/provider.ts";

export type UsageProvider = "claude" | "gpt";

export interface UsageCollector {
  collect(): Promise<CapacityReading>;
}export interface UsageCollectorOptions {
  clock: Clock;
  binary: string;
  timeoutMs?: number;  /** Injected in tests. Production runs the provider CLI's own non-interactive usage command. */
  nonInteractive?: NonInteractiveUsageProbe;
  /**
   * Injected in tests; null states that no account identity is read. Production asks the Claude CLI
   * which account it is signed in as (`CLAUDE_ACCOUNT_IDENTITY_ARGS`). A test that injects
   * `nonInteractive` and not this gets none, never the host's real account.
   */
  accountIdentity?: NonInteractiveUsageProbe | null;
  /** Injected in tests. Production asks the Codex app-server for the account's rate limits. */
  codexRateLimits?: CodexRateLimitProbe;
  /** Pinned, never inherited: a different CODEX_HOME is a different account's quota. */
  codexHome?: string;
}

/**
 * A provider CLI asked for its own account usage without a terminal. The CLI reads and refreshes
 * the subscription credential itself, so nothing here handles a token — the same reason a
 * reviewer's credential tree stays inside the tool that owns it.
 */
export interface NonInteractiveUsageProbe {
  run(input: { binary: string; timeoutMs: number }): Promise<{
    stdout: string;
    stderr: string;
    code: number | null;
    timedOut?: boolean;
    /**
     * Set only when no process was ever created. A spawn failure and a child that wrote to
     * stderr are different events, and folding the first into the second leaves `code === null`
     * as its only trace — indistinguishable from a signal death, and naming neither the errno
     * nor the path that was tried.
     */
    spawnError?: { code?: string; message: string };
    /**
     * FIX-1148-R2 — set only when the deadline came and the operating system had not confirmed the
     * owned child's exit. `code` is then null: whatever was read is not an answer.
     */
    cleanupError?: string;
  }>;
}

/**
 * The widest a single collector may hang. Exported because the operator socket derives its
 * `doctor.run` budget from it: the doctor refreshes every provider sequentially, so a deadline
 * chosen without reference to this number is a deadline that happens to be large enough on a
 * healthy day. Measured 2026-08-19 with three healthy providers: 7.4s.
 */
export const COLLECTOR_TIMEOUT_MS = 45_000;
/**
 * The non-interactive read is a local command with no model turn. It answered in ~2 s when measured first; on
 * 2026-12-15 `claude -p /usage` also printed its session-usage insights and took 19.4 s (24 s wall) on the
 * deployment host, past the old 20 s, so every reading failed as CAPACITY_SENSOR_FAILED. 35 s leaves room under the
 * 45 s collector bound together with the two identity reads, whose sum stays capped at COLLECTOR_TIMEOUT_MS.
 */
const NON_INTERACTIVE_TIMEOUT_MS = 35_000;

/**
 * `claude -p "/usage"` prints the account windows and spends nothing: measured `num_turns: 0`,
 * `total_cost_usd: 0`, `output_tokens: 0`, two seconds. `/usage` is a local slash command the
 * CLI marks non-interactive, so this is the tool's own contract rather than its rendering.
 *
 * `--safe-mode` keeps the credential path and skips hooks. `--bare` must never be used here: it
 * refuses the keychain and returns a session-cost stub with no windows, which is a silent wrong
 * answer rather than a failure.
 */
export const CLAUDE_NON_INTERACTIVE_ARGS = [
  "-p",
  "--output-format",
  "json",
  "--safe-mode",
  "--max-turns",
  "1",
  "/usage",
] as const;

/**
 * #1099 — `claude auth status --json`, the CLI's own statement of the account it is signed in as.
 * Measured 2026-10-17 on the deployment host: answered locally in 0.13 s. It names the organization
 * (`orgId`, a UUID) and the signed-in address. Run with the environment `/usage` runs with, it reads
 * the same credential store, so it names the account whose windows `/usage` reports. Neither value
 * is kept or logged: only their digest (`claudeAccountDigest`).
 */
export const CLAUDE_ACCOUNT_IDENTITY_ARGS = ["auth", "status", "--json"] as const;

/**
 * #1099 review r2 — the most one account-identity read may take. Measured at 0.13 s (above); 5 s is
 * headroom for a slow host, not a measurement.
 */
export const CLAUDE_ACCOUNT_IDENTITY_TIMEOUT_MS = 5_000;

/**
 * #1099 review r2 — the one deadline a whole Claude collection runs under: identity, then `/usage`,
 * then identity. Each identity read used to get the usage read's own 20 s, so two slow identity reads
 * around a healthy 10 s usage read took 50 s, past the 45 s collector bound and the doctor's 45 s
 * capacity deadline, and the reading arrived after the report that needed it.
 *
 * The usage read keeps its whole timeout; the identity reads get only what is left beside it. An
 * identity read that runs out costs the reading its account (it is then never restored after a
 * restart) and never costs the reading itself. Capped at `COLLECTOR_TIMEOUT_MS`, the bound the
 * callers derive their deadlines from.
 */
export const claudeCollectionBudgetMs = (usageTimeoutMs: number): number =>
  Math.min(COLLECTOR_TIMEOUT_MS, usageTimeoutMs + 2 * CLAUDE_ACCOUNT_IDENTITY_TIMEOUT_MS);

/**
 * One deadline for a whole collection, on the monotonic clock so a wall-clock step cannot move it.
 * `within` does not rely on a probe honouring the timeout it was handed: past `withinMs`, the answer
 * is `expired`, whatever the probe is still doing.
 */
class CollectionDeadline {
  private readonly endsAt: number;

  constructor(budgetMs: number) {
    this.endsAt = performance.now() + budgetMs;
  }

  remainingMs(): number {
    return Math.max(0, Math.floor(this.endsAt - performance.now()));
  }

  async within<T>(withinMs: number, work: () => Promise<T>, expired: T): Promise<T> {
    const running = work();
    let timer: NodeJS.Timeout | undefined;
    // Armed after the work starts, so a probe whose own timer is due at the same moment answers first.
    const spent = new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(expired), withinMs);
    });
    try {
      return await Promise.race([running, spent]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** What a read the deadline stopped answers: it did not finish, so it established nothing. */
const DEADLINE_SPENT = { stdout: "", stderr: "", code: null, timedOut: true } as const;

/**
 * The digest of the account a `claude auth status --json` run names, or null when the run failed,
 * is not signed in, or names no organization or address. The address is lower-cased because the
 * provider treats it case-insensitively. Raw values never leave this function.
 */
export const claudeAccountDigest = (outcome: {
  stdout: string;
  code: number | null;
  timedOut?: boolean;
  spawnError?: { code?: string; message: string };
}): string | null => {
  if (outcome.spawnError || outcome.timedOut === true || outcome.code !== 0) return null;
  let status: unknown;
  try {
    status = JSON.parse(outcome.stdout);
  } catch {
    return null;
  }
  if (!status || typeof status !== "object" || Array.isArray(status)) return null;
  const { loggedIn, orgId, email } = status as Record<string, unknown>;
  if (loggedIn !== true || typeof orgId !== "string" || typeof email !== "string") return null;
  const organization = orgId.trim();
  const address = email.trim().toLowerCase();
  if (organization.length === 0 || address.length === 0) return null;
  return sha256(`claude-account\u0000${organization}\u0000${address}`);
};

/**
 * A reading's `source` is its provenance (`<collector>:<provider>;raw-output-digest:<digest>`), and
 * the account a collector measured is provenance too, so it travels there as one more field:
 * `;account-digest:sha256:<hex>`. Only a collector that established the account adds it.
 */
export const withAccountDigest = (source: string, accountDigest: string | null): string =>
  accountDigest === null ? source : `${source};account-digest:${accountDigest}`;

/** Whether `value` has the shape of an account digest: `sha256:` and 64 lower-case hex digits. */
export const isAccountDigest = (value: unknown): value is string =>
  typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value);

/** The account digest `source` states, or null when it states none, states two, or states a malformed one. */
export const accountDigestOfSource = (source: string): string | null => {
  const stated = [...source.matchAll(/(?:^|;)account-digest:([^;]*)/gu)];
  if (stated.length !== 1) return null;
  const digest = stated[0]![1];
  return isAccountDigest(digest) ? digest : null;
};

/**
 * What a quota read needs and nothing else. The daemon's environment is not a safe default for
 * a spawned provider CLI: it carries the operator credential, and a provider-credential
 * variable in it silently redirects which account is measured.
 */
export const nonInteractiveEnvironment = (): NodeJS.ProcessEnv => ({
  PATH: process.env["PATH"] ?? "",
  HOME: process.env["HOME"] ?? "",
  // Measured 2026-08-19, and the reason is not obvious enough to leave unwritten: without
  // `USER` the CLI answers `/usage` with a cost-and-duration summary instead of the
  // subscription windows. Five lines that parse as nothing, so the reading fails as
  // "stated no quota window" and the provider goes ERROR while its quota is fine.
  //
  //   PATH HOME LANG LC_ALL              → cost summary
  //   … + TMPDIR / LOGNAME / SHELL / TERM → cost summary
  //   … + USER                            → the usage report
  //
  // launchd supplies USER to the daemon, so this passes through rather than inventing one.
  ...(process.env["USER"] ? { USER: process.env["USER"] } : {}),
  ...(process.env["SHELL"] ? { SHELL: process.env["SHELL"] } : {}),
  // Pinned so a localised build cannot state its windows in a language this parser then
  // silently drops — the drop is what makes a spent window disappear.
  LANG: "C.UTF-8",
  LC_ALL: "C",
});

export class SpawnNonInteractiveUsageProbe implements NonInteractiveUsageProbe {
  constructor(private readonly args: readonly string[]) {}

  async run(input: { binary: string; timeoutMs: number }): Promise<{
    stdout: string;
    stderr: string;
    code: number | null;
    timedOut: boolean;
    // Declared here as well as on the interface. `implements` does not require it — an optional
    // member is assignable whether or not the class restates it — so a caller holding the class
    // type rather than the interface was told the field does not exist (TS2339).
    spawnError?: { code?: string; message: string };
    cleanupError?: string;
  }> {
    return new Promise((resolve) => {
      // Detached, so the whole process group can be killed. A grandchild that inherits the pipe
      // keeps `close` from ever firing, and resolving only on `close` means the capacity refresh
      // — which `Daemon.start()` awaits — never returns. That is a hang, not a slow read.
      const child = spawn(input.binary, [...this.args], {
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
        // Not the daemon's environment: an allowlist
        // (#564): the daemon's own environment carries ACP_OPERATOR_TOKEN and can carry
        // CLAUDE_SECURESTORAGE_CONFIG_DIR, which is the exact variable that made a probe read
        // the wrong credential store. A quota read needs none of it.
        env: nonInteractiveEnvironment(),
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      // FIX-1148-R2 — settling decides the outcome; the call returns it once the CLI this probe owns,
      // and SIGKILLs on settling, has emitted `exit`. That is Node's word that the DIRECT child ended
      // and was reaped, not that every descendant did; one holding a pipe still does not hold the
      // return, which never waits for `close`. The existing timeout is split, not extended: the work
      // ends `cleanupReserveMs` before it, and an exit the OS has not confirmed by the timeout is
      // returned there as `cleanupError` with a null code, never as the outcome.
      type Decided = {
        stdout: string;
        stderr: string;
        code: number | null;
        timedOut: boolean;
        spawnError?: { code?: string; message: string };
      };
      let decided: Decided | null = null;
      let exited = false;
      let returned = false;
      const ownedPid = ownedProcessGroup(child.pid);
      const returnDecided = (): void => {
        if (returned || decided === null) return;
        returned = true;
        clearTimeout(timer);
        clearTimeout(deadline);
        resolve(decided);
      };
      const finish = (outcome: {
        code: number | null;
        timedOut: boolean;
        spawnError?: { code?: string; message: string };
      }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          if (ownedPid !== null) process.kill(-ownedPid, "SIGKILL");
        } catch {
          /* the group is already gone */
        }
        // `stderr` carries what the child wrote, and nothing else. A spawn failure travels in its
        // own field: folded in here, "the child complained" and "there was never a child" become
        // one string, and no caller can tell which one it is holding.
        decided = {
          stdout,
          stderr,
          code: outcome.code,
          timedOut: outcome.timedOut,
          ...(outcome.spawnError ? { spawnError: outcome.spawnError } : {}),
        };
        // FIX-1148-R3 — settled is the end of reading, on every path: exit, spawn failure, the end of
        // the work and the deadline. Nothing written afterwards is buffered, and the pipes are let go
        // now: a descendant outside the killed group that inherited stdout or stderr kept this handle,
        // and the caller's process with it, alive after a HEALTHY return. The `error` listeners stay on;
        // a destroyed stream emits no error of its own.
        child.stdout.off("data", onStdout);
        child.stderr.off("data", onStderr);
        child.stdout.destroy();
        child.stderr.destroy();
        if (exited || ownedPid === null) returnDecided();
      };
      // Settle on the timer itself rather than waiting for a close that may never come.
      const reserveMs = cleanupReserveMs(input.timeoutMs);
      const timer = setTimeout(() => finish({ code: null, timedOut: true }), input.timeoutMs - reserveMs);
      // The end of the work, armed first and due no later, has settled the probe by now, so `finish`
      // here does nothing; a probe not yet returned has an owned CLI whose exit is unconfirmed.
      const deadline = setTimeout(() => {
        finish({ code: null, timedOut: true });
        if (returned || ownedPid === null || decided === null) return;
        returned = true;
        clearTimeout(timer);
        resolve({
          ...decided,
          code: null,
          cleanupError: cleanupUnconfirmed(
            "the owned non-interactive /usage CLI",
            ownedPid,
            decided.timedOut ? "it did not finish in time" : "its outcome had been decided",
          ),
        });
      }, input.timeoutMs);
      const onStdout = (chunk: Buffer): void => {
        stdout += chunk.toString();
      };
      const onStderr = (chunk: Buffer): void => {
        stderr += chunk.toString();
      };
      child.stdout.on("data", onStdout);
      child.stderr.on("data", onStderr);
      // A read error on an owned pipe, before or after settling, ends only that stream; the outcome is
      // still the CLI's exit or the timeout. Unheard, it would be an uncaught exception, and `src` has
      // no handler for one.
      child.stdout.on("error", ignoreOwnedStreamError);
      child.stderr.on("error", ignoreOwnedStreamError);
      child.once("error", (error: NodeJS.ErrnoException) =>
        finish({
          code: null,
          timedOut: false,
          spawnError: { ...(error.code === undefined ? {} : { code: error.code }), message: error.message },
        }),
      );
      // `exit` fires when the process goes, whether or not a descendant still holds the pipe.
      child.once("exit", (code) => {
        exited = true;
        finish({ code, timedOut: false });
        returnDecided();
      });
    });
  }
}

/**
 * FIX-1148-R2 — the part of a probe's existing timeout kept for cleanup alone. The work stops this
 * much before the deadline, so a probe that has to SIGKILL its owned child still has time to see it
 * exit and reaped before the deadline; the deadline itself does not move. Measured: SIGKILL to `exit`
 * took 0.5 to 2.6 ms, so a quarter of the timeout, at most 500 ms, is wide room and not the work's.
 */
const CLEANUP_RESERVE_CAP_MS = 500;
const cleanupReserveMs = (timeoutMs: number): number =>
  Math.max(0, Math.min(CLEANUP_RESERVE_CAP_MS, Math.floor(timeoutMs / 4)));

/** A pid this probe can signal as its own process group: never `kill(0)` (its own group) or `kill(-1)` (everything). */
const ownedProcessGroup = (pid: number | undefined): number | null =>
  pid === undefined || !Number.isSafeInteger(pid) || pid <= 1 ? null : pid;

/** Heard so it is not uncaught, and nothing else: a pipe that failed has said all it will. */
const ignoreOwnedStreamError = (): void => undefined;

/**
 * What a probe returns when the deadline came and the operating system had not confirmed its owned
 * child's exit: a failure that says so, never the result as though the cleanup had completed.
 */
const cleanupUnconfirmed = (what: string, pid: number, decided: string): string =>
  `cleanup failed: ${what} (pid ${pid}) was sent SIGKILL, but its exit was not confirmed by the deadline, ` +
  `so it may still be running; ${decided}`;
export const CAPABILITIES: Readonly<Record<UsageProvider, readonly string[]>> = {
  gpt: ["ceo", "blind-review", "worker", "luna-worker"],
  claude: ["cto", "ceo", "blind-review", "worker"],
};

/**
 * One exchange with the Codex app-server, which states the account's rate limits as fields.
 *
 * The app-server is a *server*, and that is the whole hazard. Measured on 0.146.0: the correct
 * handshake answers in 1.6–2.2s and the process then never exits, so awaiting `exit` or `close`
 * is an unbounded wait on a startup path. Sending the read without `initialize` first is a
 * 56ms `-32600`, not a hang — the handshake was never the problem. This decides on the
 * response and kills the group; it waits for the process to end only once killed, and only
 * within its own timeout.
 *
 * `account/usage/read` is a different method: lifetime token activity, the chart the TUI draws.
 * It cannot answer whether work may be dispatched and must not be mistaken for this one.
 */
export interface CodexRateLimitProbe {
  read(input: { binary: string; timeoutMs: number; codexHome: string }): Promise<unknown>;
}

/**
 * How the app-server is started, when the caller confines it: the exact process to spawn (a
 * `sandbox-exec` wrapping the CLI), its environment and its working directory. Absent, the CLI is
 * spawned directly. The production Codex adapter always supplies one (`cli-adapters.ts`).
 */
export interface CodexAppServerLaunch {
  file: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
}

/**
 * What the operating system reported about the process a read launched. It is taken from that process's
 * own `exit` and `error` events and never from whichever stream, timer or pipe settled the read first, so a
 * confining launcher's own refusal (its exit status, or its failure to spawn) survives any settling order.
 *
 * - `exited`: it ended, with this status, or with the signal that ended it (status null).
 * - `not-spawned`: the operating system never started it (the errno).
 * - `unconfirmed`: it was started, and the read ended before its exit was confirmed.
 */
export type CodexAppServerLaunchOutcome =
  | { readonly kind: "exited"; readonly exitCode: number | null; readonly signal: NodeJS.Signals | null }
  | { readonly kind: "not-spawned"; readonly errno: string }
  | { readonly kind: "unconfirmed" };

/** Every failed read, with the launched process's outcome attached. */
export class CodexAppServerFailed extends Error {
  constructor(message: string, readonly launch: CodexAppServerLaunchOutcome) {
    super(message);
    this.name = "CodexAppServerFailed";
  }
}

const errnoOf = (error: unknown): string =>
  error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "no errno";

export class SpawnCodexRateLimitProbe implements CodexRateLimitProbe {
  async read(input: { binary: string; timeoutMs: number; codexHome: string; launch?: CodexAppServerLaunch }): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const neverStarted = (error: unknown): Error => {
        const message = error instanceof Error ? error.message : "a non-error value was thrown";
        return new Error(
          `codex app-server never started: the operating system could not spawn the configured CLI at ` +
            `${input.binary} (${errnoOf(error)}: ${message})`,
        );
      };
      // Recorded from the process's own events only; see `CodexAppServerLaunchOutcome`.
      let launched: CodexAppServerLaunchOutcome | null = null;
      const failed = (message: string): CodexAppServerFailed => {
        const outcome: CodexAppServerLaunchOutcome = launched ?? { kind: "unconfirmed" };
        const status = outcome.kind !== "exited" ? ""
          : outcome.exitCode === null ? ` (ended by ${outcome.signal ?? "a signal"})` : ` (exit ${outcome.exitCode})`;
        return new CodexAppServerFailed(`${message}${status}`, outcome);
      };
      let child: ReturnType<typeof spawn>;
      try {
        const launch = input.launch;
        child = launch
          ? spawn(launch.file, [...launch.args], {
            stdio: ["pipe", "pipe", "pipe"],
            detached: true,
            env: launch.env,
            ...(launch.cwd === undefined ? {} : { cwd: launch.cwd }),
          })
          : spawn(input.binary, ["app-server", "--stdio"], {
            stdio: ["pipe", "pipe", "pipe"],
            detached: true,
            // CODEX_HOME is pinned, never inherited. A daemon can be started under an environment
            // naming a different Codex home — this machine has two — and reading the wrong one
            // reports another account's quota while looking entirely healthy.
            env: { ...nonInteractiveEnvironment(), CODEX_HOME: input.codexHome },
          });
      } catch (error) {
        launched = { kind: "not-spawned", errno: errnoOf(error) };
        reject(failed(neverStarted(error).message));
        return;
      }
      const childStdin = child.stdin;
      const childStdout = child.stdout;
      if (!childStdin || !childStdout) {
        child.kill("SIGKILL");
        reject(failed("codex app-server started without the required stdio pipes"));
        return;
      }
      let buffer = "";
      let settled = false;
      let asked = false;
      // FIX-1148-R2 — settling decides the answer; the call returns it only once the server, which
      // this probe owns and SIGKILLs on settling, is confirmed exited: `exit` is Node's word that this
      // direct child ended and was reaped, not that its descendants did. Returning at the decision left the server running past the return. The existing
      // timeout is split, not extended: the work ends `cleanupReserveMs` before it, and a server whose
      // exit the OS has not confirmed by the timeout is a cleanup failure, never the answer.
      let decided: { value?: unknown; error?: string } | null = null;
      let exited = false;
      let returned = false;
      const ownedPid = ownedProcessGroup(child.pid);
      const returnDecided = (): void => {
        if (returned || decided === null) return;
        returned = true;
        clearTimeout(timer);
        clearTimeout(deadline);
        if (decided.error) reject(failed(decided.error));
        else resolve(decided.value);
      };
      const finish = (outcome: { value?: unknown; error?: string }): void => {
        if (settled) return;
        settled = true;
        decided = outcome;
        clearTimeout(timer);
        try {
          if (ownedPid !== null) process.kill(-ownedPid, "SIGKILL");
        } catch {
          /* the group is already gone */
        }
        // FIX-1148-R1 — settled is the end of reading. Nothing the server says afterwards is parsed, and
        // the pipes are let go now: a late line once crashed the caller after a stdin failure had
        // already settled it, and a descendant outside the killed group that inherited stdout kept
        // this handle, and the caller's process with it, alive past the timeout. The stdin `error`
        // listener stays on; a destroyed stream emits no error of its own.
        childStdout.off("data", onData);
        childStdout.destroy();
        child.stderr?.destroy();
        childStdin.destroy();
        if (exited || ownedPid === null) returnDecided();
      };
      const reserveMs = cleanupReserveMs(input.timeoutMs);
      const timer = setTimeout(
        () => finish({ error: "codex app-server did not answer in time" }),
        input.timeoutMs - reserveMs,
      );
      // The end of the work, armed first and due no later, has settled the probe by now, so `finish`
      // here does nothing; a probe not yet returned has an owned server whose exit is unconfirmed.
      const deadline = setTimeout(() => {
        finish({ error: "codex app-server did not answer in time" });
        if (returned || ownedPid === null) return;
        returned = true;
        clearTimeout(timer);
        reject(failed(cleanupUnconfirmed("the owned codex app-server", ownedPid, decided?.error ?? "an answer was read")));
      }, input.timeoutMs);
      const send = (message: unknown): void => void childStdin.write(`${JSON.stringify(message)}\n`);
      // FIX-STDIN-SIBLINGS — before the first `send`, and for as long as the stream lives. A server
      // that is gone, or has shut its stdin, when a request is written fails the write with EPIPE; an
      // `error` event nobody hears is an uncaught exception, and `src` has no handler for one. A
      // request the server did not take has no answer, so this is the probe's failure, and anything
      // the server says afterwards is not read as one. Nothing waits for stdin to close.
      childStdin.on("error", (error: NodeJS.ErrnoException) =>
        finish({
          error: `codex app-server did not take its request (${error.code ?? error.message}), so no rate-limit answer is read`,
        }),
      );

      const onData = (chunk: Buffer): void => {
        if (settled) return;
        buffer += chunk.toString();
        let newline: number;
        while (!settled && (newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (!line.trim()) continue;
          let parsed: unknown;
          try {
            // A leading BOM makes the whole line unparseable, which reads as a server that
            // never answered — a full timeout rather than a refusal.
            parsed = JSON.parse(line.replace(/^\uFEFF/, ""));
          } catch {
            continue;
          }
          // FIX-1148-R1 — `null`, a number, a string or an array parses but is no JSON-RPC message,
          // and reading `.id` off `null` threw out of this handler and ended the caller's process.
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
          const message = parsed as { id?: unknown; result?: unknown; error?: unknown };
          // JSON-RPC ids may be strings. Comparing with === to a number meant a stack that
          // echoed "0" never got the read sent, and one that echoed "1" was never answered:
          // both spent the entire timeout looking like an unresponsive server.
          const id = typeof message.id === "string" || typeof message.id === "number" ? Number(message.id) : null;
          if (id === 0 && !asked) {
            asked = true;
            send({ method: "initialized" });
            send({ method: "account/rateLimits/read", id: 1, params: {} });
            // Anything already buffered was written before the request existed, so it cannot be
            // the answer to it. Keeping it let a generous window that arrived alongside the
            // handshake be taken as the reading, ahead of the real one.
            buffer = "";
            break;
          }
          // A response, not a request: a server-originated message carrying a method is not
          // the answer to anything this sent.
          if (id === 1 && asked && !("method" in message)) {
            if (message.error) finish({ error: "account/rateLimits/read was refused" });
            else finish({ value: message.result });
          }
        }
      };
      childStdout.on("data", onData);
      childStdout.on("error", (error: NodeJS.ErrnoException) =>
        finish({ error: `codex app-server's output failed (${error.code ?? error.message}), so no rate-limit answer is read` }),
      );
      child.once("error", (error) => {
        // No pid is a process the OS never started; with one, this is a failed signal and `exit` still decides.
        if (child.pid === undefined) launched ??= { kind: "not-spawned", errno: errnoOf(error) };
        finish({ error: neverStarted(error).message });
      });
      // To notice a process that died before answering, and to confirm a settled probe's server is
      // gone before the call returns. The answer never arrives this way.
      child.once("exit", (code, signal) => {
        exited = true;
        launched = { kind: "exited", exitCode: code, signal };
        finish({ error: "codex app-server exited before answering" });
        returnDecided();
      });
      send({ method: "initialize", id: 0, params: { clientInfo: { name: "agent-control-plane", version: "1.0.0" } } });
    });
  }
}

/**
 * A stated percentage, or nothing. `Number()` maps `null`, `""`, `[]` and `false` to **0**, and
 * a zero used-percentage is a *full* window — so every one of those absences was reported as
 * complete headroom. Only a real number, or a string that is entirely a number, is a statement.
 */
const statedPercent = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 100 ? parsed : null;
};

const codexWindowId = (windowDurationMins: number): string => {
  if (windowDurationMins % 1440 === 0) return `${windowDurationMins / 1440}d`;
  if (windowDurationMins % 60 === 0) return `${windowDurationMins / 60}h`;
  return `${windowDurationMins}m`;
};

/**
 * One stated window. `primary: null` is *unknown* — the app-server returns it when the last
 * turn carried no limit information, and this machine's freshest session file has exactly that.
 * Reading an absence as either extreme is the failure this whole change exists to end.
 */
const codexBucket = (window: unknown, provider: UsageProvider, fallbackId: string): CapacityBucket | null => {
  if (!window || typeof window !== "object") return null;
  const value = window as { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown };
  const usedPercent = statedPercent(value.usedPercent);
  if (usedPercent === null) return null;
  const durationMins = Number(value.windowDurationMins);
  const resetsAtSeconds = Number(value.resetsAt);
  return {
    id: Number.isFinite(durationMins) && durationMins > 0 ? codexWindowId(durationMins) : fallbackId,
    remainingPercent: 100 - usedPercent,
    resetAt: Number.isFinite(resetsAtSeconds) && resetsAtSeconds > 0 ? new Date(resetsAtSeconds * 1000).toISOString() : null,
    capabilities: [...CAPABILITIES[provider]],
    measuredAs: "used",
  };
};

export const parseCodexRateLimits = (
  provider: UsageProvider,
  payload: unknown,
): { ok: true; buckets: CapacityBucket[] } | { ok: false; error: string } => {
  if (!payload || typeof payload !== "object") {
    return { ok: false, error: "account/rateLimits/read returned no object" };
  }
  // The response nests the snapshot under `rateLimits` on this build; older shapes state it at
  // the top level. Accept either rather than depending on one nesting.
  const outer = payload as Record<string, unknown>;
  const inner = outer["rateLimits"];
  const record = (inner && typeof inner === "object" ? inner : outer) as Record<string, unknown>;

  const buckets: CapacityBucket[] = [];
  const primary = codexBucket(record["primary"], provider, "primary");
  const secondary = codexBucket(record["secondary"], provider, "secondary");
  for (const bucket of [primary, secondary]) {
    if (!bucket) continue;
    const existing = buckets.findIndex((seen) => seen.id === bucket.id);
    // Two windows of the same duration are the same window stated twice. Keeping the first
    // discarded a spent secondary behind a healthy primary; the lower reading is the one that
    // cannot admit work the account will not cover.
    if (existing < 0) buckets.push(bucket);
    else if ((bucket.remainingPercent ?? -1) < (buckets[existing]!.remainingPercent ?? -1)) buckets[existing] = bucket;
  }

  // A stated block outranks any percentage beside it. The other values name different blocks —
  // workspace credits, a member cap — and every one of them is equally disqualifying, so none
  // of them is read as quota.
  const reached = record["rateLimitReachedType"];
  if (typeof reached === "string" && reached.length > 0) {
    return {
      ok: true,
      buckets:
        buckets.length > 0
          ? buckets.map((bucket) => ({ ...bucket, remainingPercent: 0 }))
          : [{ id: "account", remainingPercent: 0, resetAt: null, capabilities: [...CAPABILITIES[provider]], measuredAs: "used" }],
    };
  }
  if (buckets.length === 0) {
    return { ok: false, error: "account/rateLimits/read stated no usable window; an absent limit is unknown, not unlimited" };
  }
  return { ok: true, buckets };
};

/** How long a HEALTHY shared usage reading is handed out again with its original `observedAt`. */
export const SHARED_USAGE_REUSE_MS = 30_000;

/**
 * One usage read shared by every adapter that runs the same binary against the same login.
 *
 * Claude's `/usage` takes 6-20 s (it also scans a week of local transcripts) and every role's probe
 * reads the same keychain login, so asking once per role in sequence spent the doctor's whole sweep
 * budget. Concurrent callers join the read in flight; a HEALTHY reading that finished under
 * `SHARED_USAGE_REUSE_MS` ago is returned again unchanged, so `refreshForRole` sees the same
 * observation (same `observedAt`) rather than a new one. A failed or thrown read is never reused.
 */
export class SharedUsageRead implements UsageCollector {
  #inFlight: Promise<CapacityReading> | null = null;
  #last: { reading: CapacityReading; finishedAtMs: number } | null = null;

  constructor(private readonly clock: Clock, private readonly inner: UsageCollector) {}

  async collect(): Promise<CapacityReading> {
    const last = this.#last;
    // A clock set back gives a negative age, which is no evidence of a recent read.
    const ageMs = last ? this.clock.now().getTime() - last.finishedAtMs : -1;
    if (last && ageMs >= 0 && ageMs < SHARED_USAGE_REUSE_MS) return structuredClone(last.reading);
    if (!this.#inFlight) {
      this.#inFlight = (async () => {
        try {
          const reading = await this.inner.collect();
          this.#last = reading.sensorHealth === "HEALTHY"
            ? { reading: structuredClone(reading), finishedAtMs: this.clock.now().getTime() }
            : null;
          return reading;
        } catch (error) {
          this.#last = null;
          throw error;
        } finally {
          this.#inFlight = null;
        }
      })();
    }
    return structuredClone(await this.#inFlight);
  }
}

export class ClaudeUsageCollector implements UsageCollector {
  protected readonly provider = "claude" as const;

  private readonly probe: NonInteractiveUsageProbe;
  private readonly probeTimeoutMs: number;
  private readonly identity: NonInteractiveUsageProbe | null;

  constructor(private readonly claudeOptions: UsageCollectorOptions) {
    this.probe = claudeOptions.nonInteractive ?? new SpawnNonInteractiveUsageProbe(CLAUDE_NON_INTERACTIVE_ARGS);
    this.probeTimeoutMs = claudeOptions.timeoutMs ?? NON_INTERACTIVE_TIMEOUT_MS;
    this.identity = claudeOptions.accountIdentity !== undefined
      ? claudeOptions.accountIdentity
      : claudeOptions.nonInteractive
        ? null
        : new SpawnNonInteractiveUsageProbe(CLAUDE_ACCOUNT_IDENTITY_ARGS);
  }

  /**
   * The digest of the account the CLI is signed in as, or null; a failed read is no identity, and so
   * is one with no time left once `reserveMs` is kept for what follows it under `deadline`.
   */
  private async accountDigest(deadline: CollectionDeadline, reserveMs: number): Promise<string | null> {
    const identity = this.identity;
    if (!identity) return null;
    const timeoutMs = Math.min(CLAUDE_ACCOUNT_IDENTITY_TIMEOUT_MS, deadline.remainingMs() - reserveMs);
    if (timeoutMs <= 0) return null;
    try {
      return claudeAccountDigest(
        await deadline.within(
          timeoutMs,
          () => identity.run({ binary: this.claudeOptions.binary, timeoutMs }),
          DEADLINE_SPENT,
        ),
      );
    } catch {
      return null;
    }
  }

  /** Reads the account windows from the CLI's own non-interactive `/usage`; an unreadable quota refuses. */
  async collect(): Promise<CapacityReading> {
    const observedAt = this.claudeOptions.clock.nowIso();
    let outcome: {
      stdout: string;
      stderr: string;
      code: number | null;
      timedOut?: boolean;
      spawnError?: { code?: string; message: string };
      cleanupError?: string;
    };
    // #1099 — the account is read on both sides of the usage read, and only an account named the same
    // by both is the one measured: a sign-in that changed in between leaves the reading unbound.
    // Review r2: all three reads share one deadline, and the usage read's time is kept for it first.
    const usageTimeoutMs = Math.min(this.probeTimeoutMs, COLLECTOR_TIMEOUT_MS);
    const deadline = new CollectionDeadline(claudeCollectionBudgetMs(usageTimeoutMs));
    const accountBefore = await this.accountDigest(deadline, usageTimeoutMs);
    try {
      const timeoutMs = Math.min(usageTimeoutMs, deadline.remainingMs());
      outcome = await deadline.within(
        timeoutMs,
        () => this.probe.run({ binary: this.claudeOptions.binary, timeoutMs }),
        DEADLINE_SPENT,
      );
    } catch (error) {
      // `spawn` does not always reach the `error` event. It throws synchronously when an argument
      // is rejected before any syscall — an empty binary gives ERR_INVALID_ARG_VALUE — and when
      // the spawn attempt itself returns an errno to the caller, which a path whose parent is a
      // file does with ENOTDIR. Both arrive here with no `spawnError` to read, and Node's own
      // text names neither the attempt nor the path: `spawn ENOTDIR`, on its own, is the same
      // sentence without a subject that #954 was about, one layer up from the branch below.
      //
      // So this states what was attempted and leaves the thrown message to say the rest. It does
      // not classify why the throw happened: the only evidence available on this side is that
      // message, and deciding a cause by matching on it is exactly the inference the spawn-error
      // field was added to avoid.
      const digest = sha256("");
      const thrown = error instanceof Error ? error.message : "a non-error value was thrown";
      return failedReading(
        this.provider,
        observedAt,
        `non-interactive-/usage:${this.provider};raw-output-digest:${digest}`,
        digest,
        `non-interactive /usage never started: spawning the configured CLI at ${this.claudeOptions.binary} ` +
          `threw before any process existed (${thrown})`,
      );
    }
    const raw = `${outcome.stdout}${outcome.stderr ? `\n${outcome.stderr}` : ""}`;
    const digest = sha256(raw);
    const source = `non-interactive-/usage:${this.provider};raw-output-digest:${digest}`;

    // The envelope, not the prose, says whether the command ran. `is_error` and a non-zero exit
    // are different failures — a refused trust prompt exits zero with an error envelope.
    let envelope: { is_error?: unknown; result?: unknown } | null = null;
    try {
      envelope = JSON.parse(outcome.stdout) as { is_error?: unknown; result?: unknown };
    } catch {
      envelope = null;
    }
    // No process was ever created, which is not an exit, and must be settled before any branch
    // that reads `code` — `code` is null here for the same reason it is null after a signal. A pin
    // whose target the provider's updater had deleted was reported as "exited on a signal" every
    // three minutes for four and a half hours (#954): a sentence about a process that started and
    // died, for one that never started. The errno and the path that was tried are what an operator
    // needs in order to reach the pin, so both are stated here rather than hashed into the digest.
    if (outcome.spawnError) {
      return failedReading(
        this.provider,
        observedAt,
        source,
        digest,
        `non-interactive /usage never started: the operating system could not spawn the configured CLI at ` +
          `${this.claudeOptions.binary} (${outcome.spawnError.code ?? "no errno"}: ${outcome.spawnError.message})`,
      );
    }
    // FIX-1148-R2 — the CLI's exit was never confirmed: what it wrote is not an answer, and the
    // failure says so rather than reading as a plain timeout.
    if (outcome.cleanupError !== undefined) {
      return failedReading(this.provider, observedAt, source, digest, `non-interactive /usage ${outcome.cleanupError}`);
    }
    // A read that was killed or exited badly is not a reading, whatever landed in the buffer.
    // A complete envelope can already be buffered when the timer fires, and filing that as
    // healthy reports a quota from a process that did not finish saying it. The timer resolves
    // with a null code, so this one check covers both — a separate `timedOut` gate passed every
    // mutation, which is what an unreachable one does.
    if (outcome.code !== 0) {
      return failedReading(
        this.provider,
        observedAt,
        source,
        digest,
        outcome.timedOut === true
          ? "non-interactive /usage did not finish in time"
          : `non-interactive /usage exited ${outcome.code ?? "on a signal"}`,
      );
    }
    if (!envelope || typeof envelope.result !== "string") {
      return failedReading(
        this.provider,
        observedAt,
        source,
        digest,
        outcome.code === 0
          ? "non-interactive /usage returned no JSON envelope; the CLI's output contract may have changed"
          : `non-interactive /usage exited ${outcome.code ?? "on a signal"} without a JSON envelope`,
      );
    }
    // Anything but an explicit `false` is not a claim of success. Refusing only on boolean
    // `true` accepted `"true"`, `1`, and an omitted field as if the run had gone well.
    if (envelope.is_error !== false) {
      return failedReading(
        this.provider,
        observedAt,
        source,
        digest,
        "non-interactive /usage did not state a successful envelope",
      );
    }

    const parsed = parseNonInteractiveUsage(this.provider, envelope.result, observedAt);
    if (!parsed.ok) return failedReading(this.provider, observedAt, source, digest, parsed.error);
    // No account before means none can match after, so the second read would spend time for nothing.
    const accountAfter = accountBefore === null ? null : await this.accountDigest(deadline, 0);
    return {
      provider: this.provider,
      sensorHealth: "HEALTHY",
      runtimeHealth: "UNKNOWN",
      observedAt,
      buckets: parsed.buckets,
      source: withAccountDigest(source, accountBefore !== null && accountBefore === accountAfter ? accountBefore : null),
      rawOutputDigest: digest,
    };
  }
}

export class CodexUsageCollector implements UsageCollector {
  protected readonly provider = "gpt" as const;

  private readonly rateLimits: CodexRateLimitProbe;
  private readonly probeTimeoutMs: number;
  private readonly codexHome: string;

  constructor(private readonly codexOptions: UsageCollectorOptions) {
    this.rateLimits = codexOptions.codexRateLimits ?? new SpawnCodexRateLimitProbe();
    this.probeTimeoutMs = codexOptions.timeoutMs ?? NON_INTERACTIVE_TIMEOUT_MS;
    this.codexHome = codexOptions.codexHome ?? join(homedir(), ".codex");
  }

  /** Asks the Codex app-server for the account's rate limits. */
  async collect(): Promise<CapacityReading> {
    const observedAt = this.codexOptions.clock.nowIso();
    let payload: unknown;
    try {
      payload = await this.rateLimits.read({
        binary: this.codexOptions.binary,
        timeoutMs: this.probeTimeoutMs,
        codexHome: this.codexHome,
      });
    } catch (error) {
      const digest = sha256("");
      return failedReading(
        this.provider,
        observedAt,
        `account-rate-limits:${this.provider};raw-output-digest:${digest}`,
        digest,
        error instanceof Error ? error.message : "account/rateLimits/read threw a non-error value",
      );
    }
    const digest = sha256(JSON.stringify(payload ?? null));
    const source = `account-rate-limits:${this.provider};raw-output-digest:${digest}`;
    const parsed = parseCodexRateLimits(this.provider, payload);
    return parsed.ok
      ? {
          provider: this.provider,
          sensorHealth: "HEALTHY",
          runtimeHealth: "UNKNOWN",
          observedAt,
          buckets: parsed.buckets,
          source,
          rawOutputDigest: digest,
        }
      : failedReading(this.provider, observedAt, source, digest, parsed.error);
  }
}

const failedReading = (
  provider: UsageProvider,
  observedAt: string,
  source: string,
  rawOutputDigest: string,
  error: string,
): CapacityReading => ({
  provider,
  sensorHealth: "ERROR",
  runtimeHealth: "UNKNOWN",
  observedAt,
  buckets: [],
  source,
  rawOutputDigest,
  error,
});

const normaliseBucketId = (value: string): string =>
  value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "usage-window";

/**
 * The account windows as `claude -p "/usage"` prints them, which is a formatter's output rather
 * than a repainted frame. The label runs greedily to the LAST colon before the percentage, so a
 * colon inside it — `Current week (UTC+09:00)` — does not cut the window in half, and it must
 * contain a letter, because a lazy label was measured eating the first digit of its own
 * percentage and reporting `99% used` as a window named "9" with 91 remaining.
 *
 *     Current session: 12% used · resets Aug 18 at 7:49pm (Asia/Seoul)
 *     Current week (all models): 64% used · resets Aug 21 at 4:59am (Asia/Seoul)
 *
 * Matched strictly, one window per line. The interactive parser had to be permissive because it
 * was re-deriving a screen; this input is one line per window with a stated label, so anything
 * that does not match this shape is a changed contract and must refuse rather than guess.
 */
const NON_INTERACTIVE_WINDOW =
  /^(?<window>.*[A-Za-z].*?)\s*[:\u2014\u00B7-]\s*(?<value>\d{1,3}(?:\.\d+)?)\s*%\s*(?<sense>used|remaining|left)\b(?<rest>.*)$/iu;

/** Every quota this line states, not only the one nearest its label. */
const EVERY_FIGURE = /(?<value>\d{1,3}(?:\.\d+)?)\s*%\s*(?<sense>used|remaining|left)\b/giu;

/**
 * A line shaped like a window statement: a label, a separator, and a percentage immediately
 * after it. Deliberately *not* requiring a known sense word — that is the whole point. A line
 * reading `Current week: 95% consumed` is a window this parser cannot read, and skipping it
 * loses the constraint while its siblings route on. Refusing there is the safe answer.
 *
 * Equally deliberately, it requires the separator. An earlier version refused on any line
 * mentioning a percentage, which made ordinary prose fatal: `You're at 12% used overall`,
 * `Tip: stop at 20% remaining` and `Error: could not refresh (12% used cached)` each killed the
 * whole reading, and a refused reading is no capacity, which is no dispatch. A parser that can
 * shut the daemon down over a tip is worse than one that steps over a sentence.
 */
const WINDOW_SHAPED = /^.*[A-Za-z].*[:\u2014\u00B7-]\s*\d{1,4}(?:\.\d+)?\s*%/iu;

/**
 * The line `claude -p "/usage"` opens with when the account is on a subscription (or, the second
 * form, running on its overage). On its own it is how the CLI answers when it could not get the
 * plan's usage. Measured on claude 2.1.283 with `--debug-file`, 2026-11-06: with its last reading
 * under a minute old the CLI printed it ("endpoint not asked"); at 156 s it requested its usage
 * endpoint itself, printed the answer and stored it; at 66 s the request came back 200 with no
 * usage fields, and the CLI printed its 66 s old reading instead. That fallback holds only while
 * the reading is under an hour old. Past it the CLI prints this line and nothing else, which is
 * what the isolated instance printed on 2026-11-05 with a five-day-old reading and no other Claude
 * session on its HOME to keep one young. The Agent SDK documents the same state as
 * `usage_report.rate_limits: null`, "when Claude Code couldn't get the plan's usage".
 */
const PLAN_POWERS_USAGE = /^You are currently using your (?:subscription|overages) to power your Claude Code usage\b/iu;

/** The reset clause inside whatever trails the percentage. */
const RESET_CLAUSE = /\bresets?\s+(?<reset>.+?)\s*$/iu;

/**
 * `Aug 21 at 4:59am (Asia/Seoul)` — a wall-clock time in a named zone, with the year implied.
 *
 * The minutes are optional because the CLI prints both forms for the same instant: successive
 * calls seconds apart gave `4:59am` and then `5am`. Requiring `:MM` made the horizon flicker
 * between resolved and null on a window whose percentage never moved — and a bucket with no
 * horizon holds its entire window in reserve, so worker admission failed and recovered every
 * few minutes with nothing in the quota to explain it.
 */
const RESET_WALL_CLOCK =
  /^(?<month>[A-Za-z]{3,9})\s+(?<day>\d{1,2})\s+at\s+(?<hour>\d{1,2})(?::(?<minute>\d{2}))?\s*(?<meridiem>am|pm)?\s*(?:\((?<zone>[A-Za-z_]+\/[A-Za-z_]+)\))?$/i;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** What a UTC instant is offset by in a named zone, so a wall-clock time there can be resolved. */
const zoneOffsetMs = (zone: string, instantMs: number): number | null => {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(instantMs));
    const field = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
    const asUtc = Date.UTC(field("year"), field("month") - 1, field("day"), field("hour"), field("minute"), field("second"));
    return Number.isFinite(asUtc) ? asUtc - instantMs : null;
  } catch {
    // An unknown zone is not a reason to invent a horizon.
    return null;
  }
};

/**
 * The year is not printed, so it is inferred as the next occurrence at or after the observation.
 * Without a resolvable horizon every bucket holds its whole window in reserve, which withholds
 * worker fan-out entirely — so this is worth resolving properly rather than returning null.
 */
export const parseResetWallClock = (text: string, observedAt: string): string | null => {
  const match = RESET_WALL_CLOCK.exec(text.trim());
  if (!match?.groups) return null;
  const month = MONTHS.indexOf(match.groups["month"]!.slice(0, 3).toLowerCase());
  const day = Number(match.groups["day"]);
  let hour = Number(match.groups["hour"]);
  const minute = match.groups["minute"] === undefined ? 0 : Number(match.groups["minute"]);
  const meridiem = match.groups["meridiem"]?.toLowerCase();
  const zone = match.groups["zone"];
  const base = Date.parse(observedAt);
  if (month < 0 || !Number.isFinite(day) || !Number.isFinite(hour) || !Number.isFinite(minute) || !Number.isFinite(base)) {
    return null;
  }
  if (minute > 59 || hour > 23) return null;
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;

  // Three years, not two. Near midnight UTC the zone is in a different calendar year, and
  // starting at UTC's meant a horizon two hours away resolved a year out — which drives the
  // reserve to hold the entire window and withholds every worker while the percentages look
  // fine. Widening the window covers that without a second source of truth for the year: a
  // zone-derived year passed every mutation once this loop existed.
  const utcYear = new Date(base).getUTCFullYear();
  for (const year of [utcYear - 1, utcYear, utcYear + 1]) {
    const wall = Date.UTC(year, month, day, hour, minute);
    // `Date.UTC` rolls a day that does not exist — Feb 31 becomes March 3 — so a stated date
    // that does not survive the round trip is not a date, and a guessed one is worse than none.
    const rolled = new Date(wall);
    if (rolled.getUTCMonth() !== month || rolled.getUTCDate() !== day) continue;
    let instant = wall;
    if (zone) {
      // Two passes: the offset is looked up at the guessed instant, then confirmed at the
      // corrected one. A single pass is wrong across a DST boundary, which Asia/Seoul does not
      // observe but other operators' zones do.
      const first = zoneOffsetMs(zone, wall);
      if (first === null) return null;
      const second = zoneOffsetMs(zone, wall - first);
      if (second === null) return null;
      instant = wall - second;
    }
    if (instant >= base) return new Date(instant).toISOString();
  }
  return null;
};

/**
 * The non-interactive reading. Refuses rather than guessing: this is a stated contract, so a
 * shape it does not produce means the contract changed and the reading is not evidence.
 */
export const parseNonInteractiveUsage = (
  provider: UsageProvider,
  text: string,
  observedAt: string,
): { ok: true; buckets: CapacityBucket[] } | { ok: false; error: string } => {
  const buckets: CapacityBucket[] = [];
  const ids = new Set<string>();
  for (const line of text.split("\n").map((value) => value.trim()).filter(Boolean)) {
    const match = NON_INTERACTIVE_WINDOW.exec(line);
    if (!match?.groups) {
      // Skipping was the whole defect. The comment above already said an unmatched shape must
      // refuse, and the loop continued instead — so a window this pattern could not read simply
      // vanished, and the windows it could read then routed on their own. A spent week dropped
      // beside a fresh session turns SUSPENDED into OPEN. Anything that states a quota and does
      // not parse ends the reading.
      if (WINDOW_SHAPED.test(line)) {
        return { ok: false, error: `non-interactive /usage stated a quota this parser could not read: ${line.slice(0, 80)}` };
      }
      continue;
    }
    const window = match.groups["window"]!.trim();
    const id = normaliseBucketId(window);
    // One line per window is the whole point of this surface. A repeated label means the shape
    // is not what it is taken to be, and guessing which line is current would reintroduce the
    // ambiguity this source exists to remove.
    if (ids.has(id)) return { ok: false, error: "non-interactive /usage repeated a quota-window label" };
    ids.add(id);
    // Every figure the line states, not only the one beside the label. A line stating two —
    // `Current session: 99% used · Current week: 10% used`, or `Current week: 12% used and 30%
    // remaining` — parsed as whichever came first and discarded the other, which reported 90
    // remaining for a line that said 1. Taking the lowest cannot admit work the tighter of the
    // two statements would refuse.
    EVERY_FIGURE.lastIndex = 0;
    let lowest: { remainingPercent: number; measuredAs: "used" | "remaining" } | null = null;
    let figure: RegExpExecArray | null;
    while ((figure = EVERY_FIGURE.exec(line)) !== null) {
      const value = Number(figure.groups?.["value"]);
      if (!Number.isFinite(value) || value < 0 || value > 100) {
        return { ok: false, error: `usage window '${window}' has an invalid percentage` };
      }
      const measuredAs = /^used$/i.test(figure.groups?.["sense"] ?? "") ? ("used" as const) : ("remaining" as const);
      const remainingPercent = measuredAs === "used" ? 100 - value : value;
      if (!lowest || remainingPercent < lowest.remainingPercent) lowest = { remainingPercent, measuredAs };
    }
    if (!lowest) continue;
    const reset = RESET_CLAUSE.exec(match.groups["rest"] ?? "")?.groups?.["reset"];
    buckets.push({
      id,
      remainingPercent: lowest.remainingPercent,
      resetAt: reset ? parseResetWallClock(reset, observedAt) : null,
      capabilities: [...CAPABILITIES[provider]],
      measuredAs: lowest.measuredAs,
    });
  }
  if (buckets.length === 0) {
    const linesRead = text.split("\n").filter(Boolean).length;
    // Still a refusal, and still no reading: a plan whose usage the CLI could not get is not a plan
    // with quota left. What changes is the sentence. The generic one also covers a trust warning
    // and the cost summary a missing `USER` produces, and an operator cannot tell those from this
    // one, which needs a fresh usage request from the CLI rather than a change to the host.
    if (text.split("\n").some((line) => PLAN_POWERS_USAGE.test(line.trim()))) {
      return {
        ok: false,
        error:
          `non-interactive /usage stated a subscription but no quota window (${linesRead} line(s) read): ` +
          "usage not available, because the CLI could not get the plan's usage and held no cached reading " +
          "recent enough to print; this is no reading, not a spent quota",
      };
    }
    return {
      ok: false,
      error:
        `non-interactive /usage stated no quota window (${linesRead} line(s) read); ` +
        "it was neither a usage report nor a recognised refusal",
    };
  }
  return { ok: true, buckets };
};
