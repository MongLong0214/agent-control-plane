import { liveBootstrapRunFor, repositoryInUse } from "../bootstrap/bootstrap-brief-run.ts";
import { frontierReviewPolicy } from "./frontier-simplify.ts";
import { stageStandardReviewEvidence, type StandardReviewEvidenceStageInput } from "../review/standard-review-evidence.ts";
import { collectBootstrapCeoDecisions } from "../bootstrap/bootstrap-ceo-decisions.ts";
import type { CommitLorePort } from "../bootstrap/commitlore-observation.ts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { dirname } from "node:path";
import { z } from "zod";

import type { BootstrapActivation, BootstrapHandoffReceipt } from "../bootstrap/activation.ts";
import type { BootstrapApplications } from "../bootstrap/bootstrap-applications.ts";
import { bootstrapPlanGuide, isProjectlessBootstrap, planForSubmission } from "../bootstrap/bootstrap-plan.ts";
import type { CapacityMonitor } from "../capacity/capacity-monitor.ts";
import type { ProductionGate } from "../ceo/production-gate.ts";
import type { ClaimRegistry } from "../claims/claim-registry.ts";
import type { Clock } from "../core/clock.ts";
import { allow, deny, type Decision } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { CtoLifecycle, HandoffAcknowledgement } from "../cto/cto-lifecycle.ts";
import type { ArtifactStore } from "../db/artifacts.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import type { Doctor, DoctorScope } from "../doctor/doctor.ts";
import { watchdogStallFindings } from "../doctor/watchdog.ts";
import { currentBindingOf } from "../domain/fixed-role-runtime.ts";
import { ArtifactKind, Role, RunKind, roleKeyFor } from "../domain/types.ts";
import type { Outbox } from "../outbox/outbox.ts";
import { windowBacklog } from "../buzz/buzz-channel-daemon-reads.ts";
import { ContractChangeRefusal, contractChangePlanForSubmission, isContractChangeRun } from "../registry/contract-change-plan.ts";
import { contractChangeRevertFactsOf, firstActivationFactsOf } from "../registry/manifest-activation-grants.ts";
import type { ProjectRegistry } from "../registry/project-registry.ts";
import type { BlindReviewGate } from "../review/blind-review.ts";
import type { CandidatePipeline } from "../run/candidate-pipeline.ts";
import type { RunEngine } from "../run/run-engine.ts";
import { type TaskCorrectionInput, type TaskGraph, taskAcceptanceDigest } from "../run/task-graph.ts";
import { TaskWriteTargets } from "../run/task-write-target.ts";
import type { WorkScopeDeclaration } from "../run/work-scope-tracking.ts";
import { type WorkerTurnRequest, type WorkerTurnRunner } from "../run/worker-turn.ts";
import type { WorkerProvisionRequest, WorkerStaffing } from "../run/worker-staffing.ts";
import type { BindingRegistry } from "../session/binding-registry.ts";
import type { SessionRegistry } from "../session/session-registry.ts";
import type { AttestingPeer, SessionAttestations } from "../session/session-attestations.ts";
import type { ContinuityKernel } from "../continuity/continuity-kernel.ts";
import { authenticateMcpPeer, createMcpMutationPort, guarded, ok, type AuthenticatedMcpPeer, type McpMutationSource, type McpPeerAuthenticator, respond, type ToolResult } from "./shared.ts";
import { commitloreConstraintsForRun } from "./cto-commitlore-constraints.ts";

/**
 * Composition inputs are accepted only while the daemon constructs a sealed port. Server
 * factories never accept this shape, so a handler cannot be handed a raw database executor or
 * the control plane as a convenience shortcut (#352).
 */
