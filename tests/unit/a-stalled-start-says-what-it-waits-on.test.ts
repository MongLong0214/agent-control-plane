import { chmodSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import { DAEMON_START_SUBJECT, IncidentClass, deliverIncident } from "../../src/ceo/ceo-incident-notices.ts";
import { NotificationKind } from "../../src/ceo/production-gate.ts";
import { digestOf } from "../../src/core/digest.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { startConfiguredCeoNotificationRoute, startStallNoticeRoute } from "../../src/daemon/agentcpd.ts";
import { Daemon, OPERATOR_METHOD } from "../../src/daemon/daemon.ts";
import { classifyStartFinding, describeStartStall } from "../../src/daemon/start-stall.ts";
import type { Finding } from "../../src/doctor/doctor.ts";
import { TERMINAL_RUN_STATES } from "../../src/domain/run-state.ts";
import { ExecutionMode, Role, roleKeyFor } from "../../src/domain/types.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import type { DaemonNoticeBody, DaemonNoticeSendOutcome } from "../../src/runtime/acp-daemon-notice.ts";
import type { TaskContract } from "../../src/run/run-engine.ts";
import { DIGEST, LIVE, GATEWAY, LSTART, TOKEN, adoptedFixture } from "../helpers/adopted-ceo.ts";
import { cleanupTempDirs, gitSync, tempDir } from "../helpers/fixtures.ts";
import {
  admitInbound, bindCeo, bindWorker, makeHarness, registerFixtureProject, type Harness,
} from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * #1189 D1 — a start whose doctor blocks on a finding it cannot park on refuses, releases its lock and
 * leaves the supervisor to retry under the crash-loop backoff. Before this, nothing said whether a retry
 * could ever succeed and nobody was told: the operator and CEO doors open only after a start succeeds.
 * Now each blocking finding is classified PERMANENT or TRANSIENT, the stall and the runs it holds back
 * (with whether any execution of theirs ran) are in `health.json` and the startup-failure record, and
 * a PERMANENT stall — or a TRANSIENT one the backoff has not cleared by the crash-loop threshold —
 * reaches the CEO once as CRITICAL_SYSTEM_FAILURE, sent while the start still holds its lock. The
 * refusal itself never completes, fails or dispatches a run.
 *
 * #1189 A4 — a start that parks on a contradicted conversation keeps the quarantine and says so the
 * same way.
 *
 * A start no longer probes its host, checkouts or worktrees before it serves: it opens its doors, then probes them,
 * and a finding that would have refused it is the stall of a serving daemon (phase SERVING), recorded and told the
 * same way, once per start. It is no refusal, so it counts toward no crash loop; refusal, backoff and the crash-loop
 * notice remain for the findings a start's own doctor still blocks on.
 */

const CONTRACT: TaskContract = {
  goal: "stalled start",
  why: "stalled start",
  scope: [],
  nonGoals: [],
  acceptance: ["verify.js exits 0"],
  priority: "NORMAL",
  humanGate: [],
  references: [],
};

const health = (stateDir: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(stateDir, "health.json"), "utf8")) as Record<string, unknown>;

const stallNotices = (h: Harness) =>
  h.cp.db.all<{ message_id: string; status: string; run_id: string | null; payload_json: string }>(
    `SELECT message_id, status, run_id, payload_json FROM outbox
      WHERE kind = 'CEO_NOTIFICATION' AND json_extract(payload_json, '$.notification') = ?
      ORDER BY created_at, rowid`,
    [NotificationKind.CRITICAL_SYSTEM_FAILURE],
  ).map((row) => ({ ...row, payload: JSON.parse(row.payload_json) as Record<string, unknown> }));

const runStates = (h: Harness) =>
  h.cp.db.all<{ run_id: string; state: string; state_reason: string | null; ended_at: string | null }>(
    `SELECT run_id, state, state_reason, ended_at, owner_session_id, continuity_hold_role_key FROM runs ORDER BY run_id`,
  );

/** Every run state change is a RUN_TRANSITION row (the database refuses `UPDATE runs SET state` otherwise). */
const runTransitions = (h: Harness) => h.cp.audit.byKind("RUN_TRANSITION").map((event) => ({
  runId: event.runId, from: event.evidence["from"], to: event.evidence["to"],
}));

/** One run that executed a task (its worker process is long gone) and one that never ran. */
const runsHeldBack = async (h: Harness) => {
  const { projectId, repositoryId } = await registerFixtureProject(h);
  const created = h.cp.runs.create({
    projectId, executionMode: ExecutionMode.STANDARD, contract: CONTRACT,
    repositories: [{ repositoryId, repositoryRole: "primary", baseBranch: "dev" }],
  });
  if (!created.allowed) throw new Error(created.message);
  const dispatched = await h.cp.runs.dispatch(created.value.runId);
  if (!dispatched.allowed) throw new Error(dispatched.message);
  const tasks = h.cp.tasks.submit(dispatched.value.runId, [{ key: "a", title: "work", category: "implementation" }]);
  if (!tasks.allowed) throw new Error(tasks.message);
  const workerSessionId = bindWorker(h, tasks.value[0]!.taskId);
  const execution = h.cp.tasks.startExecution({
    runId: dispatched.value.runId, taskId: tasks.value[0]!.taskId,
    ownerBindingGeneration: dispatched.value.ownerBindingGeneration!, workerSessionId,
    workerProcessId: 2_147_483_600, provider: "scripted", model: "scripted-worker", repositoryId,
  });
  if (!execution.allowed) throw new Error(execution.message);
  const queued = h.cp.runs.create({
    projectId, executionMode: ExecutionMode.STANDARD, contract: { ...CONTRACT, goal: "never ran" },
    repositories: [{ repositoryId, repositoryRole: "primary", baseBranch: "dev" }],
  });
  if (!queued.allowed) throw new Error(queued.message);
  return { ran: dispatched.value.runId, neverRan: queued.value.runId };
};

describe("#1189 D1: a stalled start's blocking findings are permanent or transient", () => {
  it("classifies credential, security, owner-gated, dead-session and run-decision findings as permanent, and probes, live processes and coverage as transient", () => {
    const classes = Object.fromEntries([
      "STATE_PATH_INSECURE", "TRUSTED_GATE_CREDENTIAL_MISSING", "TRUSTED_GATE_CREDENTIAL_PERMISSIONS",
      "CANONICAL_TURN_CONTRADICTED", "REPOSITORY_UNREADABLE", "ACTIVE_RUN_WITHOUT_OWNER",
      "WORKER_IDENTITY_MISSING", "WORKER_IDENTITY_UNVERIFIABLE", "DEAD_WORKER_WITH_OPEN_RECEIPT",
      "SESSION_PROCESS_MISSING", "REPOSITORY_PROBE_FAILED", "WORKTREE_PROBE_FAILED",
      "ROLE_COVERAGE_NO_VALID_COVERAGE", "CAPACITY_SWEEP_NOT_REACHED", "SOMETHING_NEW",
    ].map((code) => {
      const classified = classifyStartFinding({ code, severity: "ERROR", scope: "x" });
      return [code, `${classified.cause}/${classified.repairOwner}/${classified.basis}`];
    }));
    expect(classes).toEqual({
      STATE_PATH_INSECURE: "PERMANENT/OWNER/SECURITY",
      // #1189 WIP 2: an explicit failed start told to the CEO, never a wait on the owner.
      TRUSTED_GATE_CREDENTIAL_MISSING: "PERMANENT/CEO/CREDENTIAL",
      TRUSTED_GATE_CREDENTIAL_PERMISSIONS: "PERMANENT/OWNER/SECURITY",
      // #1189 (CEO msg_390e287c): explicit failures told to the CEO, never a wait on the owner.
      CANONICAL_TURN_CONTRADICTED: "PERMANENT/CEO/SECURITY",
      REPOSITORY_UNREADABLE: "PERMANENT/CEO/OWNER_GATED",
      ACTIVE_RUN_WITHOUT_OWNER: "PERMANENT/CEO/RUN_DECISION",
      WORKER_IDENTITY_MISSING: "PERMANENT/CEO/RECEIPT",
      WORKER_IDENTITY_UNVERIFIABLE: "PERMANENT/CEO/RECEIPT",
      // The restart reconcile marks the session ERROR and the finding stays blocking
      // (doctor-daemon-r2 "keeps a dead ... actionable after settlement"): no restart clears it.
      SESSION_PROCESS_MISSING: "PERMANENT/CEO/DEAD_SESSION",
      DEAD_WORKER_WITH_OPEN_RECEIPT: "TRANSIENT/DAEMON/PROCESS",
      REPOSITORY_PROBE_FAILED: "TRANSIENT/DAEMON/PROBE",
      WORKTREE_PROBE_FAILED: "TRANSIENT/DAEMON/PROBE",
      ROLE_COVERAGE_NO_VALID_COVERAGE: "TRANSIENT/DAEMON/COVERAGE",
      CAPACITY_SWEEP_NOT_REACHED: "TRANSIENT/DAEMON/COVERAGE",
      // A code nobody classified is told, not left to a backoff that may never end.
      SOMETHING_NEW: "PERMANENT/CEO/UNCLASSIFIED",
    });
  });
});

describe("#1189 D1: a start refused on a permanent finding", () => {
  it("records the stall and the runs it holds, tells the CEO once across restarts while holding its lock, and moves no run", async () => {
    const h = makeHarness();
    try {
      // No trusted gate credential: TRUSTED_GATE_CREDENTIAL_MISSING blocks and cannot park.
      bindCeo(h);
      const runs = await runsHeldBack(h);
      const before = runStates(h);
      const transitionsBefore = runTransitions(h);
      const stateDir = tempDir("acp-1189-refused-");
      const sent: Array<{ messageIds: readonly string[]; lockHeld: boolean }> = [];
      const start = async () => {
        const daemon = new Daemon(h.cp, { stateDir });
        return daemon.start({
          stallNotice: { deliver: async (messageIds) => { sent.push({ messageIds, lockHeld: daemon.lock.held() }); } },
        });
      };

      const refused = await start();
      expect(refused).toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });

      const notices = stallNotices(h);
      expect(notices).toHaveLength(1);
      const [notice] = notices;
      expect(notice!.run_id).toBeNull();
      expect(notice!.payload).toMatchObject({
        notification: NotificationKind.CRITICAL_SYSTEM_FAILURE,
        source: "DAEMON_START_STALL",
        phase: "REFUSED",
        cause: "PERMANENT",
        crashLoop: false,
        findings: [{ code: "TRUSTED_GATE_CREDENTIAL_MISSING", scope: "github", cause: "PERMANENT", repairOwner: "CEO", basis: "CREDENTIAL" }],
        blockedRunCount: 2,
      });
      // Whether execution ran, per held run: the dead worker's receipt was abandoned by the restart
      // reconcile, so it ran and has nothing still open; the queued run never ran.
      expect(notice!.payload["blockedRuns"]).toEqual(expect.arrayContaining([
        { runId: runs.ran, state: "ACTIVE", executionRan: true, openExecutions: [], finalizationAttempt: null },
        { runId: runs.neverRan, state: "QUEUED", executionRan: false, openExecutions: [], finalizationAttempt: null },
      ]));
      // The notice's own delivery record keeps its evidence: nothing in it is a payload the audit log refuses.
      expect(h.cp.audit.byKind("OWNERLESS_STALL_ROUTED").at(-1)!.evidence).toMatchObject({
        notification: NotificationKind.CRITICAL_SYSTEM_FAILURE, source: "DAEMON_START_STALL", cause: "PERMANENT",
        incidentClass: "RESOURCE_STALLED", correlation: "ceo-incident:RESOURCE_STALLED:daemon-start", episode: notice!.payload["stallId"],
      });
      // Sent before the lock was let go: the one moment this process may speak for the deployment.
      expect(sent).toEqual([{ messageIds: [notice!.message_id], lockHeld: true }]);

      const stall = health(stateDir)["startStall"] as Record<string, unknown>;
      expect(stall).toMatchObject({
        phase: "REFUSED", cause: "PERMANENT", blockedRunCount: 2,
        routing: { status: "ROUTED", messageId: notice!.message_id, delivery: { status: "PENDING", delivered: false, attempts: 0 } },
      });
      const failure = h.cp.audit.byKind("DAEMON_START_FAILED").at(-1)!;
      expect(failure.evidence).toMatchObject({
        stall: { cause: "PERMANENT", stallId: stall["stallId"], routing: { status: "ROUTED" } },
      });

      // The supervisor's retry, after the backoff: the same stall, so no second notice. The one still
      // PENDING is offered to the route again.
      const tasksAfterFirst = h.cp.db.all(`SELECT task_id, state FROM tasks ORDER BY task_id`);
      h.clock.advance(10 * 60_000);
      const again = await start();
      expect(again).toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
      expect(stallNotices(h)).toHaveLength(1);
      expect(health(stateDir)["startStall"]).toMatchObject({
        stallId: stall["stallId"], routing: { status: "ALREADY_ROUTED", messageId: notice!.message_id },
      });
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual({ messageIds: [notice!.message_id], lockHeld: true });

      // Neither refusal completed, failed, dispatched or otherwise moved a run, or a task after the first.
      expect(runStates(h)).toEqual(before);
      expect(runTransitions(h)).toEqual(transitionsBefore);
      expect(h.cp.db.all(`SELECT task_id, state FROM tasks ORDER BY task_id`)).toEqual(tasksAfterFirst);
    } finally {
      h.cp.close();
    }
  });

  it("with no CEO bound records the stall unrouted, and routes it once a CEO is there", async () => {
    const h = makeHarness();
    try {
      const stateDir = tempDir("acp-1189-no-ceo-");
      const daemon = () => new Daemon(h.cp, { stateDir });
      expect((await daemon().start()).allowed).toBe(false);
      expect(stallNotices(h)).toHaveLength(0);
      expect(health(stateDir)["startStall"]).toMatchObject({
        cause: "PERMANENT", routing: { status: "NOT_ROUTED", reasonCode: ReasonCode.GATE_AUTHORITY_DENIED },
      });

      bindCeo(h);
      h.clock.advance(10 * 60_000);
      expect((await daemon().start()).allowed).toBe(false);
      expect(stallNotices(h)).toHaveLength(1);
      expect(health(stateDir)["startStall"]).toMatchObject({ routing: { status: "ROUTED" } });
    } finally {
      h.cp.close();
    }
  });

  it("is a new stall after a start succeeded, even on the same finding", async () => {
    const h = makeHarness();
    try {
      bindCeo(h);
      h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
      const stateDir = tempDir("acp-1189-epoch-");
      const capacityDir = join(h.root, "capacity");

      chmodSync(capacityDir, 0o755);
      expect(await new Daemon(h.cp, { stateDir }).start()).toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_ERROR });
      expect(stallNotices(h).map((row) => (row.payload["findings"] as Array<{ code: string }>).map((f) => f.code)))
        .toEqual([["STATE_PATH_INSECURE"]]);

      chmodSync(capacityDir, 0o700);
      h.clock.advance(10 * 60_000);
      const healthy = new Daemon(h.cp, { stateDir });
      expect((await healthy.start()).allowed).toBe(true);
      expect(health(stateDir)["startStall"]).toBeNull();
      await healthy.stop();

      chmodSync(capacityDir, 0o755);
      expect((await new Daemon(h.cp, { stateDir }).start()).allowed).toBe(false);
      const notices = stallNotices(h);
      expect(notices).toHaveLength(2);
      expect(notices[1]!.payload["stallId"]).not.toEqual(notices[0]!.payload["stallId"]);
    } finally {
      h.cp.close();
    }
  });
});

