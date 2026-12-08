import { DARWIN_START_TOKEN, readProcessStartToken } from "../core/process-argv.ts";
import { lstartSecondStartMs, processStartedAt } from "../core/process-identity.ts";

/** #1450 — whether the process behind a session still runs, judged from its pid and recorded start. */

/**
 * A three-valued answer to "is the process behind this session still running".
 *
 * Two-valued is the wrong shape here and the difference is the whole guard. `Daemon.reconcile`'s
 * own `isAlive` collapses every failure of `kill(pid, 0)` to "not alive", which is right for a
 * sweep whose worst case is marking a session ERROR that a later probe corrects. It is wrong for
 * a door that *releases an authority*: `EPERM` means the pid exists and belongs to someone else,
 * and reading that as dead would let a live incumbent be evicted by a caller who cannot even
 * signal it. So the failure modes are separated, and only `ESRCH` — or a pid whose recorded
 * start time no longer matches — is allowed to mean dead.
 */
export type SessionLiveness = "ALIVE" | "DEAD" | "UNKNOWN";

/** One format a session row records its process start in, and the reader that renders it. */
interface StartFormat {
  matches(value: string): boolean;
  read(pid: number): string | null;
}

const NATIVE_START: StartFormat = {
  matches: (value) => DARWIN_START_TOKEN.test(value),
  read: readProcessStartToken,
};

const LSTART_START: StartFormat = {
  matches: (value) => lstartSecondStartMs(value) !== null,
  read: processStartedAt,
};

/**
 * The format `recorded` was written in, or null when it is in neither format a session row
 * carries.
 *
 * A native token is matched by the pattern of the reader that writes it (`DARWIN_START_TOKEN`
 * beside `readProcessStartToken`), so this cannot drift from what the claim recorded. Only
 * `darwin-tv:` is recognised: ACP deploys on Darwin, and a `linux-clk:` row is answered
 * `UNKNOWN` rather than guessed at.
 */
const startFormatOf = (recorded: string): StartFormat | null => {
  if (NATIVE_START.matches(recorded)) return NATIVE_START;
  if (LSTART_START.matches(recorded)) return LSTART_START;
  return null;
};

/**
 * Proves — or fails to prove — that the process a session names is gone.
 *
 * `UNKNOWN` is returned wherever the evidence does not decide, and every caller here treats it
 * as a refusal. That asymmetry is deliberate: a false "dead" revokes a live authority, while a
 * false "unknown" only means an operator has to establish the fact some other way.
 *
 * The `(pid, startedAt)` comparison is the pid-reuse case, and it is the one place this returns
 * `DEAD` for a pid that answers. `src/core/process-identity.ts` states the invariant this leans
 * on: the pair stays unique for as long as the process lives, so a *different* start time on the
 * same number is positive evidence that the recorded process has exited and an unrelated one has
 * inherited its slot. Without this branch a recovery would be impossible after any pid reuse,
 * which on a busy host is a matter of hours.
 *
 * The comparison only means anything when both sides are in one format, and a session row
 * records its start in one of two: the canonical self-claim writes the native `darwin-tv:` token
 * its inspector read (`readProcessStartToken`), every other writer `ps -o lstart=` text. So the
 * live process is read in the format its row was recorded in — see `startFormatOf`. A recorded
 * start in neither format cannot be compared with anything, and is `UNKNOWN` rather than a
 * mismatch: reading it as one called a live canonical CTO dead and revoked its binding. The same
 * holds for the live value: an injected `probe.startedAt` replaces the reader, never the format
 * check, so a live value in another format than the record is `UNKNOWN` too. Only two values in
 * one format that differ are `DEAD`.
 */
export const probeSessionLiveness = (
  osPid: number | null,
  recordedStartedAt: string | null,
  probe: {
    signal?: (pid: number) => void;
    startedAt?: (pid: number) => string | null;
  } = {},
): SessionLiveness => {
  if (osPid === null || !Number.isSafeInteger(osPid) || osPid <= 0) return "UNKNOWN";
  const signal = probe.signal ?? ((pid: number) => process.kill(pid, 0));
  try {
    signal(osPid);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ESRCH") return "DEAD";
    // The process exists; this deployment simply may not signal it. Refusing is the only safe
    // reading, and it is the reading that keeps another user's live process from being treated
    // as an absent one.
    if (code === "EPERM") return "ALIVE";
    return "UNKNOWN";
  }
  // Something answers on that number. Whether it is *this* session's process is a question the
  // pid alone cannot answer.
  if (recordedStartedAt === null) return "ALIVE";
  const format = startFormatOf(recordedStartedAt);
  if (format === null) return "UNKNOWN";
  const current = (probe.startedAt ?? format.read)(osPid);
  if (current === null) return "UNKNOWN";
  if (!format.matches(current)) return "UNKNOWN";
  return current === recordedStartedAt ? "ALIVE" : "DEAD";
};