export interface CtoMcpSource extends McpMutationSource {
  /** The state root is `dirname(databasePath)`; `review_evidence_stage` reads a file input below it. */
  readonly config: { readonly databasePath: string };
  readonly db: Db;
  readonly clock: Clock;
  readonly artifacts: ArtifactStore;
  readonly audit: AuditLog;
  readonly bootstrap: BootstrapActivation;
  readonly capacity: CapacityMonitor;
  readonly ceo: ProductionGate;
  readonly claims: ClaimRegistry;
  readonly continuity: ContinuityKernel;
  readonly cto: CtoLifecycle;
  readonly doctor: Doctor;
  readonly outbox: Outbox;
  readonly pipeline: CandidatePipeline;
  readonly projects: ProjectRegistry;
  readonly review: BlindReviewGate;
  readonly runs: RunEngine;
  readonly sessions: SessionRegistry;
  readonly sessionAttestations: SessionAttestations;
  readonly bootstrapApplications: Pick<BootstrapApplications, "assertNotFrozen">;
  readonly bindings: BindingRegistry;
  readonly tasks: TaskGraph;
  readonly workerTurns: WorkerTurnRunner;
  readonly workers: WorkerStaffing;
  /** #1456 — the CommitLore `contract_get` reads a run's constraints with; the one worker turns read theirs with. */
  readonly commitlore: CommitLorePort | null;
  /** #1456 — the one deadline of that read, base and clone included; `BEFORE_CHANGE_LOOKUP_MS` unless a test shortens it. */
  readonly commitloreLookupMs?: number;
}

/** Only ports constructed below may be attached to an MCP server. */
const CTO_MCP_PORTS = new WeakSet<object>();

/**
 * #512 — what `contract_get` tells a STANDARD_WORK run's owner about the run's tasks, read from the
 * task graph, the WORKER bindings and the executions: each task's id, title, category, state, spec
 * (where its PLAN put the task's write target) and dependencies; its newest WORKER binding (the session
 * it runs on, generation, binding status and that session's lifecycle) or null when none was ever bound; and its
 * executions (id, state, attempt, start and end). Identities and states only: no credential, secret
 * or process detail is read here.
 */
const standardWorkTasks = (source: CtoMcpSource, runId: string) => {
  const executions = source.tasks.executions(runId);
  return source.tasks.list(runId).map((task) => {
    // #1477 — a worker on a retired model, ACTIVE or already revoked, is not reused: its replacement is provisioned,
    // on the provider it ran. #1486 — read as staffing and the continuation read it, on the session it runs now.
    const current = currentBindingOf(roleKeyFor(Role.WORKER, { taskId: task.taskId }), source.bindings, source.sessions);
    const worker = current?.binding ?? null;
    const retired = current?.retired ?? null;
    return {
      taskId: task.taskId,
      title: task.title,
      category: task.category,
      state: task.state,
      spec: task.spec,
      // #1368 — what a correction names to state it meets this task's acceptance (task_correction_register).
      acceptanceDigest: taskAcceptanceDigest(task),
      dependsOn: task.dependsOn,
      worker: worker === null
        ? null
        : {
            sessionId: worker.sessionId,
            generation: worker.bindingGeneration,
            state: worker.status,
            sessionLifecycle: source.sessions.get(worker.sessionId)?.lifecycle ?? null,
            ...(retired === null ? {} : { model: retired.model, replacementRequired: true, replacementProvider: retired.provider }),
          },
      executions: executions
        .filter((execution) => execution.taskId === task.taskId)
        .map((execution) => ({
          executionId: execution.executionId,
          state: execution.status,
          attempt: execution.attempt,
          startedAt: execution.startedAt,
          endedAt: execution.endedAt,
        })),
    };
  });
};

/**
 * Verifies the transport identity against durable session and binding facts. The session
 * tuple comes from the authenticated connection, while the current generation is read
 * from the binding registry; neither can be forged in a tool payload.
 */
