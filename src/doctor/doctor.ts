import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { promisify } from "node:util";
import { homedir, totalmem } from "node:os";

import type { Clock } from "../core/clock.ts";
import { type Decision, allow, deny } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { BUZZ_BIND_CHALLENGE_TTL_MS } from "../buzz/buzz-bind-challenge.ts";
import { BUZZ_CHANNEL_SERVER_NAME } from "../buzz/buzz-channel.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import { probeSessionLiveness } from "../session/session-liveness.ts";
import { RoleScopeUnreadable, type CtoProcessReader, ctoProcessesFor, ctoRoleScope, snapshotCtoProcesses, systemCtoProcessReader } from "../cto/one-cto-per-project.ts";
import { ctoTranscriptPath, longReasons, measureConversation, refreshLimitsFromEnv } from "../cto/cto-conversation.ts";
import { isRetiredModel } from "../domain/fixed-role-runtime.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../domain/types.ts";
import { git, isClean, tryRevParse } from "../git/git.ts";
import { normalizeRemoteIdentity } from "../core/ids.ts";
import { HOLDER_CLAIMED_KIND_SQL, type Outbox, sourceNeverSpentSql } from "../outbox/outbox.ts";
import { isAdoptedCanonicalRuntime } from "../registry/canonical-self-claim.ts";
import type { ProjectRegistry } from "../registry/project-registry.ts";
import type { RepositoryRegistry } from "../registry/repository-registry.ts";
import type { BindingRegistry } from "../session/binding-registry.ts";
import { readCeoRecord } from "../session/ceo-buzz-identity.ts";
import type { SessionRegistry } from "../session/session-registry.ts";

const exec = promisify(execFile);

/**
 * O4 — whether nobody holds the credential of the PRIMARY_CTO session `sessionId`, as far as that can be
 * determined: an interactive session with no recorded process, no native start
 * pin and no adopted canonical runtime, created by a previous daemon process and given no credential by
 * this one. Its credential was offered once, on the take-once launch channel of the process that spawned
 * it, and lived only in that process's memory; its relay never reconnects, and nothing re-credentials it.
 *
 * "Previous process" is read against `openedAfterEventId`, the newest audit event when this process's
 * control plane opened the database: before the daemon's start, and so before anything it dispatches
 * while starting (D1: a later DAEMON_STARTED is no such boundary). A session's credential exists only
 * where `SessionRegistry.create` or `rotateSecret` issued it, so one created at or below that mark and not
 * rotated above it has none in this daemon's custody or launch channel.
 */
const primaryCtoCredentialUnrecoverable = (
  db: Pick<Db, "get">,
  sessions: Pick<SessionRegistry, "get" | "pinnedNativeStart">,
  sessionId: string,
  openedAfterEventId: number,
): boolean => {
  const session = sessions.get(sessionId);
  if (!session || session.osPid !== null) return false;
  if (sessions.pinnedNativeStart(sessionId) !== null || isAdoptedCanonicalRuntime(db, sessionId)) return false;
  return db.get<{ previous: number }>(
    `SELECT 1 AS previous
      WHERE COALESCE((SELECT MIN(created.event_id) FROM audit_events created
                       WHERE created.kind = 'SESSION_CREATED' AND created.session_id = ?), 0) <= ?
        AND NOT EXISTS (SELECT 1 FROM audit_events rotated
                         WHERE rotated.kind = 'SESSION_CREDENTIAL_ROTATED' AND rotated.session_id = ?
                           AND rotated.event_id > ?)`,
    [sessionId, openedAfterEventId, sessionId, openedAfterEventId],
  ) !== undefined;
};

/**
 * When an unresolved turn stops being an ordinary crash artefact and becomes something nobody
 * looked at.
 *
 * Sized against the thing it is waiting for: a measured CEO turn is about three and a half
 * minutes, so anything still outstanding after several times that is not slow, it is stuck.
 * The threshold raises severity and never clears the finding — a turn does not become safe by
 * getting old, which is why `IngressGuard.prune` exempts these rows too.
 */
const UNRESOLVED_TURN_ESCALATION_MINUTES = 15;

/** How long a Buzz message may stay PENDING for a CTO before the doctor says no channel is delivering it. */
export const BUZZ_CHANNEL_PENDING_AFTER_MS = 120_000;
/** How long a Buzz message may stay PENDING or SENT for a CTO that has no live process with the channel before the doctor says it is being missed. */
export const BUZZ_CHANNEL_MISSED_AFTER_MS = 600_000;

export type Severity = "INFO" | "WARN" | "ERROR" | "CRITICAL";

/** PRD §25.4 — the finding contract. */
/**
 * How long the repository sweep may take in total, across every registered repository.
 *
 * Not a per-repository bound. Each probe inherits `git()`'s blanket 120s unless told otherwise, so
 * N repositories could cost N x 120s inside a `doctor.run` budget of 165s -- and the pass's cost
 * growing with the registry is what made `OPERATOR_METHOD_BUDGET_MS`'s "derived, not picked"
 * docblock stop being true. A deadline keeps that cost constant, and this is the term the budget
 * adds for it (#877).
 *
 * 20s is the share, not a measurement of the work: a healthy `rev-parse` plus `status` on a local
 * checkout is milliseconds, so this is headroom for a filesystem that has gone slow rather than a
 * time the sweep is expected to use. The repositories the deadline does not reach are reported.
 */
export const REPOSITORY_SWEEP_BUDGET_MS = 20_000;

/**
 * How a pin is unusable. Each one is a different repair, which is why they are not one "broken".
 *
 * `NOT_ON_PATH` is the pin that is a bare name, and it is not a stat result at all: it is
 * `resolveExecutable`'s documented last return, meaning nothing of that name was on the daemon's
 * PATH when the adapter was built. `UNREADABLE` covers EACCES on a parent, ELOOP and anything else
 * that is not "not there" — folding those into `ABSENT` would send an operator to reinstall a
 * binary sitting exactly where they put it.
 */
export type PinCondition =
  | "ABSENT"
  | "NOT_A_FILE"
  | "NOT_EXECUTABLE"
  | "UNREADABLE"
  | "NOT_ON_PATH"
  | "NOT_CONFIGURED";

export const PIN_CONDITION_PHRASE: Readonly<
  Record<Exclude<PinCondition, "NOT_ON_PATH" | "NOT_CONFIGURED">, string>
> = {
  ABSENT: "not there",
  NOT_A_FILE: "not a regular file",
  NOT_EXECUTABLE: "not executable",
  UNREADABLE: "unreadable by this daemon",
};

/**
 * Whether this pin can be spawned, as far as reading it can tell, and how it cannot when it cannot.
 *
 * A pin with no separator is `resolveExecutable`'s last return, and its contract is that nothing of
 * that name was on the daemon's PATH when the adapter was built (`cli-adapters.ts`). Statting it
 * would ask the wrong question twice over: the name is relative, so the stat resolves against the
 * daemon's working directory rather than anything the spawn will search, and a directory named like
 * the provider sitting there would answer it. `usage-collectors.ts:1184` already names this state —
 * "a CLI outside the daemon's PATH resolves to a bare name and never starts".
 *
 * `statSync`, and deliberately neither `lstatSync` nor `realpathSync`: see
 * `checkProviderExecutables`, which is where that choice is argued.
 *
 * The CommitLore pin (`bootstrap/commitlore-pin.ts`) is read by this same rule, after its own
 * absolute-path rule has refused every pin this function would read relative to the working directory.
 */
export const inspectPin = (path: string): { condition: PinCondition; error?: string } | null => {
  if (path === "") return { condition: "NOT_CONFIGURED" };
  if (!path.includes("/")) return { condition: "NOT_ON_PATH" };
  try {
    // Follows the link, the way the kernel will. Not canonicalised.
    const stats = statSync(path);
    if (!stats.isFile()) return { condition: "NOT_A_FILE" };
    try {
      accessSync(path, constants.X_OK);
    } catch {
      return { condition: "NOT_EXECUTABLE" };
    }
    return null;
  } catch (err) {
    // ENOENT and ENOTDIR are the only two that mean *not there*. EACCES on a parent directory,
    // ELOOP, and anything else are a pin this daemon cannot read, which is a different sentence
    // and a different repair — folding them into "absent" would send an operator to reinstall a
    // binary that is sitting right where they put it.
    const code = (err as NodeJS.ErrnoException).code;
    return {
      condition: code === "ENOENT" || code === "ENOTDIR" ? "ABSENT" : "UNREADABLE",
      error: safeErrorMessage(err),
    };
  }
};