/** A finding as an earlier build routed it to the owner, with the recovery text it wrote. */
interface OwnerRoute { code: string; scope: string; basis: string; recoveryAction: string }

/** The trusted-gate credential's route as 7ef40dd8 wrote it. */
const CREDENTIAL_OWNER_ROUTE: OwnerRoute = {
  code: "TRUSTED_GATE_CREDENTIAL_MISSING", scope: "github", basis: "CREDENTIAL",
  recoveryAction: "install the trusted GitHub credential, then restart the daemon",
};

/**
 * The notice an earlier build queued for a stall on one owner-routed finding, as it wrote it: the owner route, under
 * the episode its stall id gave (no successful start before it, one PERMANENT finding, no route version), with the
 * delivery record `deliverIncident` keeps.
 */
const queueBaseNotice = (h: Harness, route: OwnerRoute = CREDENTIAL_OWNER_ROUTE): string => {
  const episode = digestOf({ since: null, cause: "PERMANENT", findings: [`${route.code}|${route.scope}`] });
  const delivered = deliverIncident(h.cp, {
    cls: IncidentClass.RESOURCE_STALLED, subject: DAEMON_START_SUBJECT, runId: null, episode,
    payload: {
      source: "DAEMON_START_STALL", stallId: episode, phase: "REFUSED", cause: "PERMANENT", crashLoop: false,
      startRefused: true, acpActionPath: "NOT_RUNNING",
      blocker: "the daemon start is refused and ACP's action path is not running: its startup doctor blocks on findings no restart clears",
      findings: [{
        code: route.code, scope: route.scope, cause: "PERMANENT", repairOwner: "OWNER", basis: route.basis, recoveryAction: route.recoveryAction,
      }],
      blockedRunCount: 0,
      blockedRuns: [],
      runEffect: "no run was completed, failed or dispatched by this start; a run whose execution ran may have effects to check before it runs again",
      whyItMatters: "until a start succeeds no run is dispatched and no ACP tool acts on the CEO's behalf; the findings name who can clear them",
    },
  });
  if (!delivered.allowed || delivered.value.messageId === null) throw new Error("the base notice was not queued");
  return delivered.value.messageId;
};

/** Every CEO notice still owed or being sent: what a route would offer the CEO. */
const offeredNotices = (h: Harness) => h.cp.db.all<{ message_id: string; payload_json: string }>(
  `SELECT message_id, payload_json FROM outbox
    WHERE kind = 'CEO_NOTIFICATION' AND status IN ('PENDING', 'IN_FLIGHT', 'SENT') ORDER BY created_at, rowid`,
);

/** The base notice as a send left it: claimed now, by a process that may since have died. */
const claimBaseNotice = (h: Harness, messageId: string): void => {
  h.cp.db.run(`UPDATE outbox SET status = 'IN_FLIGHT', claim_token = 'clm_base_sender', claimed_at = ? WHERE message_id = ?`,
    [h.clock.nowIso(), messageId]);
};

/**
 * #1189 WIP 2 (CEO msg_7cb20fea) — a daemon started without the trusted gate's GitHub App credential refuses
 * that start explicitly: it releases its lock, records why and exits under the crash-loop backoff. It is not a
 * degraded start and installs or substitutes nothing. What it said used to make the refusal an owner wait: the
 * finding named the owner as who clears it and asked for the credential to be installed. It now names the CEO,
 * which is told once, and asks nobody to act.
 */