const assertCtoRunPeerFromSource = (
  source: CtoMcpSource,
  peer: AuthenticatedMcpPeer,
  runId: string,
): Decision<{ sessionId: string; bindingGeneration: number; roleKey: string }> => {
  if (!peer.sessionId || !peer.sessionIncarnation) {
    return deny(ReasonCode.MCP_PEER_UNAUTHENTICATED, "CTO MCP peer is missing a session incarnation");
  }
  const session = source.sessions.get(peer.sessionId);
  if (!session || session.incarnation !== peer.sessionIncarnation) {
    return deny(ReasonCode.MCP_PEER_UNAUTHENTICATED, "CTO MCP session incarnation is not current", {
      sessionId: peer.sessionId,
    });
  }
  const run = source.runs.get(runId);
  if (!run) return deny(ReasonCode.NOT_FOUND, "unknown run", { runId });
  // S9 (CEO 2026-10-26) — the peer above is a current, authenticated session; this is not an
  // authentication failure but the owner fence naming a different cause: an authenticated
  // identity that is not, or is no longer, this run's pinned owner. `RUN_OWNER_REVOKED` is the
  // code `RunEngine.assertOwner` and `projectlessOwnerBinding` already use for exactly this
  // (`!run.ownerRoleKey` cannot fire on its own: the owner columns are only ever written together,
  // so an unpinned run already fails the `ownerSessionId` comparison against a truthy peer id).
  if (run.ownerSessionId !== peer.sessionId || run.ownerSessionIncarnation !== peer.sessionIncarnation || !run.ownerRoleKey) {
    return deny(ReasonCode.RUN_OWNER_REVOKED, "authenticated CTO peer does not own this run", { runId });
  }
  const binding = source.bindings.active(run.ownerRoleKey);
  if (!binding || binding.sessionId !== peer.sessionId || binding.sessionIncarnation !== peer.sessionIncarnation || binding.bindingGeneration !== run.ownerBindingGeneration) {
    return deny(ReasonCode.BINDING_GENERATION_STALE, "run owner binding is no longer current", { runId });
  }
  const owner = source.runs.assertOwner(runId, peer.sessionId, binding.bindingGeneration);
  if (!owner.allowed) return owner as Decision<{ sessionId: string; bindingGeneration: number; roleKey: string }>;
  return allow(ReasonCode.OK, { sessionId: peer.sessionId, bindingGeneration: binding.bindingGeneration, roleKey: binding.roleKey });
};

/**
 * Builds function-only capabilities for CTO tools. No service instance, `Db`, or composition
 * root is reachable from the resulting object, so adding a tool cannot accidentally inherit
 * a database executor from the daemon (#352).
 */