/**
 * The official recovery for CEO_BUZZ_IDENTITY_UNBOUND (the `buzz_actor_bind` possession handshake).
 * Doctor only names it: it never mints a challenge, and a minted challenge is not the recovery.
 */
const CEO_BUZZ_IDENTITY_RECOVERY = {
  tool: "buzz_actor_bind",
  caller: "CEO",
  argument: "actor: the CEO's own Buzz actor",
  challengeValidForMs: BUZZ_BIND_CHALLENGE_TTL_MS,
  answer: "a Buzz mention of the CTO carrying the challenge, signed with that actor's key",
  completion: "the signed answer accepted and a readback of the current canonical CEO binding's runtime showing its buzz_actor_id; a challenge alone is not completion",
} as const;

export interface Finding {
  code: string;
  severity: Severity;
  scope: string;
  blocking: boolean;
  confidence: "LOW" | "MEDIUM" | "HIGH";
  observedEvidence: Record<string, unknown>;
  recommendedAction: string;
}

export type DoctorStatus = "HEALTHY" | "DEGRADED" | "BLOCKED" | "ERROR";

export interface DoctorReport {
  scope: DoctorScope;
  target: string | null;
  status: DoctorStatus;
  findings: Finding[];
  ranAt: string;
}

/**
 * #734 — a `DoctorReport` is a fact about the instant its `ranAt` names, not a running verdict.
 * `DoctorStatus` never gains a fifth member for this: those four values still mean exactly what
 * the deterministic §25.5 aggregation says. `STALE` and `UNKNOWN` exist only at the layer that
 * compares a report against the clock and against whether a fresh one could be produced at all —
 * the same separation #448 draws between a wrong answer and a comparison whose two sides came
 * from different generations.
 */
export type DoctorHealthStatus = DoctorStatus | "STALE" | "UNKNOWN";

/**
 * The outcome of one attempt to produce a fresh system report, independent of whether it landed.
 *
 * `startedAt` and `completedAt` are separate fields because they are separate lifecycle points,
 * and collapsing them into one called `at` is what produced #734's second defect. That single
 * field held a *start* time, and `resolveDoctorHealth` compared it against `DoctorReport.ranAt`,
 * which `Doctor.run` stamps *after* its probes. The two sides of that comparison were a start and
 * a completion — different points on the same clock, off by one probe duration — so a failed
 * re-evaluation that began before the last success finished was ruled older than it and silently
 * dropped. The failure hid behind the healthy verdict it was evidence against.
 *
 * `generation` is the authority for "which of these two facts is newer", and neither timestamp
 * is. It counts *completions* of `runSystemDoctorCheck`, so comparing it against the generation
 * carried by the retained success compares like with like. It is an integer rather than a clock
 * reading because millisecond-resolution stamps tie, and a tie is where a last-writer-wins bug
 * lives; under this repository's `ManualClock` every reading in an un-advanced stretch ties, so a
 * timestamp rule could not even be exercised by the test written to kill it.
 */
export interface DoctorHealthAttempt {
  /** Before the probes — what `runSystemDoctorCheck` stamps on entry. */
  startedAt: string;
  /** After the probes — the same lifecycle point `DoctorReport.ranAt` is stamped at. */
  completedAt: string;
  /** Position in completion order. The only field an ordering decision may read. */
  generation: number;
  ok: boolean;
  error?: string;
}

export interface DoctorHealthSnapshot {
  status: DoctorHealthStatus;
  reasonCode: ReasonCode;
  /** `ranAt` of the last evaluation that actually finished, or `null` if none ever has. */
  checkedAt: string | null;
  ageMs: number | null;
  freshnessMs: number;
  /** Present only when the status is not the report's own value verbatim. */
  reason?: string;
}

const doctorHealthReasonCode = (status: DoctorHealthStatus): ReasonCode =>
  status === "STALE"
    ? ReasonCode.DOCTOR_HEALTH_STALE
    : status === "UNKNOWN"
      ? ReasonCode.DOCTOR_HEALTH_UNKNOWN
      : statusReason(status);

/**
 * #734 — the one place "is this doctor verdict still good?" is answered.
 *
 * Two facts come in, from two different code paths that do not otherwise talk to each other:
 * the last report that actually finished (`lastSuccess`), and what happened on the most recent
 * *attempt* to produce a new one (`lastAttempt`), which may have failed. Comparing timestamps
 * rather than trusting call order, because both are written independently and only the
 * timestamp says which is the newer fact.
 *
 * Criterion 3 is why `lastAttempt` exists as its own input rather than folding into
 * `lastSuccess` alone: a re-evaluation that throws must not leave a reader looking at the old
 * healthy value with a `checked_at` that quietly stopped advancing. A failed attempt at or after
 * the last success's timestamp reports `STALE` immediately — it does not wait for
 * `freshnessMs` to elapse, because the failure is itself evidence, right now, that nothing
 * fresher could be established.
 */
export const resolveDoctorHealth = (
  lastSuccess: { report: DoctorReport; generation: number } | null,
  lastAttempt: DoctorHealthAttempt | null,
  nowIso: string,
  freshnessMs: number,
): DoctorHealthSnapshot => {
  const build = (
    status: DoctorHealthStatus,
    checkedAt: string | null,
    ageMs: number | null,
    reason?: string,
  ): DoctorHealthSnapshot => ({
    status,
    reasonCode: doctorHealthReasonCode(status),
    checkedAt,
    ageMs,
    freshnessMs,
    ...(reason ? { reason } : {}),
  });

  if (!lastSuccess) {
    return build(
      "UNKNOWN",
      null,
      null,
      lastAttempt && !lastAttempt.ok
        ? `no doctor evaluation has ever succeeded; the last attempt failed: ${lastAttempt.error ?? "unknown error"}`
        : "no doctor evaluation has run yet",
    );
  }

  // A completion stamp: `Doctor.run` writes `ranAt` after its probes, not before them. Age is
  // therefore measured from when the observation *finished*. Judging freshness from when it began
  // would be the more conservative reading, and `DoctorReport` carries no start stamp to do it
  // with — a deliberate boundary, noted here rather than approximated with the attempt's
  // `startedAt`, which belongs to a different run whenever evaluations overlap.
  const checkedAt = lastSuccess.report.ranAt;
  const ageMs = Date.parse(nowIso) - Date.parse(checkedAt);

  // Completion order, not clock arithmetic. The previous form compared `lastAttempt.at` — a start
  // stamp — against `checkedAt`, a completion stamp, and a failure that began before the retained
  // success finished was therefore ruled older than it and dropped. Generations are taken at
  // completion for both facts, so this asks the question it means to ask: did the run that
  // finished most recently fail?
  if (lastAttempt && !lastAttempt.ok && lastAttempt.generation > lastSuccess.generation) {
    return build(
      "STALE",
      checkedAt,
      ageMs,
      `a re-evaluation that started at ${lastAttempt.startedAt} failed at ${lastAttempt.completedAt}: ` +
        `${lastAttempt.error ?? "unknown error"}`,
    );
  }

  if (ageMs > freshnessMs) {
    return build(
      "STALE",
      checkedAt,
      ageMs,
      `last evaluation is ${ageMs}ms old, past the ${freshnessMs}ms freshness window`,
    );
  }

  return build(lastSuccess.report.status, checkedAt, ageMs);
};

// Step 4 stub: "run" stays only while `watchdog.ts` still names it; no door accepts it and it carries no check.
export type DoctorScope = "system" | "project" | "cto" | "session" | "run";

/**
 * PRD §25.
 *
 * Read-only by construction — the doctor has no mutating dependency and returns
 * findings, never side effects. Repair is a separate, explicitly authorised operation
 * (§25.7). Aggregation is deterministic (§25.5) so the same findings always produce the
 * same overall status.
 */