describe("#1189 WIP 2: a start without the trusted gate credential is an explicit failed start that waits on no owner", () => {
  /** A request that somebody act: what the credential route must never say. */
  const ASKS_SOMEONE = /\b(install|log ?in|login|restore|approve|re-?authori[sz]e|provide|supply)\b/i;

  it("fails every start with its reason and scope recorded, and creates no owner task, prompt or waiting route, however often it is restarted", async () => {
    const h = makeHarness();
    try {
      // The harness installs no trusted gate credential: TRUSTED_GATE_CREDENTIAL_MISSING blocks and cannot park.
      bindCeo(h);
      const stateDir = tempDir("acp-1189-wip2-");
      const sent: Array<readonly string[]> = [];
      // A launchd-style supervisor: started again after each backoff, past the crash-loop threshold.
      const STARTS = 4;
      for (let attempt = 1; attempt <= STARTS; attempt += 1) {
        const daemon = new Daemon(h.cp, { stateDir });
        const refused = await daemon.start({ stallNotice: { deliver: async (messageIds) => { sent.push(messageIds); } } });
        // An explicit failure of this start: refused with its reason, its lock let go, nothing left running or parked.
        expect(refused).toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
        expect(daemon.lock.held()).toBe(false);
        const stall = health(stateDir)["startStall"] as { phase: string; cause: string; crashLoop: boolean; findings: Array<Record<string, unknown>> };
        expect(stall).toMatchObject({ phase: "REFUSED", cause: "PERMANENT", crashLoop: false });
        // The reason and its scope: which gate and which kind of credential, and no path.
        expect(stall.findings).toEqual([{
          code: "TRUSTED_GATE_CREDENTIAL_MISSING", scope: "github", cause: "PERMANENT", repairOwner: "CEO", basis: "CREDENTIAL",
          recoveryAction: expect.stringContaining("GitHub App credential"),
        }]);
        // No owner wait: nobody named as who clears it is the owner, and nothing asks anyone to act.
        for (const finding of stall.findings) {
          expect(finding["repairOwner"]).not.toBe("OWNER");
          expect(finding["recoveryAction"]).not.toMatch(ASKS_SOMEONE);
          expect(finding["recoveryAction"]).not.toMatch(/\//);
        }
        h.clock.advance(10 * 60_000);
      }

      // One failure record per start, each with its reason and the finding it failed on.
      const failures = [...h.cp.audit.byKind("DAEMON_START_FAILED"), ...h.cp.audit.byKind("DAEMON_CRASH_LOOP")];
      expect(failures).toHaveLength(STARTS);
      for (const failure of failures) {
        expect(failure.reasonCode).toBe(ReasonCode.DOCTOR_BLOCKED);
        expect(failure.evidence).toMatchObject({
          stall: { phase: "REFUSED", cause: "PERMANENT", findings: [{ code: "TRUSTED_GATE_CREDENTIAL_MISSING", scope: "github", repairOwner: "CEO" }] },
        });
      }

      // Nothing accumulates across the restarts: no owner prompt, nothing addressed to anyone but the CEO, one
      // notice and one delivery record of it, offered again by each start rather than written again.
      expect(h.cp.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM telegram_owner_prompts`)!.n).toBe(0);
      expect(h.cp.db.all<{ role_key: string }>(`SELECT DISTINCT role_key FROM outbox`)).toEqual([{ role_key: roleKeyFor(Role.CEO) }]);
      const notices = stallNotices(h);
      expect(notices).toHaveLength(1);
      expect(h.cp.audit.byKind("OWNERLESS_STALL_ROUTED")).toHaveLength(1);
      expect(sent).toHaveLength(STARTS);
      expect(new Set(sent.flat())).toEqual(new Set([notices[0]!.message_id]));
    } finally {
      h.cp.close();
    }
  });

  it("the doctor's finding states the failure and asks nobody to act, with its code, severity and scope unchanged", async () => {
    const h = makeHarness();
    try {
      const report = await h.cp.doctor.run("github");
      const finding = report.findings.find((f) => f.code === "TRUSTED_GATE_CREDENTIAL_MISSING");
      expect(finding).toMatchObject({ severity: "ERROR", scope: "github", blocking: true });
      expect(finding!.recommendedAction).toBe(
        "nothing is requested of anyone: a daemon start fails without the trusted gate's GitHub App credential, " +
        "and programmatic merges are impossible until the daemon can read it",
      );
      expect(finding!.recommendedAction).not.toMatch(ASKS_SOMEONE);
      expect(finding!.recommendedAction).not.toMatch(/\bowner\b/i);
      // The audit's free-text bound: longer, and the start's failure records would lose their evidence.
      expect(finding!.recommendedAction.length).toBeLessThanOrEqual(200);
    } finally {
      h.cp.close();
    }
  });

  it("after an upgrade over a start the earlier build refused, its owner-route notice is withdrawn, the current statement reaches the CEO once, and later starts add none", async () => {
    const h = makeHarness();
    try {
      bindCeo(h);
      const baseNotice = queueBaseNotice(h);
      const stateDir = tempDir("acp-1189-wip2-upgrade-");
      const sent: Array<readonly string[]> = [];
      const start = async () => {
        const refused = await new Daemon(h.cp, { stateDir }).start({
          stallNotice: { deliver: async (messageIds) => { sent.push(messageIds); } },
        });
        expect(refused).toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
        h.clock.advance(10 * 60_000);
      };

      await start();
      // The earlier build's notice is withdrawn, and nothing still offered to the CEO names the owner or asks for an install.
      expect(h.cp.db.get<{ status: string }>(`SELECT status FROM outbox WHERE message_id = ?`, [baseNotice])!.status).toBe("REJECTED");
      const offered = offeredNotices(h);
      expect(offered).toHaveLength(1);
      const current = offered[0]!;
      expect(current.message_id).not.toBe(baseNotice);
      expect(current.payload_json).not.toMatch(/"repairOwner":"OWNER"/);
      expect(current.payload_json).not.toMatch(/install/i);
      const route = classifyStartFinding({ code: "TRUSTED_GATE_CREDENTIAL_MISSING", severity: "ERROR", scope: "github" });
      expect(JSON.parse(current.payload_json)).toMatchObject({ source: "DAEMON_START_STALL", findings: [route] });
      expect(sent).toEqual([[current.message_id]]);
      expect(h.cp.audit.byKind("CEO_NOTIFICATION_WITHDRAWN").map((event) => event.evidence)).toEqual([
        expect.objectContaining({ messageId: baseNotice, status: "PENDING", correlation: "ceo-incident:RESOURCE_STALLED:daemon-start" }),
      ]);

      // Later starts offer that same notice again and write none.
      await start();
      await start();
      expect(offeredNotices(h).map((row) => row.message_id)).toEqual([current.message_id]);
      expect(stallNotices(h).map((row) => row.message_id)).toEqual([baseNotice, current.message_id]);
      expect(sent).toEqual([[current.message_id], [current.message_id], [current.message_id]]);
      expect(h.cp.audit.byKind("CEO_NOTIFICATION_WITHDRAWN")).toHaveLength(1);
    } finally {
      h.cp.close();
    }
  });

  it("an owner-route notice a dead process left IN_FLIGHT is withdrawn once its claim lease has expired, so a later reclaim restores nothing", async () => {
    const h = makeHarness();
    try {
      bindCeo(h);
      const baseNotice = queueBaseNotice(h);
      claimBaseNotice(h, baseNotice);
      h.clock.advance(10 * 60_000);
      const stateDir = tempDir("acp-1189-wip2-dead-claim-");
      expect(await new Daemon(h.cp, { stateDir }).start({ stallNotice: { deliver: async () => {} } }))
        .toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
      expect(h.cp.db.get<{ status: string }>(`SELECT status FROM outbox WHERE message_id = ?`, [baseNotice])!.status).toBe("REJECTED");
      expect(h.cp.audit.byKind("CEO_NOTIFICATION_WITHDRAWN").map((event) => event.evidence)).toEqual([
        expect.objectContaining({ messageId: baseNotice, status: "IN_FLIGHT" }),
      ]);

      // Whenever the outbox's own reclaim runs next, it has nothing of the owner route to put back.
      h.cp.outbox.reclaimStaleLeases();
      const offered = offeredNotices(h);
      expect(offered).toHaveLength(1);
      expect(offered[0]!.message_id).not.toBe(baseNotice);
      expect(offered[0]!.payload_json).not.toMatch(/"repairOwner":"OWNER"/);
      expect(offered[0]!.payload_json).not.toMatch(/install/i);
    } finally {
      h.cp.close();
    }
  });

  it("leaves an owner-route notice under a live, unexpired claim to that claim's sender", async () => {
    const h = makeHarness();
    try {
      bindCeo(h);
      const baseNotice = queueBaseNotice(h);
      claimBaseNotice(h, baseNotice);
      const stateDir = tempDir("acp-1189-wip2-live-claim-");
      expect(await new Daemon(h.cp, { stateDir }).start({ stallNotice: { deliver: async () => {} } }))
        .toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
      expect(h.cp.db.get<{ status: string; claim_token: string | null }>(
        `SELECT status, claim_token FROM outbox WHERE message_id = ?`, [baseNotice],
      )).toEqual({ status: "IN_FLIGHT", claim_token: "clm_base_sender" });
      expect(h.cp.audit.byKind("CEO_NOTIFICATION_WITHDRAWN")).toHaveLength(0);
    } finally {
      h.cp.close();
    }
  });

  it("withdraws nothing of another stall kind's incident: a security block's notice is offered again as it was", async () => {
    const h = makeHarness();
    try {
      bindCeo(h);
      h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
      const stateDir = tempDir("acp-1189-wip2-other-");
      chmodSync(join(h.root, "capacity"), 0o755);
      expect(await new Daemon(h.cp, { stateDir }).start()).toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_ERROR });
      const [first] = stallNotices(h);
      expect(first!.payload).toMatchObject({ findings: [{ code: "STATE_PATH_INSECURE", repairOwner: "OWNER" }] });
      h.clock.advance(10 * 60_000);
      expect(await new Daemon(h.cp, { stateDir }).start()).toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_ERROR });
      expect(stallNotices(h).map((row) => [row.message_id, row.status])).toEqual([[first!.message_id, "PENDING"]]);
      expect(health(stateDir)["startStall"]).toMatchObject({ routing: { status: "ALREADY_ROUTED", messageId: first!.message_id } });
      expect(h.cp.audit.byKind("CEO_NOTIFICATION_WITHDRAWN")).toHaveLength(0);
    } finally {
      h.cp.close();
    }
  });

  it("leaves the security blocks' routes exactly as they were", () => {
    const routeOf = (code: string) => classifyStartFinding({ code, severity: "CRITICAL", scope: "x" });
    expect(routeOf("STATE_PATH_INSECURE")).toEqual({
      code: "STATE_PATH_INSECURE", scope: "x", cause: "PERMANENT", repairOwner: "OWNER", basis: "SECURITY",
      recoveryAction: "restore owner-only, non-symlinked state paths, then restart the daemon",
    });
    expect(routeOf("TRUSTED_GATE_CREDENTIAL_PERMISSIONS")).toEqual({
      code: "TRUSTED_GATE_CREDENTIAL_PERMISSIONS", scope: "x", cause: "PERMANENT", repairOwner: "OWNER", basis: "SECURITY",
      recoveryAction: "restrict the secret directory to owner-only access, then restart the daemon",
    });
  });
});

/**
 * #1189 (CEO msg_390e287c) — the remaining non-security owner routes. A start blocked on a checkout it cannot
 * read, a dead session that still holds authority or work, a contradicted conversation turn, a receipt whose
 * worker cannot be named, or a finding nobody classified was already refused and exited; only its notice named
 * the owner and asked for a repair. Each is now an explicit failure told to the CEO once, which states the fact
 * and the open decision, asks nobody to act, and says the start stays refused. Cause, basis, scope and code are
 * as they were, and the host's security blocks keep their owner routes.
 */
describe("#1189: the remaining non-security owner routes are explicit failures told to the CEO", () => {
  /** A request that somebody act, in the imperative the earlier routes used; a command named as information is not one. */
  const ASKS_SOMEONE =
    /(?<![\w-])(install|log ?in|login|restore|approve|re-?authori[sz]e|provide|supply|recover|re-?pin|re-?register|establish|settle|replace|read|mark|run)(?![\w-])/i;

  /** Each changed route as the base build (8781bbd1) wrote it. */
  const CHANGED: readonly OwnerRoute[] = [
    {
      code: "REPOSITORY_UNREADABLE", scope: "repository:fixture", basis: "OWNER_GATED",
      recoveryAction: "restore the checkout or re-register the repository; suspending the project is the owner's call",
    },
    {
      code: "SESSION_PROCESS_MISSING", scope: "session:ses_dead", basis: "DEAD_SESSION",
      recoveryAction: "recover the dead session's bindings or re-pin the runs it owns; no operator door opens while the start refuses",
    },
    {
      code: "CANONICAL_TURN_CONTRADICTED", scope: "conversation", basis: "SECURITY",
      recoveryAction: "an operator adjudicates the contradicted turn (agentctl conversation adjudicate), citing every observation",
    },
    {
      code: "WORKER_IDENTITY_MISSING", scope: "run:run_receipt", basis: "RECEIPT",
      recoveryAction: "the receipt names no worker; establish what ran, then settle the receipt",
    },
    {
      code: "WORKER_IDENTITY_UNVERIFIABLE", scope: "run:run_receipt", basis: "RECEIPT",
      recoveryAction: "the receipt names no known worker; establish what ran, then settle the receipt",
    },
    // The fallback for a code no table names.
    {
      code: "SOMETHING_NEW", scope: "x", basis: "UNCLASSIFIED",
      recoveryAction: "read the startup doctor report for this finding's remedy",
    },
  ];
  const changed = (code: string): OwnerRoute => CHANGED.find((route) => route.code === code)!;

  /**
   * The system doctor also reports `route`'s finding, blocking. Most of these findings need state a fixture cannot
   * build on the current schema (a receipt with no worker session is refused by its NOT NULL), so the doctor reports
   * it as a startup doctor would; everything after the report is the daemon's own start path.
   */
  const doctorAlsoReports = (h: Harness, route: OwnerRoute): void => {
    const run = h.cp.doctor.run.bind(h.cp.doctor);
    vi.spyOn(h.cp.doctor, "run").mockImplementation(async (...args) => {
      const report = await run(...args);
      return {
        ...report,
        status: "BLOCKED",
        findings: [...report.findings, {
          code: route.code, severity: "ERROR", scope: route.scope, blocking: true, confidence: "HIGH",
          observedEvidence: {}, recommendedAction: "the doctor's own text",
        }],
      };
    });
  };

  /** A deployment whose only blocking finding is the one the doctor is told to report. */
  const blockedOn = (route: OwnerRoute): Harness => {
    const h = makeHarness();
    bindCeo(h);
    h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
    doctorAlsoReports(h, route);
    return h;
  };

  /** The statement each changed route must make: a fact, the start refused, nobody asked, within the audit bound. */
  const expectExplicitFailure = (text: string): void => {
    expect(text).toMatch(/^nothing is requested of anyone: /);
    expect(text).toMatch(/\bstart\b.*\brefused\b|\brefused\b.*\bstart\b/);
    expect(text).not.toMatch(ASKS_SOMEONE);
    expect(text).not.toMatch(/\bowner\b/i);
    expect(text).not.toMatch(/\//);
    // The audit's free-text bound: longer, and the start's failure records would lose their evidence.
    expect(text.length).toBeLessThanOrEqual(200);
  };

  it.each(CHANGED.map((route) => [route.code, route] as const))(
    "%s: every start is refused with its lock released and told to the CEO once, with no owner request",
    async (_code, route) => {
      const h = blockedOn(route);
      try {
        const stateDir = tempDir("acp-1189-ceo-route-");
        const sent: Array<readonly string[]> = [];
        const STARTS = 3;
        for (let attempt = 1; attempt <= STARTS; attempt += 1) {
          const daemon = new Daemon(h.cp, { stateDir });
          const refused = await daemon.start({ stallNotice: { deliver: async (messageIds) => { sent.push(messageIds); } } });
          expect(refused).toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
          expect(daemon.lock.held()).toBe(false);
          const stall = health(stateDir)["startStall"] as { findings: Array<Record<string, unknown>> };
          expect(stall).toMatchObject({ phase: "REFUSED", cause: "PERMANENT", crashLoop: false });
          // Code, scope, cause and basis as they were; the CEO named as who it is told to.
          expect(stall.findings).toEqual([{
            code: route.code, scope: route.scope, cause: "PERMANENT", repairOwner: "CEO", basis: route.basis,
            recoveryAction: expect.any(String),
          }]);
          expectExplicitFailure(stall.findings[0]!["recoveryAction"] as string);
          h.clock.advance(10 * 60_000);
        }

        // Each start's failure record keeps its evidence, which the audit refuses for free text over its bound.
        const failures = [...h.cp.audit.byKind("DAEMON_START_FAILED"), ...h.cp.audit.byKind("DAEMON_CRASH_LOOP")];
        expect(failures).toHaveLength(STARTS);
        for (const failure of failures) {
          expect(failure.evidence).toMatchObject({
            stall: { phase: "REFUSED", cause: "PERMANENT", findings: [{ code: route.code, scope: route.scope, repairOwner: "CEO" }] },
          });
        }
        // One notice, to the CEO, offered again by each start and never written again; no owner prompt.
        const notices = stallNotices(h);
        expect(notices).toHaveLength(1);
        expect(notices[0]!.payload).toMatchObject({
          findings: [classifyStartFinding({ code: route.code, severity: "ERROR", scope: route.scope })],
        });
        expect(sent).toEqual(Array.from({ length: STARTS }, () => [notices[0]!.message_id]));
        expect(h.cp.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM telegram_owner_prompts`)!.n).toBe(0);
        expect(h.cp.db.all<{ role_key: string }>(`SELECT DISTINCT role_key FROM outbox`)).toEqual([{ role_key: roleKeyFor(Role.CEO) }]);
      } finally {
        h.cp.close();
      }
    },
  );

  it("a start over a checkout that is gone serves, and the gone checkout is told to the CEO once with no owner request", async () => {
    const h = makeHarness();
    const stateDir = tempDir("acp-1189-ceo-checkout-");
    const daemon = new Daemon(h.cp, { stateDir });
    try {
      bindCeo(h);
      h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
      const { identity } = await registerFixtureProject(h);
      rmSync(h.repoPath, { recursive: true, force: true });
      const sent: Array<readonly string[]> = [];
      expect(await daemon.start({ stallNotice: { deliver: async (messageIds) => { sent.push(messageIds); } } }))
        .toMatchObject({ allowed: true });
      expect(daemon.lock.held()).toBe(true);
      // The start probes its checkouts once its doors are open; the gone one is the stall of a serving daemon.
      await daemon.startupChecksSettled();
      const stall = health(stateDir)["startStall"] as Record<string, unknown>;
      expect(stall).toMatchObject({ phase: "SERVING", cause: "PERMANENT", crashLoop: false, routing: { status: "ROUTED" } });
      const [notice, ...others] = stallNotices(h);
      expect(others).toEqual([]);
      // The serving daemon's failure is its own incident: told by its notice, named by the health stall's routing.
      expect(notice!.payload).toMatchObject({
        source: "DAEMON_SERVING_STALL", phase: "SERVING", startRefused: false, acpActionPath: "RUNNING",
        episode: expect.stringMatching(/^REPOSITORY_UNREADABLE\|repository:/),
      });
      expect(stall["routing"]).toMatchObject({ messageId: notice!.message_id });
      // A serving daemon's notice goes out through its own CEO route; the start's stall route is not opened again (R6).
      expect(sent).toEqual([]);
      const findings = notice!.payload["findings"] as Array<Record<string, unknown>>;
      expect(findings).toContainEqual(expect.objectContaining({
        code: "REPOSITORY_UNREADABLE", scope: `repository:${identity}`, cause: "PERMANENT", repairOwner: "CEO", basis: "OWNER_GATED",
      }));
      expect(findings.filter((finding) => finding["repairOwner"] === "OWNER")).toEqual([]);
      // What the CEO reads states the fact and the open decision for a daemon that serves: no refused start, nobody asked.
      const said = findings.find((finding) => finding["code"] === "REPOSITORY_UNREADABLE")!["recoveryAction"] as string;
      expect(said).toMatch(/^nothing is requested of anyone: .*\bserves\b/);
      expect(said).not.toMatch(/\brefused\b/);
      expect(said).not.toMatch(ASKS_SOMEONE);
      expect(said.length).toBeLessThanOrEqual(200);
    } finally {
      await daemon.stop();
      h.cp.close();
    }
  });

  it("the receipt routes name no REPAIR_EXECUTE and offer no repair; the unclassified route says its cause is unconfirmed", () => {
    for (const code of ["WORKER_IDENTITY_MISSING", "WORKER_IDENTITY_UNVERIFIABLE"]) {
      const { recoveryAction } = classifyStartFinding({ code, severity: "ERROR", scope: "run:x" });
      expect(recoveryAction).not.toMatch(/REPAIR_EXECUTE|repair/i);
      expect(recoveryAction).toMatch(/what ran is unknown/);
      expect(recoveryAction).toMatch(/open decision/);
    }
    const unclassified = classifyStartFinding({ code: "SOMETHING_NEW", severity: "ERROR", scope: "x" }).recoveryAction;
    expect(unclassified).toMatch(/cause is unconfirmed/);
    expect(unclassified).toMatch(/\bblocked\b/);
    expect(unclassified).not.toMatch(/\b(generic|error)\b/i);
  });

  it.each(CHANGED.map((route) => [route.code, route] as const))(
    "%s: after an upgrade over a start the earlier build refused, its owner-route notice is withdrawn, the current statement reaches the CEO once, and later starts add none",
    async (_code, route) => {
      const h = blockedOn(route);
      try {
        const baseNotice = queueBaseNotice(h, route);
        const stateDir = tempDir("acp-1189-ceo-upgrade-");
        const sent: Array<readonly string[]> = [];
        const start = async () => {
          const refused = await new Daemon(h.cp, { stateDir }).start({
            stallNotice: { deliver: async (messageIds) => { sent.push(messageIds); } },
          });
          expect(refused).toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
          h.clock.advance(10 * 60_000);
        };

        await start();
        expect(h.cp.db.get<{ status: string }>(`SELECT status FROM outbox WHERE message_id = ?`, [baseNotice])!.status).toBe("REJECTED");
        const offered = offeredNotices(h);
        expect(offered).toHaveLength(1);
        const current = offered[0]!;
        expect(current.message_id).not.toBe(baseNotice);
        expect(current.payload_json).not.toMatch(/"repairOwner":"OWNER"/);
        expect(JSON.parse(current.payload_json)).toMatchObject({
          source: "DAEMON_START_STALL",
          findings: [classifyStartFinding({ code: route.code, severity: "ERROR", scope: route.scope })],
        });
        expect(sent).toEqual([[current.message_id]]);
        expect(h.cp.audit.byKind("CEO_NOTIFICATION_WITHDRAWN").map((event) => event.evidence)).toEqual([
          expect.objectContaining({ messageId: baseNotice, status: "PENDING", withdrawnFor: "ROUTE_REVISED" }),
        ]);

        await start();
        await start();
        expect(offeredNotices(h).map((row) => row.message_id)).toEqual([current.message_id]);
        expect(stallNotices(h).map((row) => row.message_id)).toEqual([baseNotice, current.message_id]);
        expect(sent).toEqual([[current.message_id], [current.message_id], [current.message_id]]);
        expect(h.cp.audit.byKind("CEO_NOTIFICATION_WITHDRAWN")).toHaveLength(1);
      } finally {
        h.cp.close();
      }
    },
  );

  it("an unclassified finding's owner-route notice a dead process left IN_FLIGHT is withdrawn once its claim lease has expired, so a later reclaim restores nothing", async () => {
    const route = changed("SOMETHING_NEW");
    const h = blockedOn(route);
    try {
      const baseNotice = queueBaseNotice(h, route);
      claimBaseNotice(h, baseNotice);
      h.clock.advance(10 * 60_000);
      expect(await new Daemon(h.cp, { stateDir: tempDir("acp-1189-ceo-dead-claim-") }).start({ stallNotice: { deliver: async () => {} } }))
        .toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
      expect(h.cp.db.get<{ status: string }>(`SELECT status FROM outbox WHERE message_id = ?`, [baseNotice])!.status).toBe("REJECTED");
      expect(h.cp.audit.byKind("CEO_NOTIFICATION_WITHDRAWN").map((event) => event.evidence)).toEqual([
        expect.objectContaining({ messageId: baseNotice, status: "IN_FLIGHT", withdrawnFor: "ROUTE_REVISED" }),
      ]);

      h.cp.outbox.reclaimStaleLeases();
      const offered = offeredNotices(h);
      expect(offered).toHaveLength(1);
      expect(offered[0]!.message_id).not.toBe(baseNotice);
      expect(offered[0]!.payload_json).not.toMatch(/"repairOwner":"OWNER"/);
      expect(JSON.parse(offered[0]!.payload_json)).toMatchObject({
        findings: [classifyStartFinding({ code: route.code, severity: "ERROR", scope: route.scope })],
      });
    } finally {
      h.cp.close();
    }
  });

  it("leaves a changed finding's owner-route notice under a live, unexpired claim to that claim's sender", async () => {
    const h = blockedOn(changed("SESSION_PROCESS_MISSING"));
    try {
      const baseNotice = queueBaseNotice(h, changed("SESSION_PROCESS_MISSING"));
      claimBaseNotice(h, baseNotice);
      const daemon = new Daemon(h.cp, { stateDir: tempDir("acp-1189-ceo-live-claim-") });
      expect(await daemon.start({ stallNotice: { deliver: async () => {} } }))
        .toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
      expect(daemon.lock.held()).toBe(false);
      expect(h.cp.db.get<{ status: string; claim_token: string | null }>(
        `SELECT status, claim_token FROM outbox WHERE message_id = ?`, [baseNotice],
      )).toEqual({ status: "IN_FLIGHT", claim_token: "clm_base_sender" });
      expect(h.cp.audit.byKind("CEO_NOTIFICATION_WITHDRAWN")).toHaveLength(0);
    } finally {
      h.cp.close();
    }
  });

  it("leaves a changed finding's owner-route notice the CEO already ACKed as it is", async () => {
    const route = changed("WORKER_IDENTITY_UNVERIFIABLE");
    const h = blockedOn(route);
    try {
      const baseNotice = queueBaseNotice(h, route);
      const ceo = h.cp.bindings.active(roleKeyFor(Role.CEO))!;
      expect(h.cp.outbox.acknowledge(baseNotice, ceo.sessionId, ceo.bindingGeneration).allowed).toBe(true);
      expect(await new Daemon(h.cp, { stateDir: tempDir("acp-1189-ceo-acked-") }).start({ stallNotice: { deliver: async () => {} } }))
        .toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
      expect(h.cp.db.get<{ status: string }>(`SELECT status FROM outbox WHERE message_id = ?`, [baseNotice])!.status).toBe("ACKED");
      expect(h.cp.audit.byKind("CEO_NOTIFICATION_WITHDRAWN")).toHaveLength(0);
    } finally {
      h.cp.close();
    }
  });

  it("the doctor's findings for a missing checkout, a dead session and an unverifiable receipt state the fact and ask nobody to act, with code, severity, scope and blocking unchanged", async () => {
    const h = makeHarness();
    try {
      bindCeo(h);
      const { projectId, repositoryId, identity } = await registerFixtureProject(h);
      const created = h.cp.runs.create({
        projectId, executionMode: ExecutionMode.STANDARD, contract: CONTRACT,
        repositories: [{ repositoryId, repositoryRole: "primary", baseBranch: "dev" }],
      });
      if (!created.allowed) throw new Error(created.message);
      const dispatched = await h.cp.runs.dispatch(created.value.runId);
      if (!dispatched.allowed) throw new Error(dispatched.message);
      const runId = dispatched.value.runId;
      const tasks = h.cp.tasks.submit(runId, [{ key: "a", title: "work", category: "implementation" }]);
      if (!tasks.allowed) throw new Error(tasks.message);
      // A receipt with no process id, whose worker session the registry cannot name.
      const workerSessionId = bindWorker(h, tasks.value[0]!.taskId);
      const execution = h.cp.tasks.startExecution({
        runId, taskId: tasks.value[0]!.taskId, ownerBindingGeneration: dispatched.value.ownerBindingGeneration!,
        workerSessionId, workerProcessId: null, provider: "scripted", model: "scripted-worker", repositoryId,
      });
      if (!execution.allowed) throw new Error(execution.message);
      const get = h.cp.sessions.get.bind(h.cp.sessions);
      vi.spyOn(h.cp.sessions, "get").mockImplementation((sessionId) => (sessionId === workerSessionId ? null : get(sessionId)));
      // The run's owner session is dead while it still owns the run.
      const ownerSessionId = h.cp.runs.get(runId)!.ownerSessionId!;
      h.cp.sessions.setPid(ownerSessionId, 2147483647);
      // And the checkout is gone.
      rmSync(h.repoPath, { recursive: true, force: true });

      const report = await h.cp.doctor.run("system");
      const of = (code: string, scope: string) => report.findings.find((finding) => finding.code === code && finding.scope === scope);
      expect(of("REPOSITORY_UNREADABLE", `repository:${identity}`)).toMatchObject({ severity: "ERROR", blocking: true });
      expect(of("SESSION_PROCESS_MISSING", `session:${ownerSessionId}`)).toMatchObject({ severity: "ERROR", blocking: true });
      expect(of("WORKER_IDENTITY_UNVERIFIABLE", `run:${runId}`)).toMatchObject({ severity: "ERROR", blocking: true });
      for (const finding of [
        of("REPOSITORY_UNREADABLE", `repository:${identity}`)!,
        of("SESSION_PROCESS_MISSING", `session:${ownerSessionId}`)!,
        of("WORKER_IDENTITY_UNVERIFIABLE", `run:${runId}`)!,
      ]) {
        expect(finding.recommendedAction).toMatch(/^nothing is requested of anyone: /);
        expect(finding.recommendedAction).not.toMatch(ASKS_SOMEONE);
        expect(finding.recommendedAction).not.toMatch(/\bowner\b/i);
        expect(finding.recommendedAction.length).toBeLessThanOrEqual(200);
      }
      expect(of("WORKER_IDENTITY_UNVERIFIABLE", `run:${runId}`)!.recommendedAction).not.toMatch(/REPAIR_EXECUTE|repair/i);
    } finally {
      h.cp.close();
    }
  });
});