export const createCtoMcpPort = (source: CtoMcpSource) => {
  const writeTargets = new TaskWriteTargets({
    db: source.db,
    clock: source.clock,
    audit: source.audit,
    predecessorBase: (input) => source.pipeline.predecessorBase(input),
  });
  const port = Object.freeze({
    mutation: createMcpMutationPort(source),
    assertRunPeer: (peer: AuthenticatedMcpPeer, runId: string) => assertCtoRunPeerFromSource(source, peer, runId),
    sessionIsCurrent: (sessionId: string, incarnation: string) => {
      const session = source.sessions.get(sessionId);
      return Boolean(session && session.incarnation === incarnation);
    },
    // The caller's own in-band rows, fenced by the incarnation its connection presented, and settled
    // as they are handed over (a HANDOFF_PACKAGE excepted: handoff_ack settles it).
    takeInBandDispatch: (sessionId: string, sessionIncarnation: string) =>
      source.outbox.takeInBandFor(sessionId, sessionIncarnation),
    // #1441 — the channel's pull fallback: the owner and CEO messages waiting in this session's PRIMARY_CTO windows, in the
    // channel's shape, each marked delivered to this exact holder as it is handed over.
    takeWindowMessages: (sessionId: string, sessionIncarnation: string) =>
      source.bindings.activePrimaryCtos().filter((binding) => binding.sessionId === sessionId && binding.projectId !== null)
        .flatMap((binding) => windowBacklog(source.db, binding.projectId!).filter((row) => row.principal !== "acp" &&
          source.outbox.deliverForHolder(row.messageId, {
            roleKey: binding.roleKey, bindingGeneration: binding.bindingGeneration, targetSessionId: sessionId, sessionIncarnation,
          }).allowed)),
    // The connection authenticates as its own current session.
    attestSession: (peer: AttestingPeer) => source.sessionAttestations.attest(peer),
    contractForRun: (runId: string) => {
      const run = source.runs.require(runId);
      const manifest = run.pinnedManifestDigest ? source.projects.manifest(run.pinnedManifestDigest) : null;
      const plan = source.artifacts.latest(runId, ArtifactKind.PLAN);
      const contract = {
        run,
        contract: source.artifacts.latest(runId, ArtifactKind.TASK_CONTRACT)?.content ?? null,
        ...(plan ? { plan: plan.content, tasks: standardWorkTasks(source, runId) } : {}),
        pinnedManifestDigest: run.pinnedManifestDigest,
        verificationCommands: manifest?.verificationCommands ?? [],
        branchProfile: manifest?.branchProfile ?? null,
        repositories: source.runs.repositoriesOf(runId),
      };
      // A project-less bootstrap run's owner also reads what its PLAN must carry: it has no tool that
      // runs code, and nothing else it can read says.
      if (isProjectlessBootstrap(run)) return { ...contract, bootstrapPlanGuide: bootstrapPlanGuide() };
      // #512 (CEO e64aa10b) — a STANDARD_WORK run's owner also reads the run's tasks, each with its
      // worker and its executions, so a turn that resumes after an interruption goes by the record
      // rather than by what its conversation kept. Answered only through `contract_get`, after its
      // owner fence admitted the caller as this run's current owner; identities and states only, never
      // a credential. A stored PLAN also exposes its tasks for outcome reconciliation.
      return run.kind === RunKind.STANDARD_WORK && !plan ? { ...contract, tasks: standardWorkTasks(source, runId) } : contract;
    },
    // #1456 — what CommitLore holds for the paths the CTO names, at the run's base; never a refusal of a path.
    constraintsForRun: (runId: string, input: { paths: readonly string[]; repositoryIdentity?: string | undefined }) =>
      commitloreConstraintsForRun(source, writeTargets, runId, input),
    // GAP 2 — a file input is read from the state root the daemon's database lives in, the root agentctl writes to.
    // #1421 — the bundle is held against the review's own sizing of the run's prompt (`privateEvidencePromptProbe`), measured before the transaction.
    stageStandardReviewEvidence: async (owner: { sessionId: string; bindingGeneration: number; roleKey: string }, input: StandardReviewEvidenceStageInput) =>
      stageStandardReviewEvidence(source, owner, input, dirname(source.config.databasePath), await source.review.privateEvidencePromptProbe(input.runId)),
    // #246 C2 — a project-less bootstrap run's PLAN carries its manifest in full, checked portable
    // and against the digest the PLAN names before anything is stored. #246 B2-a — so does a
    // CONTRACT_CHANGE run's, checked against the run's pinned manifest as well. Any other run's is
    // stored exactly as before.
    submitPlan: (runId: string, plan: Record<string, unknown>): Decision<{ digest: string }> => {
      // #246 C3 — the contract freeze: once an external write of a bootstrap run's application may
      // have happened, its PLAN is never replaced, so a recovery can only re-apply what was frozen.
      const frozen = source.bootstrapApplications.assertNotFrozen(runId, "plan_submit");
      if (!frozen.allowed) return frozen as Decision<{ digest: string }>;
      const run = source.runs.require(runId);
      // CEO msg_2b439e5a — only a STANDARD_WORK PLAN names the earlier tasks it supersedes; any other
      // run's is refused before it is stored, rather than kept with a field nothing acts on.
      if (plan["supersedesTaskIds"] !== undefined && run.kind !== RunKind.STANDARD_WORK) {
        return deny(ReasonCode.INVALID_ARGUMENT, "only a STANDARD_WORK PLAN names the earlier tasks it supersedes", {
          runId, refusal: "SUPERSEDES_TASKS_NOT_STANDARD_WORK", kind: run.kind,
        });
      }
      // #1347 — only a CONTRACT_CHANGE PLAN reverts a contract change.
      if (plan["revertsContractChangeRunId"] !== undefined && !isContractChangeRun(run)) {
        return deny(ReasonCode.INVALID_ARGUMENT, "only a CONTRACT_CHANGE PLAN reverts a contract change", {
          runId, refusal: ContractChangeRefusal.REVERT_TARGET_INVALID, kind: run.kind,
        });
      }
      if (isProjectlessBootstrap(run) && source.bootstrap.residentGenesisRequired && plan["genesis"] === undefined) return deny(ReasonCode.INVALID_ARGUMENT,"bootstrap PLAN requires inline genesis bytes",{refusal:"GENESIS_MISSING"});
      const admitted = isContractChangeRun(run)
        ? contractChangePlanForSubmission(run, plan, (digest) => source.projects.manifest(digest), firstActivationFactsOf(source.db, run), contractChangeRevertFactsOf(source.db, run))
        : planForSubmission(run, plan);
      if (!admitted.allowed) return admitted as Decision<{ digest: string }>;
      // One live bootstrap per repository: a second run's PLAN for it is refused with the first run's id.
      const remote = (admitted.value["projectManifest"] as { repositories?: Array<{ remote?: unknown }> } | undefined)?.repositories?.[0]?.remote;
      if (isProjectlessBootstrap(run) && typeof remote === "string") {
        const held = liveBootstrapRunFor(source.db, remote, runId);
        if (held) return repositoryInUse(held, remote);
      }
      // The authority field is ACP-owned. Never retain a producer's claim, even with no CEO replies.
      if (isProjectlessBootstrap(run)) {
        delete admitted.value["reviewEvidence"];
        delete admitted.value["authenticatedCeoDecisions"];
        const decisions = collectBootstrapCeoDecisions(source.db, runId);
        if (decisions.length > 0) admitted.value["authenticatedCeoDecisions"] = decisions;
      }
      const stored = isProjectlessBootstrap(run) && admitted.value["genesis"] !== undefined
        ? {...admitted.value,originatingContract:source.artifacts.latest<unknown>(runId,ArtifactKind.TASK_CONTRACT)?.content ?? null}
        : admitted.value;
      return allow(ReasonCode.OK, { digest: source.artifacts.put(runId, ArtifactKind.PLAN, stored).digest });
    },
    submitTasks: (runId: string, tasks: Parameters<TaskGraph["submit"]>[1]) => source.tasks.submit(runId, tasks),
    workScope: () => source.tasks.workScope,
    // #1240 review R6 — the PLAN as `acceptWorkUnitsPlan` would store it, its sequence aside, matched against
    // the run's current PLAN: an identical resend answers that PLAN's tasks and stores nothing.
    workUnitsReplay: (runId: string, plan: Record<string, unknown>, tasks: Parameters<TaskGraph["submit"]>[1], owner: { sessionId: string; bindingGeneration: number }) => {
      const scope = source.tasks.workScope;
      const admitted = planForSubmission(source.runs.require(runId), plan);
      if (scope === null || !admitted.allowed) return null;
      return scope.replay(runId, admitted.value, tasks, owner);
    },
    // #1240 — a Repo Factory PLAN that declares work units is accepted all or nothing: the PLAN, its tasks,
    // the cancel of the earlier tasks it names in `supersedesTaskIds` (#1239) and the approval commit in one
    // transaction, and any refusal rolls all of them back, so the PLAN and approval accepted before stay
    // current and nothing is cancelled. The PLAN is stored with its submission's sequence, so the artifact
    // store's content dedup never hands back an earlier PLAN: each accepted one is the latest.
    acceptWorkUnitsPlan: (
      runId: string,
      plan: Record<string, unknown>,
      tasks: Parameters<TaskGraph["submit"]>[1],
      declaration: WorkScopeDeclaration,
      owner: { sessionId: string; bindingGeneration: number },
    ) =>
      source.db.txDecision((): ReturnType<TaskGraph["submit"]> => {
        const scope = source.tasks.workScope;
        if (scope === null) return deny(ReasonCode.INTERNAL_ERROR, "work-unit tracking is not composed", { runId });
        const submission = (source.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM run_artifacts WHERE run_id = ? AND kind = 'PLAN'`, [runId])?.n ?? 0) + 1;
        const stored = port.submitPlan(runId, { ...plan, submission });
        if (!stored.allowed) return stored as Decision<never>;
        // A PLAN that supersedes earlier tasks adds the ones that replace them: the task graph refuses an
        // empty submission, so a units-only re-submit (tasks omitted) supersedes nothing.
        const supersedes = plan["supersedesTaskIds"] as string[] | undefined;
        const submitted = tasks.length === 0 && supersedes === undefined
          ? allow(ReasonCode.OK, [])
          : source.tasks.submit(runId, tasks, supersedes === undefined ? undefined : { planDigest: stored.value.digest, taskIds: supersedes });
        if (!submitted.allowed) return submitted;
        const approved = scope.approve(runId, stored.value.digest, declaration, tasks, submitted.value, owner);
        return approved.allowed ? submitted : (approved as Decision<never>);
      }),
    // CEO msg_2b439e5a — a STANDARD_WORK PLAN that names `supersedesTaskIds` is all or nothing: the PLAN
    // write, the cancel of exactly the named tasks ("superseded by PLAN <digest>") and the new tasks
    // commit in one transaction, and any refusal rolls every one of them back. A PLAN without the field
    // keeps the path below unchanged.
    submitSupersedingPlan: (runId: string, plan: Record<string, unknown>, tasks: Parameters<TaskGraph["submit"]>[1]) =>
      source.db.txDecision((): Decision<unknown> => {
        const stored = port.submitPlan(runId, plan);
        if (!stored.allowed) return stored;
        return source.tasks.submit(runId, tasks, { planDigest: stored.value.digest, taskIds: plan["supersedesTaskIds"] as string[] });
      }),
    isProjectlessBootstrapRun: (runId: string) => isProjectlessBootstrap(source.runs.require(runId)),
    isUnderContinuityHold: (runId: string) => (source.runs.get(runId)?.continuityHoldRoleKey ?? null) !== null,
    // PR #1114 BOOT-02 — a project-less bootstrap's re-plan is all or nothing: the PLAN write, the
    // supersession of the earlier PLAN's tasks, the one new task and its BOOTSTRAP_PLAN_TASKS binding
    // commit in one transaction, and any refusal rolls every one of them back. BOOT-01 — the graph is
    // one task with no dependency: the repository create that CEO CONFIRM settles from its receipt.
    submitBootstrapPlan: (runId: string, plan: Record<string, unknown>, tasks: Parameters<TaskGraph["submit"]>[1]) =>
      source.db.txDecision((): Decision<unknown> => {
        const stored = port.submitPlan(runId, plan);
        if (!stored.allowed) return stored;
        // ROUND1-ESCAPE-01 — the artifact store hands back an identical earlier PLAN without making it
        // current, so a re-plan to it would leave the newer PLAN current behind its tasks. It is refused
        // with both digests, and nothing is changed; re-submitting the current PLAN is accepted as before.
        const current = source.artifacts.latest(runId, ArtifactKind.PLAN)?.digest ?? null;
        if (current !== stored.value.digest) {
          return deny(
            ReasonCode.CONFLICT,
            "this PLAN is an earlier one the run already stored, not its current PLAN; change the PLAN and submit it again",
            { runId, refusal: "BOOTSTRAP_PLAN_RESUBMITTED_NOT_CURRENT", currentPlanDigest: current, resubmittedPlanDigest: stored.value.digest },
          );
        }
        if (tasks.length !== 1 || (tasks[0]!.dependsOn ?? []).length > 0) {
          return deny(
            ReasonCode.INVALID_ARGUMENT,
            "a project-less bootstrap PLAN carries exactly one task, with no dependency: the repository create its CEO CONFIRM settles",
            { runId, refusal: "BOOTSTRAP_PLAN_TASK_COUNT", tasks: tasks.length },
          );
        }
        return port.submitTasks(runId, tasks);
      }),
    ownerRoleKeyForRun: (runId: string) => source.runs.ownerRoleKeyFor(source.runs.require(runId)),
    acquireClaims: (input: Parameters<ClaimRegistry["acquire"]>[0]) => source.claims.acquire(input),
    advisoryOverlaps: (repositoryIdentity: string, runId: string, declaredPaths: readonly string[]) =>
      source.claims.advisoryOverlaps(repositoryIdentity, runId, declaredPaths),
    // #1414 — the owner's release keeps the claim on a branch the run's frozen candidate merges.
    releaseClaim: (claimId: string, runId: string) => source.claims.release(claimId, runId, { keepMergedBranch: true }),
    releaseRunClaims: (runId: string) => source.claims.releaseOwned(runId),
    // Worker start goes through the admission-bearing entry point: `startExecution` alone does
    // not ask capacity whether this allocation is permitted, which is what #55/#182 was about.
    startTaskExecution: (input: Parameters<TaskGraph["startWorkerExecution"]>[0]) =>
      source.tasks.startWorkerExecution(input),
    taskRunningWidth: (runId: string) => source.tasks.runningWidth(runId),
    // #512 — the runtime launches and owns a worker turn; the CTO names run, task and claim only.
    // #1240 — refused before the turn records a write target or makes a branch for an untracked unit.
    startWorkerTurn: async (input: WorkerTurnRequest) => {
      const tracked = await source.tasks.ensureWorkScopeTracked(input.runId, input.taskId);
      return tracked.allowed ? source.workerTurns.start(input) : (tracked as Decision<never>);
    },
    workerExecution: (executionId: string, runId: string) => source.workerTurns.describe(executionId, runId),
    executionIsRuntimeManaged: (executionId: string) => source.tasks.execution(executionId)?.runtimeManaged === true,
    // #1368 — the run owner's registration of a SUCCEEDED correction for a FAILED task, checked and audited.
    registerTaskCorrection: (input: TaskCorrectionInput) => source.tasks.registerCorrection(input),
    taskIsRuntimeManaged: (taskId: string) =>
      Boolean(source.db.get<{ n: number }>(
        `SELECT 1 AS n FROM task_executions WHERE task_id = ? AND runtime_managed = 1 LIMIT 1`,
        [taskId],
      )),
    // #512 — mints a task's first WORKER binding on a session the control plane constitutes.
    // #512 S-TB (CEO 0a16329c) — a STANDARD_WORK task's write target is recorded when its first worker
    // is provisioned: the control plane derives what the PLAN left out (never the prompt), writes it
    // into the task's spec, which contract_get answers, and returns it here. A target it cannot derive
    // is refused by name in `writeTargetRefused`; the worker stays staffed, and a claim has nothing to
    // take until the CTO escalates. Any other run kind is answered exactly as before.
    provisionWorker: async (request: WorkerProvisionRequest) => {
      // #1240 — no worker is staffed for a Repo Factory project's work GitHub does not track yet.
      const tracked = await source.tasks.ensureWorkScopeTracked(request.runId, request.taskId);
      if (!tracked.allowed) return tracked as Decision<never>;
      const provisioned = await source.workers.provision(request);
      if (!provisioned.allowed) return provisioned;
      const fence = () => {
        const fenced = request.fence();
        return fenced.allowed && fenced.value.bindingGeneration !== request.ownerBindingGeneration
          ? deny(ReasonCode.BINDING_GENERATION_STALE, "the run's owner generation changed while its worker was provisioned", { runId: request.runId })
          : fenced;
      };
      let target: Decision<unknown>;
      try {
        target = await writeTargets.ensure(request.runId, request.taskId, fence);
      } catch (error) {
        target = deny(ReasonCode.INTERNAL_ERROR, "the task's write target could not be recorded", {
          taskId: request.taskId,
          error: error instanceof Error ? error.message.slice(0, 300) : String(error),
        });
      }
      if (target.allowed && target.value === null) return provisioned;
      return allow(provisioned.reasonCode, target.allowed
        ? { ...provisioned.value, writeTarget: target.value }
        : {
            ...provisioned.value,
            writeTarget: null,
            writeTargetRefused: { reasonCode: target.reasonCode, message: target.message, evidence: target.evidence },
          });
    },
    recordTaskActivity: (executionId: string, runId: string) => source.tasks.recordActivity(executionId, runId),
    finishTaskExecution: (
      executionId: string,
      outcome: Parameters<TaskGraph["finishExecution"]>[1],
      runId: string,
    ) => source.tasks.finishExecution(executionId, outcome, runId),
    submitResult: (input: Parameters<CandidatePipeline["submitResult"]>[0]) => source.pipeline.submitResult(input),
    // #1344 B — read only: what a result_submit key's attempt answered, from durable state.
    resultSubmitReplay: (runId: string, idempotencyKey: string, requestFingerprint: string) =>
      source.pipeline.replaySubmission(runId, idempotencyKey, requestFingerprint),
    openEscalation: (input: Parameters<ProductionGate["openEscalation"]>[0]) => source.ceo.openEscalation(input),
    activePrimaryCto: (projectId: string) => source.bindings.activePrimaryCto(projectId),
    // The handoff a long conversation's CTO leaves for the fresh one that replaces it, stored by project under the state root.
    prepareSwitchover: (...args: Parameters<CtoLifecycle["prepareSwitchover"]>) => source.cto.prepareSwitchover(...args),
    handoffAuthority: (messageId: string) => {
      const message = source.outbox.get(messageId);
      return { roleKey: message?.roleKey ?? null, bindingGeneration: message?.bindingGeneration ?? null };
    },
    handoffKind: (handoffId: string) => source.db.get<{ kind: string }>(`SELECT kind FROM handoffs WHERE handoff_id = ?`, [handoffId])?.kind ?? null,
    acknowledgeBootstrap: (handoffId: string, sessionId: string, sessionIncarnation: string, receipt: BootstrapHandoffReceipt, replayOnly = false) =>
      source.db.txDecision(() => {
        // Cache validation may only re-ACK a settled package, never execute a new ACK.
        if (replayOnly && source.db.get<{ status: string }>("SELECT status FROM handoffs WHERE handoff_id = ?", [handoffId])?.status !== "ACKED") {
          return deny(ReasonCode.HANDOFF_ACK_REQUIRED, "cached ACK requires an acknowledged handoff");
        }
        return source.bootstrap.acknowledgeActivationHandoff(handoffId, sessionId, sessionIncarnation, receipt);
      }),
    acknowledgeCto: (handoffId: string, acknowledgement: HandoffAcknowledgement) =>
      source.cto.acknowledgeHandoff(handoffId, acknowledgement),
    reacknowledgeCto: (handoffId: string, acknowledgement: HandoffAcknowledgement) =>
      source.cto.reacknowledgeHandoff(handoffId, acknowledgement),
    // A read an operator asked for is a capacity *report*, not evidence that a worker
    // allocation was admitted — `startWorkerExecution` owns the WORKER_FANOUT trigger.
    refreshCapacity: () => source.capacity.refresh("DOCTOR_CAPACITY_REPORT"),
    capacity: () => source.capacity.all(),
    continuityMode: () => source.continuity.mode(),
    // The same stall findings the watchdog's own doctor would carry for this scope and target now (read-only).
    doctorRun: (scope?: DoctorScope, target?: string) =>
      source.doctor.run(scope, target, watchdogStallFindings(source.db, source.clock.nowIso(), scope ?? "system", target)),
  });
  CTO_MCP_PORTS.add(port);
  return port;
};

export type CtoMcpPort = ReturnType<typeof createCtoMcpPort>;

/**
 * The daemon supplies this only for an unbound recipient of a current normal handoff. The
 * sealed port still owns all lifecycle calls; this context merely narrows which registered
 * operation the transport-authenticated connection may reach.
 */
export interface CtoMcpAccess {
  pendingHandoffId?: string;

}

const assertCtoMcpPort = (port: CtoMcpPort): void => {
  if (!CTO_MCP_PORTS.has(port)) {
    throw new Error("createCtoServer requires a sealed CtoMcpPort from createCtoMcpPort");
  }
};

/** PRD §28.2 — CTO tools operate only as an authenticated, fenced session peer. */
export const assertCtoRunPeer = (
  port: CtoMcpPort,
  peer: AuthenticatedMcpPeer,
  runId: string,
): Decision<{ sessionId: string; bindingGeneration: number; roleKey: string }> => port.assertRunPeer(peer, runId);

/**
 * This scope deliberately receives only the port. Every registered handler closes over this
 * parameter, so even a future tool cannot reach a construction-time source by accident (#352).
 */
const createCtoServerFromPort = (
  port: CtoMcpPort,
  authenticate: McpPeerAuthenticator,
  access: CtoMcpAccess = {},
): McpServer => {
  const server = new McpServer({ name: "agent-control-plane-cto", version: "1.3.0" }, { instructions: frontierReviewPolicy() });
  const peerFor = (toolName: string): Decision<AuthenticatedMcpPeer> => {
    const peer = authenticateMcpPeer(authenticate);
    if (!peer.allowed) return peer;
    if (access.pendingHandoffId && toolName !== "handoff_ack") {
      return deny(
        ReasonCode.MCP_PEER_UNAUTHENTICATED,
        "an unbound handoff recipient may only acknowledge its pending handoff",
        { handoffId: access.pendingHandoffId, toolName },
      );
    }
    return peer;
  };
  const read = (
    toolName: string,
    execute: (peer: AuthenticatedMcpPeer) => Promise<ToolResult> | ToolResult,
  ) =>
    guarded(() => {
      const peer = peerFor(toolName);
      return peer.allowed ? execute(peer.value) : respond(peer);
    });

  server.registerTool(
    "doctor_run",
    { description: "Read-only doctor pass.", inputSchema: { scope: z.enum(["system", "project", "cto", "run", "session", "capacity", "github", "worktree"]).default("run"), target: z.string().optional() } },
    async (args) => read("doctor_run", async () => ok(await port.doctorRun(args.scope, args.target))),
  );
  return server;
};

/** PRD §28.2 — CTO tools operate only as an authenticated, fenced session peer. */
export const createCtoServer = (
  port: CtoMcpPort,
  authenticate: McpPeerAuthenticator,
  access: CtoMcpAccess = {},
): McpServer => {
  assertCtoMcpPort(port);
  return createCtoServerFromPort(port, authenticate, access);
};