export class Doctor {
  /**
   * The findings a report must carry that this class cannot read for itself, registered once.
   *
   * Some of what "is the system healthy" means is only visible to the process that owns the
   * listeners: whether anything has arrived on the Buzz mention path, and which active bindings have
   * a holder no wake can reach. None of that is in the database, so the doctor cannot read it, and
   * it used to travel as `run()`'s third argument.
   *
   * A third argument is a guarantee every door has to remember, and two doors did not: the CTO and
   * Hermes MCP `doctor_run` tools call `run(scope, target)` — the door an agent actually asks — so an
   * agent could be told `HEALTHY` while a binding it holds was unwakeable and the wake it was
   * waiting for was being stored rather than delivered (#1010). A supplier registered on the doctor
   * itself is the same set for every door, including doors written after this one, because there is
   * nothing left for a door to forget.
   *
   * The supplier receives the scope and decides for itself what that scope carries. The rule lives
   * there and only there: it used to be spelled inline at one call site as
   * `scope === "system" ? … : []`, and a rule spelled in two places is a rule two readers can
   * disagree about.
   *
   * Only the daemon holding the single-instance lock registers: `Daemon.start()` does it after the
   * lock is its own and after every refusal that gives the lock back, so the registered supplier is
   * the lock holder's. Constructing a daemon registers nothing — a second daemon over one control
   * plane that is then refused the lock never becomes the supplier, and so cannot empty the live
   * daemon's report of the holders only the live daemon can see. Registering twice still replaces
   * rather than appends, which is what a successor that starts after its predecessor's lock is
   * released does. Appending would double every finding the previous supplier still reads, which is
   * the one way this seam could make a report say something false about *how many* holders are
   * unwakeable. Removal is by identity (`clearSupplementalFindings`), so a predecessor stopping late
   * leaves its successor's supplier in place.
   *
   * With nothing registered a report carries no supplemental findings, and says so by omission
   * rather than by a finding of its own. That is not an unmeasured state reported as clean: a
   * control plane with no daemon has started no listeners, so there is no ingress that could be
   * stopped and no connection that could be holding an unwakeable binding. That deployment is real
   * and not hypothetical — every unit test that opens a control plane is one, and
   * `scripts/probe-daemon-startup.ts` takes a system pass before it creates its daemon — and a
   * finding for "no supplier" would fire on all of them while describing nothing.
   */
  #supplementalFindings: ((scope: DoctorScope) => readonly Finding[]) | null = null;

  /** Where the one-CTO check reads the host's processes: ps and lsof, unless a test says otherwise. */
  #ctoProcessReader: CtoProcessReader = systemCtoProcessReader();