/**
 * A transient finding that still refuses a start. A start no longer probes its checkouts before it serves, so the
 * repository and worktree probes cannot refuse it; the transient finding its own doctor still blocks on is a receipt
 * whose worker the restart reconcile saw alive and the doctor then found gone. A fixture cannot time that race, so the
 * doctor reports it, for each scope `scopes` names at the time, as a startup doctor would; everything after the
 * report is the daemon's own start path.
 */
const refusedOnLiveWorkers = (h: Harness, scopes: () => readonly string[]): void => {
  const run = h.cp.doctor.run.bind(h.cp.doctor);
  vi.spyOn(h.cp.doctor, "run").mockImplementation(async (...args) => {
    const report = await run(...args);
    const gating: Finding[] = scopes().map((scope) => ({
      code: "DEAD_WORKER_WITH_OPEN_RECEIPT", severity: "ERROR", scope, blocking: true, confidence: "HIGH",
      observedEvidence: {}, recommendedAction: "abandon the execution receipt and retry the task",
    }));
    return gating.length === 0 ? report : { ...report, status: "BLOCKED", findings: [...report.findings, ...gating] };
  });
};

describe("#1189 D1: a stall on transient findings only", () => {
  /** `rev-parse` still answers and `git status` refuses: the repository probe throws on every start. */
  const transientlyStalled = async () => {
    const h = makeHarness();
    bindCeo(h);
    h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
    await registerFixtureProject(h);
    gitSync(h.repoPath, ["config", "core.bare", "true"]);
    return h;
  };

  /** A system doctor run through the operator door: a probing doctor of the serving daemon, as `doctor_refresh` is. */
  const operatorDoctorRun = async (daemon: Daemon): Promise<void> => {
    const ran = await daemon.handleOperatorRequest(
      { requestId: `req-doctor-${Math.random()}`, method: OPERATOR_METHOD.DOCTOR_RUN, params: { scope: "system" } },
      { channel: "cli", peerId: "cli:fixture-operator", actor: "fixture-operator", incarnation: "incarnation-1" },
    );
    expect(ran.allowed).toBe(true);
    await daemon.heldWorkSettled();
  };

  it("on a checkout probe that persists across a serving daemon's checks, is told to the CEO exactly once, at the crash-loop threshold", async () => {
    const h = await transientlyStalled();
    const stateDir = tempDir("acp-1189-transient-");
    const daemon = new Daemon(h.cp, { stateDir, crashLoopThreshold: 3 });
    try {
      const sent: Array<readonly string[]> = [];
      expect((await daemon.start({ stallNotice: { deliver: async (messageIds) => { sent.push(messageIds); } } })).allowed).toBe(true);
      await daemon.startupChecksSettled();
      // The first probing doctor records the serving stall as TRANSIENT, told to no one: the failure may clear.
      const first = health(stateDir)["startStall"] as { findings: Array<{ code: string; cause: string }> };
      expect(first).toMatchObject({ phase: "SERVING", cause: "TRANSIENT", crashLoop: false, routing: { status: "NOT_ROUTED_TRANSIENT" } });
      expect(first.findings.map((f) => f.code)).toContain("REPOSITORY_PROBE_FAILED");
      expect(first.findings.every((f) => f.cause === "TRANSIENT")).toBe(true);
      await operatorDoctorRun(daemon);
      expect(stallNotices(h)).toHaveLength(0);

      // The third probing doctor that finds it is the threshold: the crash loop the refused starts used to be.
      await operatorDoctorRun(daemon);
      const told = health(stateDir)["startStall"] as Record<string, unknown>;
      expect(told).toMatchObject({ phase: "SERVING", cause: "TRANSIENT", crashLoop: true, routing: { status: "ROUTED" } });
      const [notice, ...others] = stallNotices(h);
      expect(others).toEqual([]);
      expect(notice!.payload).toMatchObject({
        source: "DAEMON_SERVING_STALL", phase: "SERVING", cause: "TRANSIENT", crashLoop: true,
        episode: expect.stringMatching(/^TRANSIENT\|/),
      });
      expect(told["routing"]).toMatchObject({ messageId: notice!.message_id });
      expect(sent).toEqual([]);

      // Later checks that still find it add nothing: one notice per episode.
      await operatorDoctorRun(daemon);
      await operatorDoctorRun(daemon);
      expect(stallNotices(h)).toHaveLength(1);
      expect(sent).toEqual([]);
    } finally {
      await daemon.stop();
      h.cp.close();
    }
  });

  it("on a checkout probe that persists across restarts, is told once at the threshold, counted from the doctors' records, and not again by later starts", async () => {
    const h = await transientlyStalled();
    try {
      const stateDir = tempDir("acp-1189-transient-restarts-");
      for (const start of [1, 2, 3, 4]) {
        h.clock.advance(10 * 60_000);
        const daemon = new Daemon(h.cp, { stateDir, crashLoopThreshold: 3 });
        try {
          expect((await daemon.start()).allowed, `start ${start}`).toBe(true);
          await daemon.startupChecksSettled();
          expect(health(stateDir)["startStall"], `start ${start}`).toMatchObject({
            phase: "SERVING", cause: "TRANSIENT", crashLoop: start >= 3,
          });
        } finally {
          await daemon.stop();
        }
      }
      // No start was refused: the starts never counted a crash loop, the probing doctors did.
      expect(h.cp.audit.byKind("DAEMON_CRASH_LOOP")).toHaveLength(0);
      expect(stallNotices(h)).toHaveLength(1);
      expect(stallNotices(h)[0]!.payload).toMatchObject({ phase: "SERVING", cause: "TRANSIENT", crashLoop: true });
    } finally {
      h.cp.close();
    }
  });

  it("refusing a start, is told to the CEO once when its refusal reaches the crash-loop threshold", async () => {
    const h = makeHarness();
    bindCeo(h);
    h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
    refusedOnLiveWorkers(h, () => ["run:run_live_worker"]);
    try {
      const stateDir = tempDir("acp-1189-crash-loop-");
      const sent: Array<readonly string[]> = [];
      const refuse = async () => {
        h.clock.advance(10 * 60_000);
        const refused = await new Daemon(h.cp, { stateDir, crashLoopThreshold: 3 }).start({
          stallNotice: { deliver: async (messageIds) => { sent.push(messageIds); } },
        });
        expect(refused).toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
        return health(stateDir)["startStall"] as Record<string, unknown>;
      };

      for (const failure of [1, 2]) {
        expect(await refuse(), `refusal ${failure}`).toMatchObject({
          cause: "TRANSIENT", crashLoop: false, routing: { status: "NOT_ROUTED_TRANSIENT" },
        });
      }
      expect(stallNotices(h)).toHaveLength(0);

      // The third refusal is the one the daemon already calls a crash loop (DAEMON_CRASH_LOOP).
      const third = await refuse();
      expect(third).toMatchObject({ cause: "TRANSIENT", crashLoop: true, routing: { status: "ROUTED" } });
      expect(h.cp.audit.byKind("DAEMON_CRASH_LOOP")).toHaveLength(1);
      const [notice] = stallNotices(h);
      expect(notice!.payload).toMatchObject({
        source: "DAEMON_START_STALL", phase: "REFUSED", cause: "TRANSIENT", crashLoop: true, stallId: third["stallId"],
      });
      expect(sent).toEqual([[notice!.message_id]]);

      expect(await refuse()).toMatchObject({ stallId: third["stallId"], routing: { status: "ALREADY_ROUTED" } });
      expect(stallNotices(h)).toHaveLength(1);
    } finally {
      h.cp.close();
    }
  });
});