  /**
   * O4 (D1) — the newest audit event when this process's control plane opened the database, which it
   * does before its daemon starts or dispatches anything: every event at or below it was written by an
   * earlier process. Read once, here; see `primaryCtoCredentialUnrecoverable`.
   */
  readonly #openedAfterEventId: number;

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly audit: AuditLog,
    private readonly projects: ProjectRegistry,
    private readonly repositories: RepositoryRegistry,
    private readonly sessions: SessionRegistry,
    private readonly bindings: BindingRegistry,
    // Step 4 stubs: the control plane still passes the run engine, tasks, claims, capacity, providers, continuity,
    // GitHub and worktrees here; the doctor reads none of them.
    _runs: unknown,
    _tasks: unknown,
    _claims: unknown,
    _capacity: unknown,
    _providers: unknown,
    _continuity: unknown,
    private readonly outbox: Outbox,
    _github: unknown,
    _worktrees: unknown,
    private readonly statePaths: {
      databasePath: string;
      worktreeRoot: string;
      secretsDir: string;
      capacityDir: string;
    },
    // Step 4 stubs: the old reviewer-preference refusals, no longer reported.
    _reviewerPreferencesRefused: unknown = null,
    _reviewerProjectsRefused: unknown = [],
  ) {
    this.#openedAfterEventId = db.get<{ id: number }>(`SELECT COALESCE(MAX(event_id), 0) AS id FROM audit_events`)?.id ?? 0;
  }

  /**
   * Registers the one supplier every door's report draws its supplemental findings from.
   *
   * Called by `Daemon.start()` once it holds the lock, before its first doctor pass and before any
   * listener it owns can serve a door. See
   * `#supplementalFindings` for why this is a registration rather than an argument, what a second
   * registration does, and what a report carries before there has been one.
   */
  setSupplementalFindings(supplier: (scope: DoctorScope) => readonly Finding[]): void {
    this.#supplementalFindings = supplier;
  }

  /**
   * Removes `supplier` only if it is still the registered one, and otherwise does nothing.
   *
   * The caller names what it registered rather than asking for "whatever is there", because the
   * daemon that stops is not always the newest to register: a successor that registered after it
   * holds the doctor's only supplier, and an unconditional clear from the old daemon's `stop()`
   * would leave the successor's doors answering from nothing.
   */
  clearSupplementalFindings(supplier: (scope: DoctorScope) => readonly Finding[]): void {
    if (this.#supplementalFindings === supplier) this.#supplementalFindings = null;
  }

  /** Replaces the host process reader the one-CTO finding uses. Reads nothing itself. */
  useCtoProcessReader(reader: CtoProcessReader): void {
    this.#ctoProcessReader = reader;
  }

  #homeDir = homedir();

  async run(
    scope: DoctorScope = "system",
    target?: string,
    supplementalFindings: readonly Finding[] = [],
    options: { measureCapacity?: boolean; probeHost?: boolean } = {},
  ): Promise<DoctorReport> {
    // The registered set first, then the caller's own. `supplementalFindings` stays a parameter for
    // findings that belong to *this* call and to no other — `Watchdog.tick` passes the
    // `WATCHDOG_STALL` findings for the deadline that triggered the pass, which no later report
    // should repeat — while the registered supplier carries what is true of the deployment whoever
    // is asking. A caller that passes no third argument at all now gets the registered set, and
    // that is the whole of #1010: both MCP doors are exactly such callers.
    const findings: Finding[] = [
      ...(this.#supplementalFindings?.(scope) ?? []),
      ...supplementalFindings,
    ];

    if (scope === "system" || scope === "cto" || scope === "project") {
      findings.push(...this.checkBindings(target ?? null, scope));
      findings.push(...(await this.checkOneCtoPerProject(target ?? null)));
      findings.push(...this.checkCtoConversationsLong(target ?? null));
    }
    if (scope === "system" || scope === "session") {
      findings.push(...this.checkSessions(target ?? null, scope));
    }
    if (scope === "system") {
      // A daemon's start defers the host and git probes (`probeHost: false`): they run, with
      // whatever they find, once its doors are open (`Daemon.start`).
      const probeHost = options.probeHost !== false;
      if (probeHost) findings.push(...(await this.checkHostResources()));
      else findings.push(HOST_PROBES_DEFERRED);
      findings.push(...this.checkOutbox());
      findings.push(...this.checkUnresolvedTurns());
      if (probeHost) findings.push(...(await this.checkRepositories()));
    }

    const report: DoctorReport = {
      scope,
      target: target ?? null,
      status: aggregate(findings),
      findings,
      ranAt: this.clock.nowIso(),
    };

    this.audit.record({
      kind: "DOCTOR_REPORT",
      reasonCode: statusReason(report.status),
      evidence: {
        scope,
        target: target ?? null,
        status: report.status,
        // With its scope, so a serving daemon can tell when a failure of one repository began (`Daemon`'s
        // `servingEpisodeOf`).
        findings: findings.map((f) => ({ code: f.code, severity: f.severity, blocking: f.blocking, scope: f.scope })),
      },
    });
    return report;
  }

  /** §9.5 step 3 — readiness gate before a fresh CTO is bound. */
  async sessionReadiness(sessionId: string): Promise<Decision<void>> {
    const session = this.sessions.get(sessionId);
    if (!session) return deny(ReasonCode.NOT_FOUND, "unknown session", { sessionId });
    if (session.lifecycle !== SessionLifecycle.READY) {
      return deny(ReasonCode.SESSION_NOT_READY, `session is ${session.lifecycle}`, { sessionId });
    }
    // #1477 — a session on a retired model is not ready, however its binding ended: nothing is launched on one.
    if (isRetiredModel(session.model)) {
      return deny(ReasonCode.SESSION_NOT_READY, `session runs the retired model ${session.model}`, { sessionId, model: session.model });
    }
    return allow(ReasonCode.OK, undefined);
  }

  // --- checks --------------------------------------------------------------

  /**
   * One project, one CTO process. Looks for what the launch doors cannot refuse because they never ran: two or
   * more live claude processes that resume a project's CTO conversation, sit in its checkout, or are its bound
   * session. Never blocking: a project's CTO is an availability fact, and the system report is the daemon's
   * startup gate. A process table that cannot be read is UNKNOWN, not clean and not a duplicate.
   */
  private async checkOneCtoPerProject(projectId: string | null): Promise<Finding[]> {
    // Every registered, unretired project, whether or not a CTO was ever bound: a second claude in a checkout before the
    // first attach is the same two CTOs, and no assignment exists yet to say whose they are.
    let scopes: ReturnType<typeof ctoRoleScope>[];
    try {
      scopes = this.projectsCovered(projectId)
        .filter((project) => project.retiredAt === null)
        .map((project) => ctoRoleScope((sql, params) => this.db.all(sql, [...params]), project.projectId));
    } catch (error) {
      // A scope that could not be read is UNKNOWN, never a project with nothing to look at.
      if (!(error instanceof RoleScopeUnreadable)) throw error;
      return [this.ctoProcessesUnknown(projectId, error.detail)];
    }
    if (scopes.length === 0) return [];
    const read = await snapshotCtoProcesses(this.#ctoProcessReader);
    if (!read.ok) return [this.ctoProcessesUnknown(projectId, read.detail)];
    const findings: Finding[] = [];
    const missedCutoff = new Date(Date.parse(this.clock.nowIso()) - BUZZ_CHANNEL_MISSED_AFTER_MS).toISOString();
    for (const scope of scopes) {
      const processes = ctoProcessesFor(scope, read.snapshot);
      // Messages for this CTO that waited past the bound while no CTO claude process of the project has a live buzz-channel
      // server child (`buzz-channel.js --project-id <project>`): nothing delivers them to a session or completes them on its
      // reply, so they are being missed, not merely slow. A claude argv that only names the channel is not a running server.
      let channelled = false;
      for (const parent of processes) {
        if (channelled || !read.snapshot.claude.has(parent.pid)) continue;
        for (const child of read.snapshot.rows) {
          if (child.ppid !== parent.pid || !/buzz-channel\.js/u.test(child.command)) continue;
          const argv = await this.#ctoProcessReader.argv(child.pid);
          const server = argv?.findIndex((arg) => arg.endsWith("/buzz-channel.js")) ?? -1;
          const project = argv?.indexOf("--project-id") ?? -1;
          if (argv && server >= 0 && project > server && argv[project + 1] === scope.projectId && await this.#ctoProcessReader.alive(child.pid)) {
            channelled = true;
            break;
          }
        }
      }
      const missed = channelled ? [] : this.db.all<{ message_id: string; status: string; created_at: string }>(
        `SELECT message_id, status, created_at FROM outbox
          WHERE role_key = ? AND kind IN ('OWNER_MESSAGE','PEER_MESSAGE') AND status IN ('PENDING','SENT') AND created_at <= ?
          ORDER BY created_at, rowid`,
        [`PRIMARY_CTO:${scope.projectId}`, missedCutoff],
      );
      if (missed.length > 0) {
        findings.push({
          code: "BUZZ_CHANNEL_MESSAGES_PENDING",
          severity: "ERROR",
          scope: `project:${scope.projectId}`,
          blocking: false,
          confidence: "HIGH",
          observedEvidence: {
            condition: "NO_LIVE_CHANNEL_PROCESS",
            roleKey: `PRIMARY_CTO:${scope.projectId}`,
            count: missed.length,
            pending: missed.filter((row) => row.status === "PENDING").length,
            sent: missed.filter((row) => row.status !== "PENDING").length,
            oldestCreatedAt: missed[0]!.created_at,
            messageIds: missed.slice(0, 20).map((row) => row.message_id),
            liveCtoProcesses: processes.map((one) => one.pid),
          },
          recommendedAction:
            `messages for this CTO are being missed: ${missed.length} Buzz message(s) have waited more than ${BUZZ_CHANNEL_MISSED_AFTER_MS / 60_000} minutes (PENDING or SENT, never completed) ` +
            `and no live CTO process of this project loads the ${BUZZ_CHANNEL_SERVER_NAME} channel; relaunch the CTO with its channel (agentctl cto relaunch <project> --apply). ` +
            "The messages stay queued; an old one is history, so confirm current state with the CEO before acting on it",
        });
      }
      if (processes.length < 2) continue;
      findings.push({
        code: "CTO_PROCESSES_DUPLICATED",
        severity: "ERROR",
        scope: `project:${scope.projectId}`,
        blocking: false,
        confidence: "HIGH",
        observedEvidence: { processes },
        recommendedAction: "nothing is requested of anyone: more than one live claude process resumes this project's CTO conversation, sits in its checkout or is its bound session; which one stays is an open decision",
      });
    }
    return findings;
  }

  /** A CTO whose conversation transcript is at least 20 MB or compacted at least 3 times. Never blocking; unreadable says nothing. */
  private checkCtoConversationsLong(projectId: string | null): Finding[] {
    const findings: Finding[] = [];
    const limits = refreshLimitsFromEnv(process.env);
    for (const project of this.projectsCovered(projectId)) {
      if (project.retiredAt !== null) continue;
      const binding = this.bindings.activePrimaryCto(project.projectId);
      const session = binding ? this.sessions.get(binding.sessionId) : null;
      if (!binding || !session?.workdir) continue;
      const conversation = this.db.get<{ target_locator: string }>(
        `SELECT tb.target_locator FROM actor_target_bindings tb JOIN assignments a ON a.actor_id = tb.target_actor_id
          WHERE a.role_key = ? AND a.status = 'ACTIVE' AND a.binding_generation = ?`, [binding.roleKey, binding.bindingGeneration])?.target_locator;
      if (!conversation) continue;
      const measure = measureConversation(ctoTranscriptPath(this.#homeDir, session.workdir, conversation));
      const reasons = measure ? longReasons(measure, limits) : [];
      if (!measure || reasons.length === 0) continue;
      findings.push({
        code: "CTO_CONVERSATION_LONG",
        severity: "INFO",
        scope: `project:${project.projectId}`,
        blocking: false,
        confidence: "HIGH",
        observedEvidence: { conversation, generation: binding.bindingGeneration, bytes: measure.bytes, compactions: measure.compactions, reasons, limits },
        recommendedAction: "at its next idle point the CTO writes a handoff (≤2KB) to ~/.claude/watchers/fleet/acp-<project>.handoff.md and runs agentctl cto relaunch <project> --fresh --apply once: a new conversation takes the role on the same channel and the old one is kept (owner directive 2026-11-20); the rotation hook also tells it at turn start",
      });
    }
    return findings;
  }

  private ctoProcessesUnknown(projectId: string | null, detail: string): Finding {
    return {
      code: "CTO_PROCESSES_UNKNOWN",
      severity: "INFO",
      scope: projectId ? `project:${projectId}` : "host",
      blocking: false,
      confidence: "LOW",
      observedEvidence: { detail },
      recommendedAction: "nothing is requested of anyone: the host's process table or the role's scope could not be read, so whether a project has more than one CTO process is unknown",
    };
  }

  /** The projects a "project" or "cto" report covers: the target alone, or every project without one. */
  private projectsCovered(projectId: string | null) {
    return projectId ? [this.projects.get(projectId)].filter((project) => project !== null) : this.projects.list();
  }

  private checkBindings(projectId: string | null, scope: DoctorScope): Finding[] {
    const findings: Finding[] = [];
    const projects = this.projectsCovered(projectId);
    // A project's CTO is an availability fact about that project, not an authority over the
    // daemon. The system report is the daemon's startup gate, and a blocking finding there parks
    // it or ends it before the claim socket and cto.mcp.sock open. Those sockets are how a CTO
    // claims the role back, so in the system report these findings are non-blocking ERRORs:
    // DEGRADED, still named. Admitting them to `canParkForBootstrap` instead was rejected: a
    // parked daemon serves only the bootstrap door, so those sockets would stay shut all the same.
    // Decided by the report's scope, not by whether it names a project (ACP1045-R1-02): a
    // "project" or "cto" report without a target covers every project and still blocks on them.
    const systemReport = scope === "system";

    for (const project of projects) {
      if (!project) continue;
      const binding = this.bindings.activePrimaryCto(project.projectId);
      // Only `suspended` qualifies this. `activity` cannot: `ProjectRegistry` derives it as
      // `(bound PRIMARY_CTO count) > 0 ? "ACTIVE" : "INACTIVE"`, so `!binding` and
      // `activity === "INACTIVE"` are the same fact under two names, and adding it as a
      // condition makes this branch unreachable. The first draft of this check had exactly that
      // and would have reported nothing — the defect it exists to fix, inside the fix.
      if (!binding && !project.suspended) {
        // A project with no bound CTO.
        //
        // `runs.create()`'s one production caller is the CEO MCP port, so a project with no bound
        // role cannot acquire an open run — which made the condition above unreachable from
        // exactly the state that needs reporting. Measured on this deployment 2026-09-20:
        // `ACTIVE assignments = 0`, `runs = 0`, and `health.json` reading `mode NORMAL` with
        // `blockingFindings []` for two days. Nothing could be dispatched and nothing said so.
        //
        // Non-blocking on purpose, and the distinction is the whole point: blocking here parks
        // the daemon behind the coordinator that would bind the role (#950, #958), which is how
        // an honest report turns into a deadlock. A deployment with an unbound role can still do
        // everything that is not a run.
        findings.push({
          code: "CTO_MISSING_WITH_NO_RUNS",
          severity: "ERROR",
          scope: `project:${project.projectId}`,
          blocking: false,
          confidence: "HIGH",
          observedEvidence: { openRuns: [], suspended: false },
          recommendedAction:
            "bind a primary CTO for this project, or suspend it — until then it can accept no work",
        });
        continue;
      }
      if (!binding) continue;

      const session = this.sessions.get(binding.sessionId);
      if (!session || session.lifecycle === SessionLifecycle.STOPPED || session.lifecycle === SessionLifecycle.ERROR) {
        findings.push({
          code: "CTO_BINDING_POINTS_AT_DEAD_SESSION",
          // ERROR rather than CRITICAL where it does not block: §25.5 maps a non-blocking ERROR to
          // DEGRADED and has no rule for a non-blocking CRITICAL, which would read HEALTHY.
          severity: systemReport ? "ERROR" : "CRITICAL",
          scope: `project:${project.projectId}`,
          blocking: !systemReport,
          confidence: "HIGH",
          observedEvidence: { sessionId: binding.sessionId, lifecycle: session?.lifecycle ?? "missing" },
          recommendedAction: "nothing is requested of anyone: the daemon releases this binding itself once its process is proven gone; a holder that owns live runs stays until continuity pauses and revokes it",
        });
      }
      // O4 — a live-looking holder whose credential nobody holds: interactive, pinless, spawned by an earlier
      // daemon process and given nothing by this one. Nothing re-credentials it, so it is named with its cleanup. As above,
      // it blocks the project's report and not the system report, the daemon's own startup gate.
      if (
        session &&
        (session.lifecycle === SessionLifecycle.READY || session.lifecycle === SessionLifecycle.DRAINING) &&
        primaryCtoCredentialUnrecoverable(this.db, this.sessions, binding.sessionId, this.#openedAfterEventId)
      ) {
        findings.push({
          code: "PRIMARY_CTO_CREDENTIAL_UNRECOVERABLE",
          // BLOCKED where it blocks (§25.5): it waits on an operator's cleanup, not on a repair of the doctor.
          severity: "ERROR",
          scope: `project:${project.projectId}`,
          blocking: !systemReport,
          confidence: "HIGH",
          observedEvidence: {
            sessionId: binding.sessionId,
            roleKey: binding.roleKey,
            bindingGeneration: binding.bindingGeneration,
            lifecycle: session.lifecycle,
            osPid: null,
            nativeStartPin: null,
          },
          recommendedAction:
            `${binding.roleKey} is held by a pinless interactive session whose credential lived only in the memory ` +
            "of the daemon that spawned it; it is never delivered or rotated again. Clear the role with cto_suspend, " +
            `then cto_resume, and the project's next dispatch staffs a new CTO; or agentctl project retire ${project.projectId} <reason>`,
        });
      }
      if (session && !session.buzzAddress) {
        findings.push({
          code: "CTO_BUZZ_NOT_CONNECTED",
          severity: "WARN",
          scope: `project:${project.projectId}`,
          blocking: false,
          confidence: "MEDIUM",
          observedEvidence: { sessionId: binding.sessionId },
          recommendedAction: "reconnect the CTO session to Buzz",
        });
      }
    }

    // The CEO role has no project scope but must exist for notifications to land.
    const ceo = this.bindings.active(roleKeyFor(Role.CEO));
    if (!ceo) {
      findings.push({
        code: "CEO_ROLE_UNBOUND",
        severity: "WARN",
        scope: "global",
        blocking: false,
        confidence: "HIGH",
        observedEvidence: {},
        recommendedAction: "bind the CEO role so production-ready notifications are deliverable",
      });
    } else {
      // The same record as the Buzz peer rule: the CEO's own key or one a re-adoption of the same CEO inherited.
      const runtime = this.sessions.get(ceo.sessionId);
      const live = runtime?.lifecycle === SessionLifecycle.READY || runtime?.lifecycle === SessionLifecycle.DRAINING;
      const record = readCeoRecord(this.db);
      if (runtime && live && (record?.standing !== "active" || record.identity === null)) {
        findings.push({
          code: "CEO_BUZZ_IDENTITY_UNBOUND",
          severity: "WARN",
          scope: "global",
          blocking: false,
          confidence: "HIGH",
          observedEvidence: {
            sessionId: ceo.sessionId,
            bindingGeneration: ceo.bindingGeneration,
            lifecycle: runtime.lifecycle,
            buzzActorId: null,
            recovery: CEO_BUZZ_IDENTITY_RECOVERY,
          },
          recommendedAction:
            `the CEO runs ${CEO_BUZZ_IDENTITY_RECOVERY.tool} with its own Buzz actor to get a one-time ` +
            `challenge (valid ${BUZZ_BIND_CHALLENGE_TTL_MS / 60_000} minutes), then posts it in a Buzz ` +
            "mention of the CTO signed with that actor's key; done only when that signed answer is " +
            "accepted and a readback of the current canonical CEO binding's runtime shows its " +
            "buzz_actor_id, since issuing a challenge alone binds nothing. Until then every CEO->CTO " +
            "peer mention is refused",
        });
      }
    }
    return findings;
  }

  /** Whether this session's SESSION_PROCESS_MISSING blocks the system scope now (`checkSessions`). Records nothing. */
  sessionProcessMissingBlocks(sessionId: string): boolean {
    return this.checkSessions(sessionId, "system").some((finding) => finding.code === "SESSION_PROCESS_MISSING" && finding.blocking);
  }

  private checkSessions(sessionId: string | null, scope: DoctorScope): Finding[] {
    const findings: Finding[] = [];
    // Settlement changes lifecycle, not the authority or unfinished work referencing a session.
    const sessions = sessionId ? [this.sessions.get(sessionId)].filter(Boolean) : this.sessions.list();
    for (const session of sessions) {
      if (!session) continue;
      if (session.lifecycle === SessionLifecycle.DRAINING) {
        findings.push({
          code: "SESSION_DRAINING",
          severity: "INFO",
          scope: `session:${session.sessionId}`,
          blocking: false,
          confidence: "HIGH",
          observedEvidence: {},
          recommendedAction: "complete the switchover",
        });
      }
      if (probeSessionLiveness(session.osPid, session.osProcessStartedAt) === "DEAD") {
        const activeBindings = this.db.all<{ role: Role; project_id: string | null }>(
          `SELECT a.role, a.project_id FROM assignments a
            LEFT JOIN conversational_actors actor ON actor.actor_id = a.actor_id
            WHERE a.status = 'ACTIVE' AND COALESCE(actor.current_session_id, a.session_id) = ?
              AND COALESCE(actor.current_session_incarnation, a.session_incarnation) = ?`,
          [session.sessionId, session.incarnation],
        );
        const activeBinding = activeBindings.length > 0;
        const terminal = session.lifecycle === SessionLifecycle.ERROR || session.lifecycle === SessionLifecycle.STOPPED;
        if (!sessionId && terminal && !activeBinding) continue;
        // Match checkBindings' project-availability policy: a settled PRIMARY_CTO is released by the daemon's liveness
        // sweep, and so is a settled CEO's binding (`DEAD_BINDING_RECOVERY_ROLES`), so neither holds the system gate
        // down: blocking on them keeps shut the claim socket its same actor reattaches through. Keep the error visible;
        // only the system gate relaxes it, never session or role diagnostics, nor any other authority.
        const recoverableBinding = scope === "system" && terminal &&
          activeBindings.every((binding) =>
            (binding.role === Role.PRIMARY_CTO && binding.project_id !== null) ||
            (binding.role === Role.CEO && binding.project_id === null));
        findings.push({
          code: "SESSION_PROCESS_MISSING",
          severity: activeBinding ? "ERROR" : "WARN",
          scope: `session:${session.sessionId}`,
          blocking: activeBinding && !recoverableBinding,
          confidence: "HIGH",
          observedEvidence: { pid: session.osPid, lifecycle: session.lifecycle },
          // #1189 (CEO msg_390e287c) — the resolving command is information, not an instruction; under 200 characters.
          recommendedAction: "nothing is requested of anyone: this session's process is gone; the daemon releases its binding itself once that is proven, and work it owns is an open decision",
        });
      }
    }
    return findings;
  }

  /** CP-S45 — host pressure maps deterministically to DEGRADED. */
  private async checkHostResources(): Promise<Finding[]> {
    const findings: Finding[] = [];
    const total = totalmem();
    const load = (await loadAverage())[0] ?? 0;
    const cpuCount = (await cpuCountSafe()) || 1;
    const swap = await swapUsage();
    const memoryPressure = await memoryPressurePercent();

    if (load / cpuCount > 2) {
      findings.push({
        code: "HOST_CPU_PRESSURE",
        severity: "WARN",
        scope: "host",
        blocking: false,
        confidence: "MEDIUM",
        observedEvidence: { loadAverage1m: load, cpuCount },
        recommendedAction: "reduce worker fan-out until load subsides",
      });
    }
    if (memoryPressure !== null && memoryPressure > 85) {
      findings.push({
        code: "HOST_MEMORY_PRESSURE",
        severity: "WARN",
        scope: "host",
        blocking: false,
        confidence: "MEDIUM",
        observedEvidence: { usedPercent: memoryPressure, totalBytes: total },
        recommendedAction: "reduce concurrency or stop idle sessions",
      });
    }
    if (swap !== null && swap > 4096) {
      findings.push({
        code: "HOST_SWAP_PRESSURE",
        severity: "ERROR",
        scope: "host",
        blocking: false,
        confidence: "MEDIUM",
        observedEvidence: { swapUsedMb: swap },
        recommendedAction: "stop non-critical sessions; the host is swapping heavily",
      });
    }
    return findings;
  }

  /**
   * Turns whose outcome nobody established.
   *
   * This is the one state in the whole conversation path that a timer must not resolve — the
   * reply command may have written into the owner's transcript, and only a receipt or a person
   * can say. The CEO's verdict on #632 made surfacing it a required condition:
   *
   *   `OUTCOME_UNKNOWN` 을 완료나 정상 replay-ignore 로 숨기지 말고 audit/doctor 에서
   *   명시적으로 보여야 한다.
   *
   * #635 shipped the audit event and this half did not, so for a while the state that needs a
   * person was visible only to someone tailing `audit_events` — while every runbook here starts
   * with `agentctl doctor system`. That is the gap this closes.
   *
   * Not blocking, and not an ERROR on count alone. One unresolved turn is a normal outcome of a
   * crash; what is not normal is one that nobody has looked at, so age carries the severity. The
   * threshold escalates rather than clears — a turn does not become safe by getting old, which
   * is the same reason `prune` exempts these rows.
   */
  private checkUnresolvedTurns(): Finding[] {
    // Read from `turn_claim_json`, not `result_json`. The claim and the reply are two lifecycles
    // that used to share one field; #671 split them into their own columns because the reply
    // reservation writes `result_json` whole and was erasing the claim on every ordinary timeout
    // (#646). `result_json` is the reply-delivery lifecycle only — `claimTurn` never writes
    // `TURN_CLAIMED` there, so a query against it can never see an outstanding claim again.
    // `repliedAt IS NULL AND noReplyAt IS NULL` is the same "still outstanding" test
    // `unresolvedClaim` and `IngressGuard.unresolvedTurns` use, kept in agreement rather than
    // redefined here — `noReplyAt` is the terminal fact a claimed turn gets when its handler
    // decided not to reply (#682): also finished, just not by the same fact as `repliedAt`, and
    // a doctor that only knew the older field would report every one of those as still open,
    // escalating to ERROR after `UNRESOLVED_TURN_ESCALATION_MINUTES` for a turn nothing is
    // actually waiting on.
    const rows = this.db.all<{ nonce: string; channel: string; received_at: string }>(
      `SELECT channel, nonce, received_at FROM inbound_messages
        WHERE turn_claim_json IS NOT NULL
          AND json_extract(turn_claim_json, '$.repliedAt') IS NULL
          AND json_extract(turn_claim_json, '$.settledAt') IS NULL
          AND json_extract(turn_claim_json, '$.noReplyAt') IS NULL
        ORDER BY received_at ASC, channel ASC, nonce ASC`,
    );
    if (rows.length === 0) return [];

    const oldest = rows[0]!;
    const ageMs = Date.parse(this.clock.nowIso()) - Date.parse(oldest.received_at);
    const ageMinutes = Math.max(0, Math.round(ageMs / 60_000));
    return [
      {
        code: "TURN_OUTCOME_UNKNOWN",
        // A conversation with an unresolved turn does not accept later turns, so this is not a
        // note about the past — it is why the next message will not be answered.
        severity: ageMinutes >= UNRESOLVED_TURN_ESCALATION_MINUTES ? "ERROR" : "WARN",
        scope: "conversation",
        blocking: false,
        confidence: "HIGH",
        observedEvidence: {
          outstanding: rows.length,
          oldestAgeMinutes: ageMinutes,
          oldest: { channel: oldest.channel, nonce: oldest.nonce, claimedAt: oldest.received_at },
        },
        recommendedAction:
          "establish what happened to the turn — it may have reached the conversation. Later turns on it are refused until it is settled",
      },
    ];
  }

  private checkOutbox(): Finding[] {
    const findings: Finding[] = [];
    const delivery = this.outbox.deliveryReadback();
    if (delivery.pendingCeoNotifications.length > 0) findings.push({
      code: "CEO_NOTIFICATION_PENDING",
      severity: "WARN",
      scope: "outbox",
      blocking: false,
      confidence: "HIGH",
      observedEvidence: { pending: delivery.pendingCeoNotifications },
      recommendedAction: "inspect the current CEO's authenticated route and last delivery failure; retained notifications retry with their existing message ids when the route is restored",
    });
    if (delivery.unconfirmed.length > 0) findings.push({
      code: "OUTBOX_DELIVERY_UNCONFIRMED",
      severity: "WARN",
      scope: "outbox",
      blocking: false,
      confidence: "HIGH",
      observedEvidence: delivery,
      recommendedAction: "outcome unknown / delivery unconfirmed / automatic resend held; obtain the receiver's ACK or reconcile the destination",
    });
    const stuck = this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM outbox WHERE status = 'PENDING' AND attempts >= 3`,
    );
    if ((stuck?.n ?? 0) > 0) {
      findings.push({
        code: "OUTBOX_DELIVERY_STUCK",
        severity: "ERROR",
        scope: "outbox",
        blocking: false,
        confidence: "HIGH",
        observedEvidence: { pendingWithRetries: stuck?.n ?? 0 },
        recommendedAction: "inspect the Buzz transport and retry the outbox",
      });
    }
    // Review finding 01: a holder-claimed row that left PENDING once and reads PENDING again was put
    // back by a statement no product path makes. The hand-over, the carry and every retarget refuse
    // it, so it stays PENDING with nothing to take it — named here rather than left looking like an
    // ordinary queued message. Holder-claimed kinds only: the ledger records every kind, and a
    // generic row a retry or a lease reclaim returns to PENDING is doing what it should. So is a row
    // pointing at an event another message already took out of PENDING: the same event queued again.
    const returned = this.db.all<{ message_id: string }>(
      `SELECT o.message_id FROM outbox o
        WHERE o.status = 'PENDING' AND o.kind IN (${HOLDER_CLAIMED_KIND_SQL})
          AND (EXISTS (SELECT 1 FROM holder_message_departures d WHERE d.message_id = o.message_id)
               OR NOT ${sourceNeverSpentSql("o", ["MESSAGE_DEPARTED"])})
        ORDER BY o.created_at, o.rowid`,
    );
    if (returned.length > 0) {
      findings.push({
        code: "OUTBOX_HOLDER_MESSAGE_RETURNED_TO_PENDING",
        severity: "ERROR",
        scope: "outbox",
        blocking: false,
        confidence: "HIGH",
        observedEvidence: { count: returned.length, messageIds: returned.map((row) => row.message_id) },
        recommendedAction:
          "a holder-claimed message that was already handed over, settled or moved reads PENDING again; it will not be handed over or carried — find the writer that put it back",
      });
    }
    // A CTO session's Buzz channel moves a Buzz message out of PENDING when it writes the message into the
    // session. A message still PENDING and never handed over after
    // this long therefore has no channel delivering it: the CTO session was started without the channel,
    // its channel server is not connected to the relay, or the receipt it wrote was not applied. The
    // message is kept, not lost; this is where it becomes visible.
    const channelCutoff = new Date(Date.parse(this.clock.nowIso()) - BUZZ_CHANNEL_PENDING_AFTER_MS).toISOString();
    const channelWaiting = this.db.all<{ message_id: string; role_key: string; created_at: string }>(
      `SELECT o.message_id, o.role_key, o.created_at FROM outbox o
        WHERE o.status = 'PENDING' AND o.kind IN ('OWNER_MESSAGE','PEER_MESSAGE') AND o.created_at <= ?
          AND NOT EXISTS (SELECT 1 FROM holder_message_departures d WHERE d.message_id = o.message_id)
        ORDER BY o.created_at, o.rowid`,
      [channelCutoff],
    );
    if (channelWaiting.length > 0) {
      findings.push({
        code: "BUZZ_CHANNEL_MESSAGES_PENDING",
        severity: "WARN",
        scope: "outbox",
        blocking: false,
        confidence: "MEDIUM",
        observedEvidence: {
          count: channelWaiting.length,
          roleKeys: [...new Set(channelWaiting.map((row) => row.role_key))],
          oldestCreatedAt: channelWaiting[0]!.created_at,
          messageIds: channelWaiting.slice(0, 20).map((row) => row.message_id),
        },
        recommendedAction:
          "a Buzz message has waited for its CTO session without being delivered: check that the session was started with the acp-buzz-channel channel " +
          "(--dangerously-load-development-channels server:acp-buzz-channel) and that its server is connected (/mcp in the session); the message stays queued and is delivered when it is",
      });
    }
    // A CTO launch whose Buzz channel did not come up: the launcher confirms Claude Code's development-channels
    // warning and nothing else, and says what it saw when the screen was anything but that warning, or when the
    // channel did not register after it. The session may be running, stopped at the screen it was not allowed to
    // press; the provisioning row keeps the reason the host gave.
    const channelStartup = this.db.all<{ project_id: string; last_error: string }>(
      `SELECT project_id, last_error FROM resident_project_provisioning
        WHERE status = 'PENDING' AND last_error LIKE '%channel startup:%' ORDER BY project_id`,
    );
    if (channelStartup.length > 0) {
      findings.push({
        code: "CTO_CHANNEL_STARTUP_REFUSED",
        severity: "ERROR",
        scope: "global",
        blocking: false,
        confidence: "HIGH",
        observedEvidence: {
          count: channelStartup.length,
          projects: channelStartup.map((row) => ({ projectId: row.project_id, reason: row.last_error })),
        },
        recommendedAction:
          "the CTO session was launched with its Buzz channel but the channel did not register, and nothing was pressed beyond the one development-channels warning: " +
          "attach to the project's tmux session, look at the screen it is stopped at, and deal with it yourself; ensure-resident refuses to start a second Claude until that session ends",
      });
    }
    // A CTO launch that never started because the folder Claude Code would start in is not trusted in Claude Code's own
    // store: the launcher presses one key on one screen, and a trust dialog must not be able to take it. ACP records
    // nothing on the owner's behalf; the owner trusts the folder and the next attempt starts.
    const folderNotTrusted = this.db.all<{ project_id: string; last_error: string }>(
      `SELECT project_id, last_error FROM resident_project_provisioning
        WHERE status = 'PENDING' AND last_error LIKE '%workspace trust:%' ORDER BY project_id`,
    );
    if (folderNotTrusted.length > 0) {
      findings.push({
        code: "CTO_CHANNEL_CWD_NOT_TRUSTED",
        severity: "ERROR",
        scope: "global",
        blocking: false,
        confidence: "HIGH",
        observedEvidence: {
          count: folderNotTrusted.length,
          projects: folderNotTrusted.map((row) => ({ projectId: row.project_id, reason: row.last_error })),
        },
        recommendedAction:
          "no CTO session was started: the folder it would start in has no trust record of its own in Claude Code's store, and ACP never trusts a folder for you. " +
          "Run ~/.claude/scripts/claude-trust-dir.sh <the project's clone> (the home folder can never be trusted, and an environment that sets CLAUDE_CODE_IGNORE_PERSISTED_TRUST makes every record not count), then ensure-resident starts it",
      });
    }
    return findings;
  }

  private repositoryProjectSuspended(projectId: string | null): boolean {
    return projectId !== null && this.projects.get(projectId)?.suspended === true;
  }

  private async checkRepositories(): Promise<Finding[]> {
    const findings: Finding[] = [];
    // **A deadline for the sweep, not a bound per repository.**
    //
    // Each probe used to inherit `git()`'s blanket 120s, so N registered repositories could cost
    // N x 120s inside a `doctor.run` whose whole budget is 165s. One slow checkout after slow
    // collectors therefore expired the method and threw away the partial report that the
    // per-repository `catch` below exists to preserve — the guard worked and the operator never
    // saw its finding (#877).
    //
    // A per-repository bound cannot fix that, because the pass's cost would still grow with the
    // registry. A deadline makes the sweep's cost constant in the number of repositories, which
    // is the property `OPERATOR_METHOD_BUDGET_MS`'s derivation needs in order to stay true, and
    // `REPOSITORY_SWEEP_BUDGET_MS` is the term that budget adds for it.
    //
    // What the deadline does not reach is reported, not skipped silently: "I did not get to this
    // repository" is a finding, and an absent finding reads as a healthy checkout.
    const deadlineMs = this.clock.now().getTime() + REPOSITORY_SWEEP_BUDGET_MS;
    for (const repository of this.repositories.list()) {
      const remainingMs = deadlineMs - this.clock.now().getTime();
      if (remainingMs <= 0) {
        findings.push({
          code: "REPOSITORY_PROBE_NOT_REACHED",
          severity: "WARN",
          scope: `repository:${repository.identity}`,
          blocking: false,
          confidence: "HIGH",
          observedEvidence: {
            checkoutPath: repository.checkoutPath,
            sweepBudgetMs: REPOSITORY_SWEEP_BUDGET_MS,
          },
          recommendedAction:
            "the repository sweep ran out of its budget before reaching this checkout, so its " +
            "drift state is unknown; the checkouts probed before it are the ones this report " +
            "covers",
        });
        continue;
      }
      // `lastObservedHead` is the acknowledged baseline. A diagnostic must not call the
      // registry's mutating observation API because that would acknowledge an owner
      // change merely by looking at it (§25, §33.5).
      // Per repository, like `checkWorktrees` does three methods down, and for the reason that
      // method already knew: one unreachable checkout must not discard the whole report. Since
      // `git()` gained a time bound these two calls can *refuse* rather than hang — a slow
      // checkout now throws `GIT_TIMEOUT` — and without this the throw leaves `doctor.run()`
      // carrying every unrelated finding already collected with it (#859).
      // #1593 (CEO ruling) — a work checkout whose HEAD or branch moved, or that carries uncommitted work, is not drift.
      // Drift is what would send execution elsewhere: an origin naming another repository than the registered one, the
      // registered branch missing from the checkout, or that branch no longer containing the approved base. The approved
      // base (`lastObservedHead`) is never moved here to silence it.
      let head: string | null;
      let clean: boolean;
      let branch: string | null;
      let originIdentity: string | null = null;
      const causes: Array<"REPOSITORY_MISMATCH" | "REGISTERED_BRANCH_MISSING" | "BASE_DIVERGED"> = [];
      let defaultBranch: string | undefined;
      // Each probe gets what is left of the deadline, re-read from the clock: the probes before it spent part of it.
      const left = (): number => Math.max(1, deadlineMs - this.clock.now().getTime());
      const checkout = repository.checkoutPath;
      try {
        head = await tryRevParse(checkout, "HEAD", { timeoutMs: remainingMs });
        // Uncommitted work is not drift, but a checkout whose status git cannot read is a failed probe (#1032).
        clean = head ? await isClean(checkout, { timeoutMs: left() }) : false;
        const branchProbe = await git(checkout, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
          allowFailure: true, timeoutMs: left(),
        });
        branch = branchProbe.exitCode === 0 ? branchProbe.stdout.trim() : null;
        // The registered branch is the one origin's HEAD names; a checkout with no origin HEAD is checked against its own HEAD.
        const originHead = await git(checkout, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], {
          allowFailure: true, timeoutMs: left(),
        });
        defaultBranch = originHead.exitCode === 0 ? originHead.stdout.trim().replace(/^origin\//u, "") || undefined : undefined;
        if (head !== null) {
          // A checkout with no origin may carry its registered identity; one with an origin may never contradict it.
          const origin = await git(checkout, ["remote", "get-url", "origin"], { allowFailure: true, timeoutMs: left() });
          originIdentity = origin.exitCode === 0 ? normalizeRemoteIdentity(origin.stdout.trim()) : null;
          if (originIdentity !== null && originIdentity !== repository.identity) causes.push("REPOSITORY_MISMATCH");
          const target = defaultBranch ? await tryRevParse(checkout, `refs/heads/${defaultBranch}`, { timeoutMs: left() }) : head;
          if (target === null) causes.push("REGISTERED_BRANCH_MISSING");
          else if (repository.lastObservedHead !== null) {
            const contains = await git(checkout, ["merge-base", "--is-ancestor", repository.lastObservedHead, target], {
              allowFailure: true, timeoutMs: left(),
            });
            if (contains.exitCode !== 0) causes.push("BASE_DIVERGED");
          }
        }
      } catch (err) {
        findings.push(repositoryProbeFailedFinding(repository, safeErrorMessage(err), this.repositoryProjectSuspended(repository.projectId)));
        continue;
      }
      const driftState = head === null ? "UNKNOWN" : causes.length === 0 ? "IN_SYNC" : "DRIFTED";

      if (driftState === "DRIFTED") {
        findings.push({
          code: "REPOSITORY_DRIFT",
          severity: "WARN",
          scope: `repository:${repository.identity}`,
          blocking: false,
          confidence: "MEDIUM",
          observedEvidence: {
            causes,
            originIdentity,
            branch,
            defaultBranch,
            acknowledgedHead: repository.lastObservedHead,
            observedHead: head,
            clean,
            checkoutPath: repository.checkoutPath,
          },
          recommendedAction: "point the checkout back at its registered repository and branch, or treat pending candidates as stale",
        });
      }
      if (driftState === "UNKNOWN") {
        findings.push(repositoryUnreadableFinding(repository, this.repositoryProjectSuspended(repository.projectId)));
      }
    }
    return findings;
  }

}

interface ProbedRepository {
  identity: string;
  checkoutPath: string;
}

/** A registered checkout whose git probe did not complete. Not blocking for a suspended project. */
export const repositoryProbeFailedFinding = (
  repository: ProbedRepository,
  error: string,
  projectSuspended: boolean,
): Finding => ({
  code: "REPOSITORY_PROBE_FAILED",
  severity: projectSuspended ? "WARN" : "ERROR",
  scope: `repository:${repository.identity}`,
  blocking: !projectSuspended,
  confidence: "HIGH",
  observedEvidence: {
    checkoutPath: repository.checkoutPath,
    error,
    ...(projectSuspended ? { projectSuspended: true } : {}),
  },
  recommendedAction: projectSuspended
    ? "restore the checkout before resuming the project"
    : "the repository probe did not complete, so this checkout's drift state is unknown; " +
      "check that the checkout is reachable and that git responds there",
});

/** What a start's report says in place of the host, repository and worktree probes it leaves to after its doors open. */
const HOST_PROBES_DEFERRED: Finding = {
  code: "HOST_PROBES_DEFERRED",
  severity: "WARN",
  scope: "system",
  blocking: false,
  confidence: "HIGH",
  observedEvidence: {},
  recommendedAction:
    "the daemon is starting: host resources, repositories and worktrees are probed once its doors are open, and a " +
    "finding that would have blocked this start is then recorded, written to health and told to the CEO",
};

/** A registered checkout that is missing or not a repository. Not blocking for a suspended project. */
export const repositoryUnreadableFinding = (repository: ProbedRepository, projectSuspended: boolean): Finding => ({
  code: "REPOSITORY_UNREADABLE",
  severity: projectSuspended ? "WARN" : "ERROR",
  scope: `repository:${repository.identity}`,
  blocking: !projectSuspended,
  confidence: "HIGH",
  observedEvidence: {
    checkoutPath: repository.checkoutPath,
    ...(projectSuspended ? { projectSuspended: true } : {}),
  },
  // #1189 (CEO msg_390e287c) — the blocking text states the fact and the open decision; under 200 characters.
  recommendedAction: projectSuspended
    ? "restore the checkout before resuming the project"
    : "nothing is requested of anyone: this checkout is missing or not a repository; re-registering it or suspending its project is an open decision",
});

/** PRD §25.5 — deterministic aggregation. */
export const aggregate = (findings: readonly Finding[]): DoctorStatus => {
  if (findings.some((f) => f.severity === "CRITICAL" && f.blocking)) return "ERROR";
  if (findings.some((f) => f.severity === "ERROR" && f.blocking)) return "BLOCKED";
  if (findings.some((f) => !f.blocking && (f.severity === "WARN" || f.severity === "ERROR"))) {
    return "DEGRADED";
  }
  return "HEALTHY";
};

const statusReason = (status: DoctorStatus): ReasonCode =>
  status === "HEALTHY"
    ? ReasonCode.DOCTOR_HEALTHY
    : status === "DEGRADED"
      ? ReasonCode.DOCTOR_DEGRADED
      : status === "BLOCKED"
        ? ReasonCode.DOCTOR_BLOCKED
        : ReasonCode.DOCTOR_ERROR;

const safeErrorMessage = (err: unknown): string => {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/[\r\n\t]/g, " ").slice(0, 500);
};

const loadAverage = async (): Promise<number[]> => {
  const { loadavg } = await import("node:os");
  return loadavg();
};

const cpuCountSafe = async (): Promise<number> => {
  const { cpus } = await import("node:os");
  return cpus().length;
};

const memoryPressurePercent = async (): Promise<number | null> => {
  // On macOS os.freemem() is only the free page list: inactive and purgeable pages the kernel
  // reclaims on demand count as used, so the figure sat at 85-98% on a host with half its memory
  // available and the doctor read DEGRADED all the time. memory_pressure reports the kernel's own
  // available percentage.
  if (process.platform === "darwin") {
    try {
      const { stdout } = await exec("memory_pressure", [], { encoding: "utf8", timeout: 5_000 });
      const free = /System-wide memory free percentage:\s*(\d+)%/.exec(stdout)?.[1];
      if (free !== undefined) return 100 - Number.parseInt(free, 10);
    } catch {
      // fall through to the os figure
    }
  }
  const { freemem, totalmem: total } = await import("node:os");
  const totalBytes = total();
  if (totalBytes === 0) return null;
  return ((totalBytes - freemem()) / totalBytes) * 100;
};

const swapUsage = async (): Promise<number | null> => {
  try {
    // Bounded: a doctor probe that never returns makes the whole report never return (#859).
    const { stdout } = await exec("sysctl", ["-n", "vm.swapusage"], {
      encoding: "utf8",
      timeout: 5_000,
    });
    const used = /used\s*=\s*([\d.]+)M/.exec(stdout)?.[1];
    return used ? Number.parseFloat(used) : null;
  } catch {
    return null;
  }
};