describe("#1189 D1 invariant: daemon absence or refusal never completes or fails a run", () => {
  // Not a new behaviour: every terminal edge is a CEO decision (`submitCeoDecision`), the finalizer
  // under its completion authority, or a cancel, and none of them is on the start path. This holds on
  // the base as well; it is here so a change that breaks it fails.
  it("a start after a long absence, and its first watchdog pass, end no run", async () => {
    const h = makeHarness();
    const stateDir = tempDir("acp-1189-absence-");
    let daemon: Daemon | null = null;
    try {
      bindCeo(h);
      h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
      await runsHeldBack(h);
      h.clock.advance(30 * 24 * 60 * 60_000);
      daemon = new Daemon(h.cp, { stateDir, watchdogIntervalMs: 25 });
      const started = await daemon.start();
      if (!started.allowed) throw new Error(`${started.reasonCode}: ${JSON.stringify(started.evidence)}`);
      // The watchdog saw the month-old run as stalled, and reported it.
      await vi.waitFor(() => expect(h.cp.audit.byKind("WATCHDOG_STALL").length).toBeGreaterThan(0), { timeout: 10_000 });
      expect(runStates(h).filter((run) => (TERMINAL_RUN_STATES as readonly string[]).includes(run.state))).toEqual([]);
      expect(runTransitions(h).filter((edge) => (TERMINAL_RUN_STATES as readonly unknown[]).includes(edge.to))).toEqual([]);
    } finally {
      await daemon?.stop();
    }
  });
});

describe("#1189 A4: a start parked on a contradicted conversation", () => {
  const NOW = "2026-08-22T00:00:00.000Z";
  /** The rows `the-quarantine-has-an-operator-door.test.ts` builds: an actor and its attested target. */
  const quarantinedActor = (h: Harness): { actorId: string; turnRequestId: string } => {
    const actorId = "actor:a4";
    const sessionId = "runtime:a4";
    h.cp.db.run(`INSERT INTO sessions (session_id, incarnation, provider, model, lifecycle, created_at, updated_at)
      VALUES (?, 'inc', 'claude', 'opus', 'READY', ?, ?)`, [sessionId, NOW, NOW]);
    h.cp.db.run(`INSERT INTO conversational_actors (actor_id, kind, current_session_id, current_session_incarnation, created_at)
      VALUES (?, 'CEO', ?, 'inc', ?)`, [actorId, sessionId, NOW]);
    h.cp.db.run(`INSERT INTO actor_target_bindings
      (target_binding_id, target_actor_id, executor_kind, target_locator, target_locator_digest, bound_at)
      VALUES ('bind:a4', ?, 'hermes', 'locator:a4', 'digest:a4', ?)`, [actorId, NOW]);
    h.cp.db.run(`INSERT INTO assignments (assignment_id, role_key, role, actor_id, session_id, session_incarnation,
      binding_generation, mode, status, created_at)
      VALUES ('asg:a4', 'CEO:a4', 'CEO', ?, ?, 'inc', 1, 'PREFERRED', 'ACTIVE', ?)`, [actorId, sessionId, NOW]);
    h.cp.db.run(`INSERT INTO actor_target_attestations (target_attestation_id, target_binding_id, protocol_version,
      attestation_digest, executor_session_id, executor_session_incarnation, binding_generation, assignment_id, attested_at)
      VALUES ('att:a4', 'bind:a4', 'v1', 'attd:a4', ?, 'inc', 1, 'asg:a4', ?)`, [sessionId, NOW]);
    admitInbound(h, { nonce: "m1", payload: {} });
    const claimed = h.cp.conversation.claim({
      targetActorId: actorId, prompt: "m1", sources: [{ channel: "telegram", nonce: "m1", attempt: 1, payload: {} }],
    });
    if (!claimed.allowed) throw new Error(`claim refused: ${claimed.reasonCode}`);
    h.cp.conversation.ports.target.completed(claimed.value, {
      receiptId: "target:m1", evidenceDigest: "sha256:receipt", reasonCode: ReasonCode.OK,
    });
    h.cp.conversation.ports.preDispatch.neverAdmitted(claimed.value, {
      receiptId: "pre:m1", evidenceDigest: "sha256:pre", reasonCode: ReasonCode.CEO_CONVERSATION_UNAVAILABLE,
    });
    return { actorId, turnRequestId: claimed.value.turnRequestId };
  };

  it("tells the CEO before it parks, keeps the quarantine, and adjudicates nothing", async () => {
    const h = makeHarness();
    const daemon = new Daemon(h.cp, { stateDir: tempDir("acp-1189-a4-"), bootstrapRecheckIntervalMs: 600_000 });
    try {
      bindCeo(h);
      h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
      const { actorId, turnRequestId } = quarantinedActor(h);
      const opened: number[] = [];
      const sent: Array<{ messageIds: readonly string[]; lockHeld: boolean }> = [];
      const starting = daemon.start({
        bootstrapDoor: async () => { opened.push(1); return { close: async () => {} }; },
        stallNotice: { deliver: async (messageIds) => { sent.push({ messageIds, lockHeld: daemon.lock.held() }); } },
      });
      await vi.waitFor(() => expect(opened).toHaveLength(1));

      const [notice, ...others] = stallNotices(h);
      expect(others).toEqual([]);
      expect(notice!.payload).toMatchObject({
        source: "DAEMON_START_STALL", phase: "PARKED", cause: "PERMANENT", startRefused: true, acpActionPath: "NOT_RUNNING",
        // #1189 (CEO msg_390e287c): told to the CEO as an explicit failure, never a wait on the owner.
        findings: [{ code: "CANONICAL_TURN_CONTRADICTED", cause: "PERMANENT", repairOwner: "CEO", basis: "SECURITY" }],
      });
      expect(sent).toEqual([{ messageIds: [notice!.message_id], lockHeld: true }]);

      // The quarantine is the ledger's and stays: the actor takes no new turn, and nothing adjudicated.
      admitInbound(h, { nonce: "m2", payload: {} });
      expect(h.cp.conversation.claim({
        targetActorId: actorId, prompt: "m2", sources: [{ channel: "telegram", nonce: "m2", attempt: 1, payload: {} }],
      })).toMatchObject({ allowed: false, reasonCode: ReasonCode.CONVERSATION_ACTOR_QUARANTINED });
      expect(h.cp.conversation.contradictions().map((c) => c.turnRequestId)).toEqual([turnRequestId]);

      await daemon.stop();
      expect((await starting).allowed).toBe(false);
    } finally {
      await daemon.stop();
      h.cp.close();
    }
  });

  it("the doctor's finding states the contradiction and names its operator-socket resolution as information, asking nobody to act", async () => {
    const h = makeHarness();
    try {
      quarantinedActor(h);
      const finding = (await h.cp.doctor.run("system")).findings.find((f) => f.code === "CANONICAL_TURN_CONTRADICTED");
      expect(finding).toMatchObject({ severity: "ERROR", scope: "conversation", blocking: true });
      expect(finding!.recommendedAction).toMatch(/^nothing is requested of anyone: /);
      expect(finding!.recommendedAction).toContain("agentctl conversation adjudicate");
      expect(finding!.recommendedAction).not.toMatch(/^run\b|\brun `/);
      expect(finding!.recommendedAction).not.toMatch(/\bowner\b/i);
      expect(finding!.recommendedAction.length).toBeLessThanOrEqual(200);
    } finally {
      h.cp.close();
    }
  });
});

describe("#1189 D1: the stall notice's route while no daemon serves", () => {
  const HERMES = {
    ACP_HERMES_LINEAGE_ROOT_DIGEST: DIGEST, ACP_HERMES_EXECUTABLE: "/opt/test/hermes",
    ACP_HERMES_PROFILE: "test", ACP_HERMES_HOME: "/opt/test/home",
    ACP_HERMES_EXECUTOR_RUNTIME_IDENTITY: "hermes-runtime:test", ACP_HERMES_GATEWAY_API_KEY: "test-key",
  };
  const LANE = { ACP_TELEGRAM_EXTERNAL_SECRET: "lane-secret" };
  const PERMANENT = [{ code: "TRUSTED_GATE_CREDENTIAL_MISSING", severity: "ERROR" as const, scope: "github" }];
  const pinned = (lockHeld: () => boolean) => ({
    authorityHeld: lockHeld, processStartToken: () => TOKEN, processStartedAt: () => LSTART,
    identityReader: () => async () => ({ session_id: LIVE, lineage_root_digest: DIGEST, process_pid: GATEWAY, process_started_at: TOKEN }),
  });
  /** The CEO's Gateway settles every notice it is sent. */
  const accepting = (sent: string[]) => () => async (body: DaemonNoticeBody): Promise<DaemonNoticeSendOutcome> => {
    sent.push(body.event_id);
    return { kind: "RESPONDED", status: 200, body: { event_id: body.event_id, payload_digest: body.payload_digest,
      receipt: { status: "completed", receipt_id: "receipt", session_id: LIVE, lineage_root_digest: DIGEST } } };
  };
  const routedId = (stall: ReturnType<typeof describeStartStall>): string => {
    if (stall.routing.status !== "ROUTED") throw new Error(`not routed: ${JSON.stringify(stall.routing)}`);
    return stall.routing.messageId;
  };
  const enqueueForCeo = (cp: Harness["cp"], idempotencyKey: string): string => {
    const ceo = cp.bindings.active(roleKeyFor(Role.CEO))!;
    const queued = cp.outbox.enqueue({ idempotencyKey, roleKey: "CEO", bindingGeneration: ceo.bindingGeneration,
      targetSessionId: ceo.sessionId, kind: MessageKind.CEO_NOTIFICATION, payload: { question: idempotencyKey } });
    if (!queued.allowed) throw new Error(queued.message);
    return queued.value.messageId;
  };
  const legacyMarked = (cp: Harness["cp"]): string[] => cp.audit.byKind("CEO_NOTIFICATION_LEGACY_OUTCOME_UNKNOWN")
    .map((event) => String(event.evidence["messageId"]));

  it("sends only the stalled start's notice over the canonical CEO route, and only while the lock is held", async () => {
    const sent: string[] = [];
    // A deployment whose canonical route has run before: the attempt journal predates these rows.
    const f = adoptedFixture({
      history: (h) => {
        expect(startConfiguredCeoNotificationRoute(h.cp, { environment: LANE, hermesConfiguration: HERMES,
          ports: { ...pinned(() => false), noticeSenderFactory: accepting(sent) } })).toEqual({ started: true });
      },
    });
    try {
      const cp = f.h.cp;
      const other = enqueueForCeo(cp, "an-ordinary-notification");
      let lockHeld = false;
      const route = startStallNoticeRoute(cp, { environment: LANE, hermesConfiguration: HERMES,
        ports: { ...pinned(() => lockHeld), noticeSenderFactory: accepting(sent) } });
      expect(route.open!()).toEqual({ started: true });
      const messageId = routedId(describeStartStall(cp, PERMANENT, "REFUSED", false));
      const touched = (id: string) => cp.db.all<{ kind: string }>(
        `SELECT kind FROM audit_events WHERE json_extract(evidence_json, '$.messageId') = ? ORDER BY event_id`, [id],
      ).map((row) => row.kind);
      const otherBefore = touched(other);

      // The lock already let go: the pin refuses, nothing is sent, and the notice waits for the next start.
      expect(await route.deliver([messageId])).toEqual({ started: true });
      expect(sent).toEqual([]);
      expect(cp.outbox.get(messageId)?.status).toBe("PENDING");

      lockHeld = true;
      expect(await route.deliver([messageId])).toEqual({ started: true });
      expect(sent).toHaveLength(1);
      expect(cp.outbox.get(messageId)?.status).toBe("ACKED");
      // Everything else queued for the CEO waits for the started daemon's own route, untouched: no
      // attempt and no "route unavailable" record is written against it.
      expect(cp.outbox.get(other)?.status).toBe("PENDING");
      expect(touched(other)).toEqual(otherBefore);

      // Without the lane secret the route does not open, and a route that never opened sends nothing.
      const unopened = startStallNoticeRoute(cp, { environment: {}, hermesConfiguration: HERMES, ports: pinned(() => true) });
      expect(unopened.open!()).toEqual({ started: false, reason: "ACP_TELEGRAM_EXTERNAL_SECRET is not configured" });
      expect(await unopened.deliver([messageId])).toMatchObject({ started: false });
    } finally {
      f.h.cp.close();
    }
  });

  it("I2-1: on a deployment whose canonical route never ran, the stall notice is sent once, and a notice queued before the attempt journal stays held", async () => {
    const sent: string[] = [];
    const f = adoptedFixture();
    try {
      const cp = f.h.cp;
      // Queued before any attempt journal existed: a pre-journal daemon may have sent it, nobody can say.
      const legacy = enqueueForCeo(cp, "a-pre-journal-notification");
      const route = startStallNoticeRoute(cp, { environment: LANE, hermesConfiguration: HERMES,
        ports: { ...pinned(() => true), noticeSenderFactory: accepting(sent) } });
      expect(route.open!()).toEqual({ started: true });
      const messageId = routedId(describeStartStall(cp, PERMANENT, "REFUSED", false));

      expect(await route.deliver([messageId])).toEqual({ started: true });
      expect(sent).toHaveLength(1);
      expect(cp.outbox.get(messageId)?.status).toBe("ACKED");
      // Only the row that predates the journal is held as an unknown outcome; the stall notice never was.
      expect(legacyMarked(cp)).toEqual([legacy]);

      // The started daemon's full route keeps holding it: it is never sent again by this code.
      expect(startConfiguredCeoNotificationRoute(cp, { environment: LANE, hermesConfiguration: HERMES,
        ports: { ...pinned(() => true), noticeSenderFactory: accepting(sent) } })).toEqual({ started: true });
      await cp.outbox.deliverCeoNotifications();
      expect(sent).toHaveLength(1);
      expect(cp.outbox.get(legacy)?.status).toBe("PENDING");
    } finally {
      f.h.cp.close();
    }
  });

  it("a send the CEO's Gateway did not settle is an attempt, not a delivery", async () => {
    const f = adoptedFixture();
    try {
      const cp = f.h.cp;
      const route = startStallNoticeRoute(cp, { environment: LANE, hermesConfiguration: HERMES, ports: {
        ...pinned(() => true),
        noticeSenderFactory: () => async (): Promise<DaemonNoticeSendOutcome> => ({ kind: "RESPONDED", status: 503, body: {} }),
      } });
      expect(route.open!()).toEqual({ started: true });
      const messageId = routedId(describeStartStall(cp, PERMANENT, "REFUSED", false));
      await route.deliver([messageId]);
      expect(cp.outbox.get(messageId)).toMatchObject({ status: "PENDING", attempts: 1 });
      // What the next refused start reports: tried once, not delivered, not completed.
      expect(describeStartStall(cp, PERMANENT, "REFUSED", false).routing).toMatchObject({
        status: "ALREADY_ROUTED", messageId, delivery: { status: "PENDING", delivered: false, completed: false, attempts: 1 },
      });
    } finally {
      f.h.cp.close();
    }
  });

  it("I2-1: a refused start opens its notice route before it writes the notice, and sends after", async () => {
    const h = makeHarness();
    try {
      bindCeo(h);
      const order: string[] = [];
      const refused = await new Daemon(h.cp, { stateDir: tempDir("acp-1189-route-order-") }).start({
        stallNotice: {
          open: () => { order.push(`open with ${stallNotices(h).length} notice(s)`); return { started: true }; },
          deliver: async () => { order.push(`deliver with ${stallNotices(h).length} notice(s)`); },
        },
      });
      expect(refused).toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
      expect(order).toEqual(["open with 0 notice(s)", "deliver with 1 notice(s)"]);
    } finally {
      h.cp.close();
    }
  });

  /**
   * A start of this daemon over the composition's stall route, in the given environment. The CEO's Gateway
   * process is live for the doctor (its pid is the fixture's), so what blocks is the missing credential alone.
   */
  const startOver = async (f: ReturnType<typeof adoptedFixture>, stateDir: string, environment: Record<string, string>, sent: string[]) => {
    const realKill = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, sig) => (pid === GATEWAY && sig === 0 ? true : realKill(pid, sig)));
    try {
      const daemon = new Daemon(f.h.cp, { stateDir });
      const result = await daemon.start({ stallNotice: startStallNoticeRoute(f.h.cp, { environment, hermesConfiguration: HERMES,
        ports: { ...pinned(() => daemon.lock.held()), noticeSenderFactory: accepting(sent) } }) });
      return { daemon, result };
    } finally {
      kill.mockRestore();
    }
  };

  it("I3-1: a start refused while the lane secret is missing establishes the attempt journal before its notice; the next start, with the secret restored, sends a new notice once and leaves that one as backlog", async () => {
    const sent: string[] = [];
    const f = adoptedFixture();
    try {
      const cp = f.h.cp;
      // Queued before any journal-aware code ran: a pre-journal daemon may have sent it, nobody can say.
      const legacy = enqueueForCeo(cp, "a-pre-journal-notification");
      const stateDir = tempDir("acp-1189-secret-restored-");

      const first = await startOver(f, stateDir, {}, sent);
      expect(first.result).toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
      const [notice, ...others] = stallNotices(f.h);
      expect(others).toEqual([]);
      expect(health(stateDir)["startStall"]).toMatchObject({ routing: { status: "ROUTED", messageId: notice!.message_id,
        undelivered: "route not opened: ACP_TELEGRAM_EXTERNAL_SECRET is not configured" } });
      expect(sent).toEqual([]);

      f.h.clock.advance(10 * 60_000);
      const second = await startOver(f, stateDir, LANE, sent);
      expect(second.result).toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
      // The first notice was queued while the CEO had no route: backlog, never sent or settled by an automatic pass.
      // The start mints a new one for the same stall, which its route sends once.
      const [backlog, fresh, ...more] = stallNotices(f.h);
      expect(more).toEqual([]);
      expect(backlog!.message_id).toBe(notice!.message_id);
      expect(sent).toHaveLength(1);
      expect(cp.outbox.get(notice!.message_id)?.status).toBe("PENDING");
      expect(cp.outbox.get(fresh!.message_id)?.status).toBe("ACKED");
      expect(health(stateDir)["startStall"]).toMatchObject({ routing: { status: "ROUTED", messageId: fresh!.message_id,
        delivery: { delivered: true } } });
      // The genuinely uncertain row stays held; the stall notice, written after the boundary, never was.
      expect(legacyMarked(cp)).toEqual([legacy]);
      expect(cp.outbox.get(legacy)?.status).toBe("PENDING");
    } finally {
      f.h.cp.close();
    }
  });

  it("I3-1: the route's open establishes the boundary before it asks for the lane secret", async () => {
    const sent: string[] = [];
    const f = adoptedFixture();
    try {
      const cp = f.h.cp;
      const unconfigured = startStallNoticeRoute(cp, { environment: {}, hermesConfiguration: HERMES,
        ports: { ...pinned(() => true), noticeSenderFactory: accepting(sent) } });
      expect(unconfigured.open!()).toEqual({ started: false, reason: "ACP_TELEGRAM_EXTERNAL_SECRET is not configured" });
      const messageId = routedId(describeStartStall(cp, PERMANENT, "REFUSED", false));

      const restored = startStallNoticeRoute(cp, { environment: LANE, hermesConfiguration: HERMES,
        ports: { ...pinned(() => true), noticeSenderFactory: accepting(sent) } });
      expect(restored.open!()).toEqual({ started: true });
      // Named or not, the notice written while no route was open is backlog: the restricted transport skips it.
      expect(await restored.deliver([messageId])).toEqual({ started: true });
      expect(sent).toHaveLength(0);
      // The next refused start states the same stall under a new notice, which goes out once.
      const fresh = routedId(describeStartStall(cp, PERMANENT, "REFUSED", false));
      expect(fresh).not.toBe(messageId);
      expect(await restored.deliver([fresh])).toEqual({ started: true });
      expect(sent).toHaveLength(1);
      expect(cp.outbox.get(fresh)?.status).toBe("ACKED");
      expect(cp.outbox.get(messageId)?.status).toBe("PENDING");
      expect(legacyMarked(cp)).toEqual([]);
    } finally {
      f.h.cp.close();
    }
  });

  it("I3-1: a daemon that started without the lane secret: what it queued stays backlog after a restart restores the secret, and new mail is sent once", async () => {
    const sent: string[] = [];
    const f = adoptedFixture();
    try {
      const cp = f.h.cp;
      cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
      const stateDir = tempDir("acp-1189-started-without-secret-");
      const first = await startOver(f, stateDir, {}, sent);
      expect(first.result.allowed).toBe(true);
      expect(startConfiguredCeoNotificationRoute(cp, { environment: {}, hermesConfiguration: HERMES,
        ports: { ...pinned(() => first.daemon.lock.held()), noticeSenderFactory: accepting(sent) } }))
        .toEqual({ started: false, reason: "ACP_TELEGRAM_EXTERNAL_SECRET is not configured" });
      const queued = enqueueForCeo(cp, "queued-while-the-secret-was-missing");
      await first.daemon.stop();

      const second = await startOver(f, stateDir, LANE, sent);
      expect(second.result.allowed).toBe(true);
      try {
        expect(startConfiguredCeoNotificationRoute(cp, { environment: LANE, hermesConfiguration: HERMES,
          ports: { ...pinned(() => second.daemon.lock.held()), noticeSenderFactory: accepting(sent) } })).toEqual({ started: true });
        await cp.outbox.deliverCeoNotifications();
        // Queued while the CEO had no route: backlog, which no automatic pass sends, ACKs, withdraws or settles.
        expect(sent).toHaveLength(0);
        expect(cp.outbox.get(queued)?.status).toBe("PENDING");
        const fresh = enqueueForCeo(cp, "queued-after-the-secret-returned");
        await cp.outbox.deliverCeoNotifications();
        expect(sent).toHaveLength(1);
        expect(cp.outbox.get(fresh)?.status).toBe("ACKED");
        expect(cp.outbox.get(queued)?.status).toBe("PENDING");
        expect(legacyMarked(cp)).toEqual([]);
      } finally {
        await second.daemon.stop();
      }
    } finally {
      f.h.cp.close();
    }
  });

  it("I3-2: a successful start resolves the refused start's incident: a canonical route attached after it does not deliver the stale claim", async () => {
    const sent: string[] = [];
    // A deployment whose canonical route has run before: the attempt journal predates the stall notice.
    const f = adoptedFixture({
      history: (h) => {
        expect(startConfiguredCeoNotificationRoute(h.cp, { environment: LANE, hermesConfiguration: HERMES,
          ports: { ...pinned(() => false), noticeSenderFactory: accepting(sent) } })).toEqual({ started: true });
      },
    });
    try {
      const cp = f.h.cp;
      const stateDir = tempDir("acp-1189-late-attach-");
      expect((await startOver(f, stateDir, {}, sent)).result).toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
      const [notice] = stallNotices(f.h);
      expect(notice!.status).toBe("PENDING");

      // The owner repairs the credential and the next start succeeds: ACP's action path is running again.
      cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
      f.h.clock.advance(10 * 60_000);
      const healthy = await startOver(f, stateDir, LANE, sent);
      expect(healthy.result.allowed).toBe(true);
      try {
        // The composition attaches the full route only after the start returned.
        expect(startConfiguredCeoNotificationRoute(cp, { environment: LANE, hermesConfiguration: HERMES,
          ports: { ...pinned(() => healthy.daemon.lock.held()), noticeSenderFactory: accepting(sent) } })).toEqual({ started: true });
        await cp.outbox.deliverCeoNotifications();
        expect(sent).toEqual([]);
        expect(cp.outbox.get(notice!.message_id)?.status).toBe("REJECTED");
        expect(cp.audit.byKind("CEO_NOTIFICATION_WITHDRAWN").map((event) => event.evidence)).toMatchObject([
          { messageId: notice!.message_id, resolvedBy: "DAEMON_STARTED" },
        ]);
      } finally {
        await healthy.daemon.stop();
      }
    } finally {
      f.h.cp.close();
    }
  });

  /**
   * A daemon on the adopted fixture, started with the start's stall route and then given its full CEO route as agentcpd
   * gives it once the start returns, both over `factory`; the Gateway process the fixture names is taken as alive.
   */
  const servingWithFullRoute = async (
    f: ReturnType<typeof adoptedFixture>,
    stateDir: string,
    factory: ReturnType<typeof accepting>,
  ): Promise<Daemon> => {
    const daemon = new Daemon(f.h.cp, { stateDir });
    const ports = { ...pinned(() => daemon.lock.held()), noticeSenderFactory: factory };
    expect((await daemon.start({ stallNotice: startStallNoticeRoute(f.h.cp, { environment: LANE, hermesConfiguration: HERMES, ports }) })).allowed)
      .toBe(true);
    expect(startConfiguredCeoNotificationRoute(f.h.cp, { environment: LANE, hermesConfiguration: HERMES, ports })).toEqual({ started: true });
    await daemon.startupChecksSettled();
    return daemon;
  };
  const gatewayAlive = () => {
    const realKill = process.kill.bind(process);
    return vi.spyOn(process, "kill").mockImplementation((pid, sig) => (pid === GATEWAY && sig === 0 ? true : realKill(pid, sig)));
  };
  const doctorRun = async (daemon: Daemon): Promise<void> => {
    expect((await daemon.handleOperatorRequest(
      { requestId: `req-doctor-${Math.random()}`, method: OPERATOR_METHOD.DOCTOR_RUN, params: { scope: "system" } },
      { channel: "cli", peerId: "cli:fixture-operator", actor: "fixture-operator", incarnation: "incarnation-1" },
    )).allowed).toBe(true);
    await daemon.heldWorkSettled();
  };

  it("R6: a checkout failure a serving daemon finds leaves its full CEO route in place, so an unrelated notification is still delivered", async () => {
    const sent: string[] = [];
    const f = adoptedFixture();
    const kill = gatewayAlive();
    let daemon: Daemon | null = null;
    try {
      const cp = f.h.cp;
      cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
      await registerFixtureProject(f.h);
      daemon = await servingWithFullRoute(f, tempDir("acp-r6-"), accepting(sent));
      // The checkout fails while the daemon serves, and a check finds it.
      rmSync(f.h.repoPath, { recursive: true, force: true });
      await doctorRun(daemon);
      const unrelated = enqueueForCeo(cp, "an-unrelated-notification");
      await cp.outbox.deliverCeoNotifications();
      expect(cp.outbox.get(unrelated)?.status).toBe("ACKED");
    } finally {
      await daemon?.stop();
      kill.mockRestore();
      f.h.cp.close();
    }
  });

  it("R7: a serving failure's notice still owed when the checkout is restored and the daemon restarts is withdrawn, not sent once delivery comes back", async () => {
    const sent: string[] = [];
    let up = false;
    const gateway: ReturnType<typeof accepting> = () => async (body: DaemonNoticeBody): Promise<DaemonNoticeSendOutcome> =>
      up ? accepting(sent)()(body) : { kind: "NOT_SENT", reason: "the Gateway is down" };
    const f = adoptedFixture();
    const kill = gatewayAlive();
    let daemon: Daemon | null = null;
    try {
      const cp = f.h.cp;
      cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
      await registerFixtureProject(f.h);
      const gone = `${f.h.repoPath}.gone`;
      const stateDir = tempDir("acp-r7-");
      // The checkout is gone at a start while the CEO's Gateway is down: the failure's notice stays owed.
      renameSync(f.h.repoPath, gone);
      daemon = await servingWithFullRoute(f, stateDir, gateway);
      const owed = stallNotices(f.h).filter((notice) =>
        (notice.payload["findings"] as Array<{ code: string }>).some((finding) => finding.code === "REPOSITORY_UNREADABLE"));
      expect(owed).toHaveLength(1);
      const stale = owed[0]!.message_id;
      expect(cp.outbox.get(stale)?.status).toBe("PENDING");
      await daemon.stop();

      // Repaired, and the daemon restarts fine; then delivery comes back.
      renameSync(gone, f.h.repoPath);
      f.h.clock.advance(10 * 60_000);
      daemon = await servingWithFullRoute(f, stateDir, gateway);
      up = true;
      f.h.clock.advance(10 * 60_000);
      await cp.outbox.deliverCeoNotifications();
      expect(cp.outbox.get(stale)?.status).toBe("REJECTED");
      expect(sent).toEqual([]);
    } finally {
      await daemon?.stop();
      kill.mockRestore();
      f.h.cp.close();
    }
  });
});

describe("#1189 D1, CEO ruling 4: the refused start's notice", () => {
  it("says the start is refused and that ACP's action path is not running", async () => {
    const h = makeHarness();
    try {
      bindCeo(h);
      expect(await new Daemon(h.cp, { stateDir: tempDir("acp-1189-says-") }).start())
        .toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
      const [notice] = stallNotices(h);
      expect(notice!.payload).toMatchObject({ phase: "REFUSED", startRefused: true, acpActionPath: "NOT_RUNNING" });
      expect(notice!.payload["blocker"]).toEqual(expect.stringContaining("the daemon start is refused and ACP's action path is not running"));
    } finally {
      h.cp.close();
    }
  });

  it("a send that throws, or a route that cannot open, never lets the start proceed or retry: one send per start, the notice stays undelivered and says why", async () => {
    const h = makeHarness();
    try {
      bindCeo(h);
      const stateDir = tempDir("acp-1189-send-fails-");
      let sends = 0;
      const start = (stallNotice: NonNullable<Parameters<Daemon["start"]>[0]>["stallNotice"]) => {
        const daemon = new Daemon(h.cp, { stateDir });
        return daemon.start({ stallNotice }).then((result) => ({ result, lockHeld: daemon.lock.held() }));
      };

      const first = await start({ deliver: async () => { sends += 1; throw new Error("gateway unreachable"); } });
      expect(first).toEqual({ result: expect.objectContaining({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED }), lockHeld: false });
      expect(sends).toBe(1);
      const [notice] = stallNotices(h);
      expect(notice!.status).toBe("PENDING");
      expect(health(stateDir)["startStall"]).toMatchObject({ routing: {
        status: "ROUTED", messageId: notice!.message_id, delivery: { delivered: false, completed: false },
        undelivered: "send failed: gateway unreachable",
      } });

      h.clock.advance(10 * 60_000);
      const second = await start({ open: () => { throw new Error("pin unreadable"); }, deliver: async () => { sends += 1; } });
      expect(second).toEqual({ result: expect.objectContaining({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED }), lockHeld: false });
      expect(sends).toBe(1);
      expect(health(stateDir)["startStall"]).toMatchObject({ routing: {
        status: "ALREADY_ROUTED", messageId: notice!.message_id, delivery: { delivered: false }, undelivered: "route not opened: pin unreadable",
      } });
      expect(stallNotices(h)).toHaveLength(1);
      expect(h.cp.audit.byKind("DAEMON_STARTED")).toHaveLength(0);
    } finally {
      h.cp.close();
    }
  });
});

describe("#1189 D1, I2-2: the start stall is one CEO incident, re-delivered to a CEO that replaced the one it was sent to", () => {
  it("delivered and ACKed, the CEO replaced: the unresolved stall reaches the new CEO once, and later refusals add nothing", async () => {
    const h = makeHarness();
    try {
      bindCeo(h);
      const stateDir = tempDir("acp-1189-redeliver-");
      const refuse = async () => {
        h.clock.advance(10 * 60_000);
        expect(await new Daemon(h.cp, { stateDir }).start()).toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
        return health(stateDir)["startStall"] as Record<string, unknown>;
      };
      const targets = () => h.cp.db.all<{ message_id: string; target_session_id: string }>(
        `SELECT message_id, target_session_id FROM outbox WHERE kind = 'CEO_NOTIFICATION' ORDER BY created_at, rowid`,
      );

      await refuse();
      const [first] = stallNotices(h);
      const ceo = h.cp.bindings.active(roleKeyFor(Role.CEO))!;
      expect(h.cp.outbox.acknowledge(first!.message_id, ceo.sessionId, ceo.bindingGeneration).allowed).toBe(true);
      await refuse();
      // The CEO that ACKed it is not told again.
      expect(stallNotices(h)).toHaveLength(1);

      expect(h.cp.bindings.revoke(roleKeyFor(Role.CEO), "CEO runtime lost").allowed).toBe(true);
      const replacement = bindCeo(h);
      const third = await refuse();
      const notices = stallNotices(h);
      expect(notices).toHaveLength(2);
      const second = notices.find((notice) => notice.message_id !== first!.message_id)!;
      expect(second.payload).toMatchObject({
        redelivery: true, source: "DAEMON_START_STALL", stallId: first!.payload["stallId"],
        correlation: first!.payload["correlation"], episode: first!.payload["episode"],
      });
      expect(targets().find((row) => row.message_id === second.message_id)?.target_session_id).toBe(replacement);
      expect(third).toMatchObject({ routing: { status: "ROUTED", messageId: second.message_id, redelivery: true } });

      await refuse();
      expect(stallNotices(h)).toHaveLength(2);
    } finally {
      h.cp.close();
    }
  });

  it("I3-2: refused, repaired, started, then the CEO replaced: the recovered stall's notice is withdrawn and nothing is claimable for the new CEO", async () => {
    const h = makeHarness();
    try {
      bindCeo(h);
      const stateDir = tempDir("acp-1189-recovered-");
      expect(await new Daemon(h.cp, { stateDir }).start()).toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
      const [notice] = stallNotices(h);
      expect(notice!.status).toBe("PENDING");

      h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
      h.clock.advance(10 * 60_000);
      const healthy = new Daemon(h.cp, { stateDir });
      expect((await healthy.start()).allowed).toBe(true);
      await healthy.stop();

      expect(h.cp.bindings.revoke(roleKeyFor(Role.CEO), "CEO runtime lost").allowed).toBe(true);
      // The replacement is reachable over the generic Buzz sweep: whatever it is owed is claimable.
      h.cp.db.run(`UPDATE sessions SET buzz_address = 'ceo-room', buzz_actor_id = 'actor:ceo' WHERE session_id = ?`, [bindCeo(h)]);
      expect(h.cp.outbox.claimDeliverable().filter((message) => message.kind === MessageKind.CEO_NOTIFICATION)).toEqual([]);
      expect(stallNotices(h).map((row) => ({ messageId: row.message_id, status: row.status })))
        .toEqual([{ messageId: notice!.message_id, status: "REJECTED" }]);
      expect(h.cp.audit.byKind("CEO_NOTIFICATION_WITHDRAWN").map((event) => event.evidence)).toMatchObject([
        { messageId: notice!.message_id, resolvedBy: "DAEMON_STARTED" },
      ]);
    } finally {
      h.cp.close();
    }
  });
});

describe("#1189 D1, CEO ruling 3: one crash-loop notice per failure episode", () => {
  it("a later refusal of the same crash loop on other transient findings adds none, and a crash loop after a successful start is told again", async () => {
    const h = makeHarness();
    try {
      bindCeo(h);
      h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
      await registerFixtureProject(h);
      // The live workers the start's doctor finds gone, one scope each; none for now.
      const liveWorkers: string[] = [];
      refusedOnLiveWorkers(h, () => liveWorkers);

      const stateDir = tempDir("acp-1189-crash-episode-");
      const refuse = async () => {
        h.clock.advance(10 * 60_000);
        expect(await new Daemon(h.cp, { stateDir, crashLoopThreshold: 3 }).start())
          .toMatchObject({ allowed: false, reasonCode: ReasonCode.DOCTOR_BLOCKED });
        return health(stateDir)["startStall"] as { cause: string; crashLoop: boolean; stallId: string; findings: Array<{ scope: string }>; routing: { status: string } };
      };

      liveWorkers.push("run:run_worker_a");
      await refuse();
      await refuse();
      const third = await refuse();
      expect(third).toMatchObject({ cause: "TRANSIENT", crashLoop: true, routing: { status: "ROUTED" } });
      expect(stallNotices(h)).toHaveLength(1);

      // Same failure episode, different transient findings: the crash loop was told, and is not told again.
      liveWorkers.push("run:run_worker_b");
      const fourth = await refuse();
      expect(fourth.findings.length).toBeGreaterThan(third.findings.length);
      expect(fourth).toMatchObject({ crashLoop: true, stallId: third.stallId, routing: { status: "ALREADY_ROUTED" } });
      expect(stallNotices(h)).toHaveLength(1);

      // Recovery: a start succeeds, which ends the failure episode.
      liveWorkers.length = 0;
      h.clock.advance(10 * 60_000);
      const healthy = new Daemon(h.cp, { stateDir, crashLoopThreshold: 3 });
      expect((await healthy.start()).allowed).toBe(true);
      await healthy.startupChecksSettled();
      await healthy.stop();

      // A new failure after recovery is told again, once its refusals reach the threshold.
      liveWorkers.push("run:run_worker_a");
      await refuse();
      await refuse();
      expect(stallNotices(h)).toHaveLength(1);
      const again = await refuse();
      expect(again).toMatchObject({ crashLoop: true, routing: { status: "ROUTED" } });
      expect(again.stallId).not.toBe(third.stallId);
      expect(stallNotices(h)).toHaveLength(2);
    } finally {
      h.cp.close();
    }
  });
});

describe("a backlog stall notice is left for the CEO's triage", () => {
  it("is not withdrawn for its obsolete owner route when a start revises it", () => {
    const f = adoptedFixture();
    try {
      // Queued while the Hermes CEO had no route and its canonical transport was detached: backlog.
      const base = queueBaseNotice(f.h);
      expect(f.h.cp.audit.byKind("CEO_NOTIFICATION_ROUTE_UNAVAILABLE")).toContainEqual(expect.objectContaining({
        evidence: expect.objectContaining({ messageId: base, reason: "CANONICAL_TRANSPORT_NOT_ATTACHED" }) }));
      describeStartStall(f.h.cp, [{ code: "TRUSTED_GATE_CREDENTIAL_MISSING", severity: "ERROR", scope: "github" }], "REFUSED", false);
      expect(f.h.cp.outbox.get(base)?.status).toBe("PENDING");
      expect(f.h.cp.audit.byKind("CEO_NOTIFICATION_WITHDRAWN")).toHaveLength(0);
    } finally {
      f.h.cp.close();
    }
  });
});

describe("#1562 re-review R4: a serving daemon's failure is told once per episode of the failure, not of a start", () => {
  const operatorDoctorRun = async (daemon: Daemon): Promise<void> => {
    expect((await daemon.handleOperatorRequest(
      { requestId: `req-doctor-${Math.random()}`, method: OPERATOR_METHOD.DOCTOR_RUN, params: { scope: "system" } },
      { channel: "cli", peerId: "cli:fixture-operator", actor: "fixture-operator", incarnation: "incarnation-1" },
    )).allowed).toBe(true);
    await daemon.heldWorkSettled();
  };
  const unreadable = (h: Harness) => stallNotices(h).filter((notice) =>
    (notice.payload["findings"] as Array<{ code: string }>).some((finding) => finding.code === "REPOSITORY_UNREADABLE"));

  it("(a) a checkout that stays gone across four starts is told once", async () => {
    const h = makeHarness();
    try {
      bindCeo(h);
      h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
      await registerFixtureProject(h);
      rmSync(h.repoPath, { recursive: true, force: true });
      const stateDir = tempDir("acp-1562-r4a-");
      for (const start of [1, 2, 3, 4]) {
        h.clock.advance(10 * 60_000);
        const daemon = new Daemon(h.cp, { stateDir });
        try {
          expect((await daemon.start()).allowed, `start ${start}`).toBe(true);
          await daemon.startupChecksSettled();
          expect(health(stateDir)["startStall"], `start ${start}`).toMatchObject({ phase: "SERVING", cause: "PERMANENT" });
        } finally {
          await daemon.stop();
        }
      }
      expect(unreadable(h)).toHaveLength(1);
    } finally {
      h.cp.close();
    }
  });

  it("R8: a check that did not reach a failing checkout is no recovery: the same failure found again is not told twice", async () => {
    const h = makeHarness();
    const daemon = new Daemon(h.cp, { stateDir: tempDir("acp-1562-r8-") });
    try {
      bindCeo(h);
      h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
      const { identity } = await registerFixtureProject(h);
      rmSync(h.repoPath, { recursive: true, force: true });
      expect((await daemon.start()).allowed).toBe(true);
      await daemon.startupChecksSettled();
      expect(unreadable(h)).toHaveLength(1);

      // The next sweep runs out of its budget before the checkout: REPOSITORY_PROBE_NOT_REACHED in place of its probe.
      let missed = true;
      const doctor = h.cp.doctor as unknown as { checkRepositories(): Promise<Finding[]> };
      const probe = doctor.checkRepositories.bind(doctor);
      vi.spyOn(doctor, "checkRepositories").mockImplementation(async () => (missed
        ? [{
          code: "REPOSITORY_PROBE_NOT_REACHED", severity: "WARN", scope: `repository:${identity}`, blocking: false,
          confidence: "HIGH", observedEvidence: {}, recommendedAction: "the sweep ran out of its budget before this checkout",
        }]
        : probe()));
      await operatorDoctorRun(daemon);
      missed = false;
      await operatorDoctorRun(daemon);
      expect(unreadable(h)).toHaveLength(1);
    } finally {
      await daemon.stop();
      h.cp.close();
    }
  });

  it("(b) a checkout removed after a healthy start is told once, and again only after it was restored and removed again", async () => {
    const h = makeHarness();
    const stateDir = tempDir("acp-1562-r4b-");
    let daemon = new Daemon(h.cp, { stateDir });
    try {
      bindCeo(h);
      h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
      await registerFixtureProject(h);
      const gone = `${h.repoPath}.gone`;
      expect((await daemon.start()).allowed).toBe(true);
      await daemon.startupChecksSettled();
      expect(stallNotices(h)).toHaveLength(0);

      // Removed while the daemon serves: the next check finds it and the CEO is told, once.
      renameSync(h.repoPath, gone);
      await operatorDoctorRun(daemon);
      expect(unreadable(h)).toHaveLength(1);
      await operatorDoctorRun(daemon);
      expect(unreadable(h)).toHaveLength(1);
      // A restart while it is still gone is the same failure: nothing more.
      await daemon.stop();
      h.clock.advance(10 * 60_000);
      daemon = new Daemon(h.cp, { stateDir });
      expect((await daemon.start()).allowed).toBe(true);
      await daemon.startupChecksSettled();
      expect(unreadable(h)).toHaveLength(1);

      // Restored, a check finds it well; removed again, it is a new failure and is told again.
      renameSync(gone, h.repoPath);
      await operatorDoctorRun(daemon);
      expect(health(stateDir)["startStall"]).toBeNull();
      renameSync(h.repoPath, gone);
      await operatorDoctorRun(daemon);
      expect(unreadable(h)).toHaveLength(2);
    } finally {
      await daemon.stop();
      h.cp.close();
    }
  });
});
