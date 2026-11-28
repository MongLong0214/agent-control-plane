import { frontierReviewPolicy } from "../review/frontier-simplify-policy.ts";
import { BOOTSTRAP_REVIEW_EVIDENCE_MAX_BYTES, collectBootstrapReviewEvidence, reviewEvidenceStageAccess, stageBootstrapReviewEvidence, type ReviewEvidenceStageInput } from "../bootstrap/bootstrap-review-evidence.ts";
import { stageStandardReviewEvidence, type StandardReviewEvidenceStageInput } from "../review/standard-review-evidence.ts";
import { collectBootstrapCeoDecisions } from "../bootstrap/bootstrap-ceo-decisions.ts";
import { BEFORE_CHANGE_MAX_PATHS } from "../bootstrap/commitlore-commit.ts";
import type { CommitLorePort } from "../bootstrap/commitlore-observation.ts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { dirname } from "node:path";
import { z } from "zod";

import { submittedPlanSchema, submittedTasksSchema } from "../bootstrap/plan-input-schema.ts";
import { readBootstrapPlanAttachment, resolveBootstrapPlanInput, bootstrapInputMutationAuthority, validateBootstrapPlanDigests, bootstrapPlanStageAccess, stageBootstrapPlan, type BootstrapPlanStageInput } from "../bootstrap/bootstrap-plan-artifact.ts";
import type { BootstrapActivation, BootstrapHandoffReceipt } from "../bootstrap/activation.ts";
import type { BootstrapApplications } from "../bootstrap/bootstrap-applications.ts";
import { bootstrapPlanGuide, isProjectlessBootstrap, planForSubmission } from "../bootstrap/bootstrap-plan.ts";
import type { CapacityMonitor } from "../capacity/capacity-monitor.ts";
import type { ProductionGate } from "../ceo/production-gate.ts";
import type { ClaimRegistry } from "../claims/claim-registry.ts";
import type { Clock } from "../core/clock.ts";
import { allow, deny, type Decision } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { parseVerificationCommand } from "../contracts/verification-command.ts";
import type { CtoLifecycle, HandoffAcknowledgement } from "../cto/cto-lifecycle.ts";
import { CTO_HANDOFF_MAX_BYTES, hostStoreFiles, writeHandoff } from "../cto/cto-conversation.ts";
import type { ArtifactStore } from "../db/artifacts.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import type { Doctor } from "../doctor/doctor.ts";
import { currentBindingOf } from "../domain/fixed-role-runtime.ts";
import { ArtifactKind, Role, RunKind, roleKeyFor } from "../domain/types.ts";
import type { Outbox } from "../outbox/outbox.ts";
import { ContractChangeRefusal, contractChangePlanForSubmission, isContractChangeRun } from "../registry/contract-change-plan.ts";
import { contractChangeRevertFactsOf, firstActivationFactsOf } from "../registry/manifest-activation-grants.ts";
import type { ProjectRegistry } from "../registry/project-registry.ts";
import type { BlindReviewGate } from "../review/blind-review.ts";
import type { CandidatePipeline } from "../run/candidate-pipeline.ts";
import type { RunEngine } from "../run/run-engine.ts";
import { type TaskCorrectionInput, type TaskGraph, taskAcceptanceDigest } from "../run/task-graph.ts";
import { TaskWriteTargets } from "../run/task-write-target.ts";
import type { WorkScopeDeclaration } from "../run/work-scope-tracking.ts";
import { WORKER_TURN_MAX_TIMEOUT_MS, type WorkerTurnRequest, type WorkerTurnRunner } from "../run/worker-turn.ts";
import type { WorkerProvisionRequest, WorkerStaffing } from "../run/worker-staffing.ts";
import type { BindingRegistry } from "../session/binding-registry.ts";
import type { SessionRegistry } from "../session/session-registry.ts";
import type { AttestingPeer, SessionAttestations } from "../session/session-attestations.ts";
import type { ContinuityKernel } from "../continuity/continuity-kernel.ts";
import { reportWithoutCapturedOutput } from "../verify/verification-engine.ts";
import type { VerificationReport } from "../verify/verification-engine.ts";
import {
  authenticateMcpPeer,
  createMcpMutationPort,
  guarded,
  ok,
  type AuthenticatedMcpPeer,
  type McpMutationRequest,
  type McpMutationSource,
  type McpPeerAuthenticator,
  progressNotifier,
  respond,
  type ToolResult,
} from "./shared.ts";
import { commitloreConstraintsForRun } from "./cto-commitlore-constraints.ts";

const mutation = { idempotencyKey: z.string().min(1) };
const runIdentity = { runId: z.string() };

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
    acknowledge: (messageId: string, sessionId: string, bindingGeneration: number, sessionIncarnation: string) =>
      source.outbox.acknowledge(messageId, sessionId, bindingGeneration, sessionIncarnation),
    // Read-only: the caller's own in-band rows, fenced by the incarnation its connection presented.
    pendingInBandDispatch: (sessionId: string, sessionIncarnation: string) =>
      source.outbox.pendingInBandFor(sessionId, sessionIncarnation),
    // Read-only: the roles this session holds Buzz (owner and peer) mail for, which it claims rather than lists.
    pendingHolderMessageRoles: (sessionId: string, sessionIncarnation: string) =>
      source.outbox.pendingHolderMessageRolesFor(sessionId, sessionIncarnation),
    // The same authority `run_ack` reaches for an in-band row, without a run.
    acknowledgeInBand: (messageId: string, sessionId: string, sessionIncarnation: string) =>
      source.outbox.acknowledgeInBand(messageId, sessionId, sessionIncarnation),
    // The connection authenticates as its own current session.
    attestSession: (peer: AttestingPeer) => source.sessionAttestations.attest(peer),
    contractForRun: (runId: string) => {
      const run = source.runs.require(runId);
      const manifest = run.pinnedManifestDigest ? source.projects.manifest(run.pinnedManifestDigest) : null;
      const plan = source.artifacts.latest(runId, ArtifactKind.PLAN);
      const input = run.kind === RunKind.PROJECT_BOOTSTRAP ? readBootstrapPlanAttachment(source, runId) : null;
      const contract = {
        run,
        ...(input?.allowed ? { bootstrapPlanDigest: input.value.digest } : {}),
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
    bootstrapInputMutationAuthority: (runId: string, result: boolean) => bootstrapInputMutationAuthority(source, runId, result),
    bootstrapPlanStageAuthority: (peer: AuthenticatedMcpPeer, input: BootstrapPlanStageInput) => {
      const checked = bootstrapPlanStageAccess(source, peer, input);
      return checked.allowed ? allow(ReasonCode.OK, { roleKey: checked.value.primary.roleKey,
        bindingGeneration: checked.value.primary.bindingGeneration }) : checked;
    },
    reviewEvidenceStageAuthority: (peer: AuthenticatedMcpPeer, input: ReviewEvidenceStageInput) => {
      const checked = reviewEvidenceStageAccess(source, peer, input);
      return checked.allowed ? allow(ReasonCode.OK, { roleKey: checked.value.roleKey, bindingGeneration: checked.value.bindingGeneration }) : checked;
    },
    stageBootstrapReviewEvidence: (peer: AuthenticatedMcpPeer, input: ReviewEvidenceStageInput) => stageBootstrapReviewEvidence(source, peer, input),
    // GAP 2 — a file input is read from the state root the daemon's database lives in, the root agentctl writes to.
    // #1421 — the bundle is held against the review's own sizing of the run's prompt (`privateEvidencePromptProbe`), measured before the transaction.
    stageStandardReviewEvidence: async (owner: { sessionId: string; bindingGeneration: number; roleKey: string }, input: StandardReviewEvidenceStageInput) =>
      stageStandardReviewEvidence(source, owner, input, dirname(source.config.databasePath), await source.review.privateEvidencePromptProbe(input.runId)),
    stageBootstrapPlan: (peer: AuthenticatedMcpPeer, input: BootstrapPlanStageInput) => stageBootstrapPlan(source, peer, input),
    bootstrapPlanForRun: (runId: string) => readBootstrapPlanAttachment(source, runId),
    resolvePlanInput: (runId: string, input: { bootstrapPlanDigest?: string; plan?: Record<string, unknown>; tasks?: z.infer<typeof submittedTasksSchema> }) =>
      resolveBootstrapPlanInput(source, runId, input),
    // #246 C2 — a project-less bootstrap run's PLAN carries its manifest in full, checked portable
    // and against the digest the PLAN names before anything is stored. #246 B2-a — so does a
    // CONTRACT_CHANGE run's, checked against the run's pinned manifest as well. Any other run's is
    // stored exactly as before.
    submitPlan: (runId: string, plan: Record<string, unknown>, bootstrapPlanDigest?: string): Decision<{ digest: string }> => {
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
      // The authority field is ACP-owned. Never retain a producer's claim, even with no CEO replies.
      if (isProjectlessBootstrap(run)) {
        delete admitted.value["reviewEvidence"];
        try {
          const evidence = collectBootstrapReviewEvidence(source, runId);
          if (evidence) admitted.value["reviewEvidence"] = evidence;
        } catch { return deny(ReasonCode.SNAPSHOT_DIGEST_MISMATCH, "attached review evidence cannot be frozen"); }
        delete admitted.value["authenticatedCeoDecisions"];
        const decisions = collectBootstrapCeoDecisions(source.db, runId);
        if (decisions.length > 0) admitted.value["authenticatedCeoDecisions"] = decisions;
      }
      const stored = isProjectlessBootstrap(run) && admitted.value["genesis"] !== undefined
        ? {...admitted.value,originatingContract:source.artifacts.latest<unknown>(runId,ArtifactKind.TASK_CONTRACT)?.content ?? null}
        : admitted.value;
      return allow(ReasonCode.OK, { digest: source.artifacts.put(runId, ArtifactKind.PLAN, bootstrapPlanDigest ? { ...stored, bootstrapPlanDigest } : stored).digest });
    },
    submitTasks: (runId: string, tasks: Parameters<TaskGraph["submit"]>[1]) => source.tasks.submit(runId, tasks),
    workScope: () => source.tasks.workScope,
    // #1240 review R6 — the PLAN as `acceptWorkUnitsPlan` would store it, its sequence aside, matched against
    // the run's current PLAN: an identical resend answers that PLAN's tasks and stores nothing.
    workUnitsReplay: (runId: string, plan: Record<string, unknown>, tasks: Parameters<TaskGraph["submit"]>[1], owner: { sessionId: string; bindingGeneration: number }, bootstrapPlanDigest?: string) => {
      const scope = source.tasks.workScope;
      const admitted = planForSubmission(source.runs.require(runId), plan);
      if (scope === null || !admitted.allowed) return null;
      return scope.replay(runId, bootstrapPlanDigest ? { ...admitted.value, bootstrapPlanDigest } : admitted.value, tasks, owner);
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
      bootstrapPlanDigest?: string,
    ) =>
      source.db.txDecision((): ReturnType<TaskGraph["submit"]> => {
        const scope = source.tasks.workScope;
        if (scope === null) return deny(ReasonCode.INTERNAL_ERROR, "work-unit tracking is not composed", { runId });
        const submission = (source.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM run_artifacts WHERE run_id = ? AND kind = 'PLAN'`, [runId])?.n ?? 0) + 1;
        const stored = port.submitPlan(runId, { ...plan, submission }, bootstrapPlanDigest);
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
    submitSupersedingPlan: (runId: string, plan: Record<string, unknown>, tasks: Parameters<TaskGraph["submit"]>[1], bootstrapPlanDigest?: string) =>
      source.db.txDecision((): Decision<unknown> => {
        const stored = port.submitPlan(runId, plan, bootstrapPlanDigest);
        if (!stored.allowed) return stored;
        return source.tasks.submit(runId, tasks, { planDigest: stored.value.digest, taskIds: plan["supersedesTaskIds"] as string[] });
      }),
    isProjectlessBootstrapRun: (runId: string) => isProjectlessBootstrap(source.runs.require(runId)),
    isUnderContinuityHold: (runId: string) => (source.runs.get(runId)?.continuityHoldRoleKey ?? null) !== null,
    // PR #1114 BOOT-02 — a project-less bootstrap's re-plan is all or nothing: the PLAN write, the
    // supersession of the earlier PLAN's tasks, the one new task and its BOOTSTRAP_PLAN_TASKS binding
    // commit in one transaction, and any refusal rolls every one of them back. BOOT-01 — the graph is
    // one task with no dependency: the repository create that CEO CONFIRM settles from its receipt.
    submitBootstrapPlan: (runId: string, plan: Record<string, unknown>, tasks: Parameters<TaskGraph["submit"]>[1], bootstrapPlanDigest?: string) =>
      source.db.txDecision((): Decision<unknown> => {
        const stored = port.submitPlan(runId, plan, bootstrapPlanDigest);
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
        const submitted = port.submitTasks(runId, tasks);
        return submitted.allowed && bootstrapPlanDigest
          ? allow(ReasonCode.OK, { digest: bootstrapPlanDigest, planDigest: current, tasks: submitted.value })
          : submitted;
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
    writeCtoHandoff: (peer: AuthenticatedMcpPeer, text: string): Decision<{ projectId: string; bytes: number; maxBytes: number }> => {
      if (!peer.sessionId || !peer.sessionIncarnation) return deny(ReasonCode.MCP_PEER_UNAUTHENTICATED, "CTO MCP peer is missing a session incarnation");
      const held = source.bindings.bySession(peer.sessionId)
        .filter((binding) => binding.status === "ACTIVE" && binding.roleKey.startsWith("PRIMARY_CTO:") &&
          (peer.binding === undefined || (binding.roleKey === peer.binding.roleKey && binding.bindingGeneration === peer.binding.bindingGeneration)));
      if (held.length !== 1) return deny(ReasonCode.MCP_PEER_UNAUTHENTICATED, "authenticated peer holds no single PRIMARY_CTO binding");
      const binding = held[0]!;
      const projectId = binding.roleKey.slice("PRIMARY_CTO:".length);
      const current = source.bindings.activePrimaryCto(projectId);
      if (!current || current.sessionId !== peer.sessionId || current.sessionIncarnation !== peer.sessionIncarnation || current.bindingGeneration !== binding.bindingGeneration) {
        return deny(ReasonCode.MCP_PEER_UNAUTHENTICATED, "authenticated peer is not this project's primary CTO", { projectId });
      }
      const conversation = source.db.get<{ target_locator: string }>(
        `SELECT tb.target_locator FROM actor_target_bindings tb JOIN assignments a ON a.actor_id = tb.target_actor_id
          WHERE a.role_key = ? AND a.status = 'ACTIVE' AND a.binding_generation = ?`, [binding.roleKey, binding.bindingGeneration])?.target_locator ?? binding.boundSessionId;
      const written = writeHandoff(hostStoreFiles, dirname(source.config.databasePath), { projectId, conversation, source: "cto", text, now: source.clock.nowIso() });
      if (!written.ok) return deny(ReasonCode.INVALID_ARGUMENT, written.reason, { maxBytes: CTO_HANDOFF_MAX_BYTES });
      return allow(ReasonCode.OK, { projectId, bytes: Buffer.byteLength(written.handoff.text, "utf8"), maxBytes: CTO_HANDOFF_MAX_BYTES });
    },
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
    doctorRun: (...args: Parameters<Doctor["run"]>) => source.doctor.run(...args),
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

interface SessionSecretPeer extends AuthenticatedMcpPeer {
  sessionSecret?: string;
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
  const write = (
    toolName: string,
    args: Record<string, unknown> & { idempotencyKey: string },
    execute: (peer: AuthenticatedMcpPeer, fingerprint: string) => Promise<ToolResult> | ToolResult,
    authority: (peer: AuthenticatedMcpPeer) => Decision<Record<string, unknown>> = () => allow(ReasonCode.OK, {}),
    answersInFlight = false,
    durableReplay?: McpMutationRequest["durableReplay"],
  ) => guarded(async () => {
    const peer = peerFor(toolName);
    return peer.allowed
      ? port.mutation.execute(peer.value, args.idempotencyKey, (fingerprint) => execute(peer.value, fingerprint), {
          toolName, arguments: args, authority: () => {
            const current = peerFor(toolName);
            return current.allowed ? authority(current.value) : current;
          },
          ...(answersInFlight ? { answersInFlight } : {}),
          ...(durableReplay === undefined ? {} : { durableReplay }),
        })
      : respond(peer);
  });
  const owner = (peer: AuthenticatedMcpPeer, runId: string): Decision<{ sessionId: string; bindingGeneration: number; roleKey: string }> =>
    assertCtoRunPeer(port, peer, runId);
  const writeOwned = (
    toolName: string,
    args: Record<string, unknown> & { idempotencyKey: string; runId: string },
    execute: (peer: AuthenticatedMcpPeer, owner: { sessionId: string; bindingGeneration: number; roleKey: string }, fingerprint: string) => Promise<ToolResult> | ToolResult,
    answersInFlight = false,
    durableReplay?: McpMutationRequest["durableReplay"],
  ) => {
    let current!: { sessionId: string; bindingGeneration: number; roleKey: string };
    return write(toolName, args, (peer, fingerprint) => execute(peer, current, fingerprint), peer => {
      const fenced = owner(peer, args.runId);
      if (fenced.allowed) {
        current = fenced.value;
        if (toolName === "plan_submit") {
          const digests = validateBootstrapPlanDigests({ bootstrapPlanDigest: args.bootstrapPlanDigest as string | undefined });
          if (!digests.allowed) return digests;
        }
        if (toolName === "plan_submit" || toolName === "result_submit") {
          const input = port.bootstrapInputMutationAuthority(args.runId, toolName === "result_submit");
          return input.allowed ? allow(ReasonCode.OK, { ...fenced.value, ...input.value }) : input;
        }
      }
      return fenced;
    }, answersInFlight, durableReplay);
  };
  const primary = (peer: AuthenticatedMcpPeer, projectId: string): Decision<Record<string, unknown>> => {
    if (!peer.sessionId || !peer.sessionIncarnation) return deny(ReasonCode.MCP_PEER_UNAUTHENTICATED, "CTO MCP peer is missing a session incarnation");
    const binding = port.activePrimaryCto(projectId);
    if (!binding || binding.sessionId !== peer.sessionId || binding.sessionIncarnation !== peer.sessionIncarnation
        || !port.sessionIsCurrent(peer.sessionId, peer.sessionIncarnation)) {
      return deny(ReasonCode.MCP_PEER_UNAUTHENTICATED, "authenticated peer is not this project's primary CTO", { projectId });
    }
    return allow(ReasonCode.OK, { roleKey: binding.roleKey, bindingGeneration: binding.bindingGeneration });
  };

  server.registerTool(
    "run_ack",
    { description: "Acknowledge a dispatched run and its fenced envelope.", inputSchema: { ...mutation, ...runIdentity, messageId: z.string() } },
    async (args) => writeOwned("run_ack", args, (peer, fenced) => {
      // The run fence passed, so the peer carries an incarnation; an in-band row is then settled by
      // the same authority `role_dispatch_ack` uses (`Outbox.acknowledge` routes it there).
      return respond(port.acknowledge(args.messageId, fenced.sessionId, fenced.bindingGeneration, peer.sessionIncarnation ?? ""));
    }),
  );
  server.registerTool(
    "role_dispatch_pending",
    {
      description:
        "The pending control-plane messages (dispatch, revision, resume review, escalation reply, drain, cancel, bootstrap handoff) addressed in band to this exact session at its active generation. Buzz messages (owner and peer) are not listed here: when one is waiting, `buzzMessages` names the roleKeys, and each is read with role_owner_message_claim (roleKey) and acknowledged with role_owner_message_complete (roleKey, messageId), which also stops it being delivered again. Acknowledge a HANDOFF_PACKAGE with handoff_ack; other messages use role_dispatch_ack (or run_ack, for a row that names a run this session owns). " +
        "A REVISION_REQUEST whose payload stage is review-unavailable is a notice, never a revision: its review did not judge the product, so change no PLAN, task or code for it, and take only its nextStep (RESUBMIT: one new result_submit once the attempt it names has answered, while unjudgedAttempts is below unjudgedAttemptLimit; ESCALATE: escalation_open for that run, no resubmit; DETERMINISTIC: the review was refused before any reviewer ran and will be refused again, so no unchanged resubmit: ask for smaller review evidence as the notice says, or escalation_open); then acknowledge it.",
      inputSchema: {},
    },
    async () => read("role_dispatch_pending", (peer) => {
      // The session is the authenticated connection's, never an argument: there is no input
      // through which one session could ask for another's rows. The incarnation is checked here
      // and again inside the read, which matches rows only to the current holder of their own
      // role generation down to that incarnation.
      if (!peer.sessionId || !peer.sessionIncarnation) {
        return respond(deny(ReasonCode.MCP_PEER_UNAUTHENTICATED, "CTO MCP peer is missing a session incarnation"));
      }
      if (!port.sessionIsCurrent(peer.sessionId, peer.sessionIncarnation)) {
        return respond(deny(ReasonCode.MCP_PEER_UNAUTHENTICATED, "CTO MCP session incarnation is not current", {
          sessionId: peer.sessionId,
        }));
      }
      const roleKeys = port.pendingHolderMessageRoles(peer.sessionId, peer.sessionIncarnation);
      // Buzz owner and peer messages are claimed by their holder, not listed here, so a wake for one
      // finds this list empty. Named only when there is mail, so the answer keeps its shape otherwise.
      return ok({
        messages: port.pendingInBandDispatch(peer.sessionId, peer.sessionIncarnation),
        ...(roleKeys.length === 0 ? {} : {
          buzzMessages: {
            roleKeys,
            read: "role_owner_message_claim",
            acknowledge: "role_owner_message_complete",
            reject: "role_owner_message_reject",
          },
        }),
      });
    }),
  );
  server.registerTool(
    "role_dispatch_ack",
    {
      description:
        "Acknowledge one message role_dispatch_pending listed for this session. Needs no run: a drain request carries none.",
      inputSchema: { messageId: z.string().min(1) },
    },
    // Authenticated exactly as role_dispatch_pending is. No idempotency key, like the role_owner_message
    // tools: the write is a compare-and-set on PENDING, so a retry is answered by the row's own state.
    async (args) => guarded(() => {
      const peer = peerFor("role_dispatch_ack");
      if (!peer.allowed) return respond(peer);
      const { sessionId, sessionIncarnation } = peer.value;
      if (!sessionId || !sessionIncarnation) {
        return respond(deny(ReasonCode.MCP_PEER_UNAUTHENTICATED, "CTO MCP peer is missing a session incarnation"));
      }
      if (!port.sessionIsCurrent(sessionId, sessionIncarnation)) {
        return respond(deny(ReasonCode.MCP_PEER_UNAUTHENTICATED, "CTO MCP session incarnation is not current", { sessionId }));
      }
      return respond(port.acknowledgeInBand(args.messageId, sessionId, sessionIncarnation));
    }),
  );
  server.registerTool(
    "session_attest",
    {
      description:
        "Confirm this connection authenticates with the session's current credential. No readiness challenge is required.",
      inputSchema: {},
    },
    // The session, incarnation and secret are the authenticated connection's, never arguments; the
    // registry verifies its current credential and incarnation.
    async () => guarded(() => {
      const peer = peerFor("session_attest");
      if (!peer.allowed) return respond(peer);
      const { sessionId, sessionIncarnation } = peer.value;
      const sessionSecret = (peer.value as SessionSecretPeer).sessionSecret;
      if (!sessionId || !sessionIncarnation || !sessionSecret) {
        return respond(deny(ReasonCode.MCP_PEER_UNAUTHENTICATED, "only a connection authenticated with a session credential can attest"));
      }
      return respond(port.attestSession({ sessionId, sessionIncarnation, sessionSecret }));
    }),
  );
  server.registerTool(
    "contract_get",
    {
      description:
        "The pinned task contract and verification contract for a run. With paths (repository-relative; repositoryIdentity too when the run has more than one repository), it also answers constraints: what CommitLore's records hold for those paths at the run's base, the section a worker turn gets before it edits them. Advisory: a path is never refused here.",
      inputSchema: {
        ...runIdentity,
        paths: z.array(z.string()).min(1).max(BEFORE_CHANGE_MAX_PATHS).optional(),
        repositoryIdentity: z.string().min(1).optional(),
      },
    },
    async (args) => read("contract_get", async (peer) => {
      const fenced = owner(peer, args.runId);
      if (!fenced.allowed) return respond(fenced);
      const contract = port.contractForRun(args.runId);
      if (args.paths === undefined) return ok(contract);
      const constraints = await port.constraintsForRun(args.runId, { paths: args.paths, repositoryIdentity: args.repositoryIdentity });
      return constraints.allowed ? ok({ ...contract, constraints: constraints.value }) : respond(constraints);
    }),
  );
  server.registerTool(
    "bootstrap_review_evidence_stage",
    { description: `Stage one immutable private review evidence bundle (files, path/sha256/origin/grade manifest and explicit missing items) within the ${BOOTSTRAP_REVIEW_EVIDENCE_MAX_BYTES / 1024} KiB UTF-8 staging limit. Current PRIMARY_CTO only. Binds this run, contract and current bootstrapPlanDigest; CEO must select this exact attachment/stager/digest. No verification or approval. No automatic summaries, split uploads or external file references.`,
      inputSchema: { ...mutation, ...runIdentity, contractDigest: z.string(), bootstrapPlanDigest: z.string(), evidenceBody: z.string(), expectedSha256: z.string() } },
    async args => write("bootstrap_review_evidence_stage", args, peer => respond(port.stageBootstrapReviewEvidence(peer, args)),
      peer => port.reviewEvidenceStageAuthority(peer, args)),
  );
  server.registerTool(
    "review_evidence_stage",
    { description: `Stage one immutable private review evidence bundle for a STANDARD_WORK or CONTRACT_CHANGE run you own (the same bundle format and ${BOOTSTRAP_REVIEW_EVIDENCE_MAX_BYTES / 1024} KiB UTF-8 limit as bootstrap_review_evidence_stage): only the minimal excerpts, their source identification and comparison ranges, digests and limits. Binds this run and its contract digest. Send the bundle as evidenceBody, or instead set evidenceFromFile: true to have ACP read <state root>/review-evidence/<runId>/<expectedSha256>, which \`agentctl review-evidence prepare <runId> <bundle-file>\` writes and answers expectedSha256 for; exactly one of the two, and no path is ever an argument. It is attributed data for the reviewer, never a contract change or an approval; the canonical CEO must select it with review_evidence_attach, and the next result_submit freezes it into the candidate's review.`,
      inputSchema: { ...mutation, ...runIdentity, contractDigest: z.string(), evidenceBody: z.string().optional(), evidenceFromFile: z.boolean().optional(), expectedSha256: z.string() } },
    async args => writeOwned("review_evidence_stage", args, async (_peer, current) => respond(await port.stageStandardReviewEvidence(current, args))),
  );
  server.registerTool(
    "bootstrap_plan_stage",
    {
      description: "Non-authoritative upload of bounded exact UTF-8 PLAN input for a project-less bootstrap run. The server derives stagedBy from the current PRIMARY_CTO roleKey. Candidates are immutable; each stager may have at most one unattached candidate per run. Different bytes may be staged as a replacement only with a current attachment and after all earlier candidates were CEO-attached. Identical bytes are idempotent. No run authority, approval, delivery, wake or submission. Returns digest and stagedBy for explicit CEO selection at attach.",
      inputSchema: { ...mutation, ...runIdentity, planBody: z.string(), expectedSha256: z.string(),
        contractDigest: z.string(), bootstrapOperationId: z.string().min(1), projectId: z.string().min(1), repositoryIdentity: z.string().min(1) },
    },
    async args => write("bootstrap_plan_stage", args, peer => respond(port.stageBootstrapPlan(peer, args)),
      peer => port.bootstrapPlanStageAuthority(peer, args)),
  );
  server.registerTool(
    "bootstrap_plan_get",
    { description: "Read this run's CEO-delivered bootstrap PLAN input and exact-byte digest.", inputSchema: runIdentity },
    async (args) => read("bootstrap_plan_get", (peer) => {
      const fenced = owner(peer, args.runId);
      return fenced.allowed ? respond(port.bootstrapPlanForRun(args.runId)) : respond(fenced);
    }),
  );
  server.registerTool(
    "plan_submit",
    {
      description: "Submit the lean plan and dynamic task graph. Before you cut it, contract_get with paths returns the CommitLore constraints (Warn, Limit, Ruled-out) for those paths at the run's base, and a path with [blocked] records will refuse its worker turn.",
      inputSchema: {
        ...mutation, ...runIdentity,
        bootstrapPlanDigest: z.string().optional(),
        plan: submittedPlanSchema.optional(),
        tasks: submittedTasksSchema.optional(),
      },
    },
    async (args) => writeOwned("plan_submit", args, async (_peer, fenced) => {
      // Continuity's hold pauses new work, and its release requires nothing of the run moved since the pause
      // (`RunEngine.releaseContinuityHold`): a PLAN or task graph accepted under it would keep the run held for
      // good (live run_7ae63b57). Refused before anything is read or written; resubmit once the run is ACTIVE.
      if (port.isUnderContinuityHold(args.runId)) {
        return respond(deny(ReasonCode.RUN_TRANSITION_ILLEGAL, "the run is paused under continuity's hold; plan_submit is accepted again once the hold is released and the run is ACTIVE", {
          runId: args.runId, refusal: "RUN_UNDER_CONTINUITY_HOLD",
        }));
      }
      const resolved = port.resolvePlanInput(args.runId, args);
      if (!resolved.allowed) return respond(resolved);
      const { plan, tasks, bootstrapPlanDigest } = resolved.value;
      if (port.isProjectlessBootstrapRun(args.runId)) return respond(port.submitBootstrapPlan(args.runId, plan, tasks, bootstrapPlanDigest));
      // #1240 — a Repo Factory project's PLAN declares its work units; refused before anything is stored.
      const scope = port.workScope();
      // An identical resend of the current work-unit PLAN is a no-op success with its tasks (review R6).
      const replayed = scope === null ? null : port.workUnitsReplay(args.runId, plan, tasks, fenced, bootstrapPlanDigest);
      if (scope !== null && replayed !== null) {
        const tracking = await scope.ensure(args.runId);
        return respond(allow(ReasonCode.OK, replayed, {
          replayed: true,
          githubTracking: tracking.allowed
            ? { tracked: true, scope: tracking.value as Record<string, unknown> }
            : { tracked: false, reasonCode: tracking.reasonCode, message: tracking.message, ...tracking.evidence },
        }));
      }
      const declared = scope === null ? allow(ReasonCode.OK, null) : scope.declare(args.runId, plan, tasks);
      if (!declared.allowed) return respond(declared);
      if (scope === null || declared.value === null) {
        if (tasks.length === 0) return respond(deny(ReasonCode.INVALID_ARGUMENT, "plan_submit requires plan and tasks, or bootstrapPlanDigest"));
        if (plan["supersedesTaskIds"] !== undefined) return respond(port.submitSupersedingPlan(args.runId, plan, tasks, bootstrapPlanDigest));
        const stored = port.submitPlan(args.runId, plan, bootstrapPlanDigest);
        if (!stored.allowed) return respond(stored);
        return respond(port.submitTasks(args.runId, tasks));
      }
      const submitted = port.acceptWorkUnitsPlan(args.runId, plan, tasks, declared.value, fenced, bootstrapPlanDigest);
      if (!submitted.allowed) return respond(submitted);
      // Accepted: the units are synchronized now. GitHub's answer does not undo the accepted PLAN; it is
      // reported beside it, and admission refuses each unit GitHub does not yet hold, naming it.
      const tracking = await scope.ensure(args.runId);
      return respond(allow(submitted.reasonCode, submitted.value, {
        ...submitted.evidence,
        githubTracking: tracking.allowed
          ? { tracked: true, scope: tracking.value as Record<string, unknown> }
          : { tracked: false, reasonCode: tracking.reasonCode, message: tracking.message, ...tracking.evidence },
      }));
    }),
  );
  server.registerTool(
    "resource_claim",
    { description: "Claim a branch, worktree and exact write paths.", inputSchema: { ...mutation, ...runIdentity, repositoryIdentity: z.string(), branch: z.string().nullable().optional(), worktreeId: z.string().nullable().optional(), declaredPaths: z.array(z.string()).default([]), ttlMs: z.number().int().positive().optional() } },
    async (args) => writeOwned("resource_claim", args, (peer, fenced) => {
      const roleKey = port.ownerRoleKeyForRun(args.runId);
      if (!roleKey) return respond(deny(ReasonCode.RUN_OWNER_NOT_PINNED, "run has no owner role key", {}));
      const acquired = port.acquireClaims({ runId: args.runId, ownerSessionId: fenced.sessionId, ownerBindingGeneration: fenced.bindingGeneration, ownerRoleKey: roleKey, repositoryIdentity: args.repositoryIdentity, branch: args.branch ?? null, worktreeId: args.worktreeId ?? null, declaredPaths: args.declaredPaths, ...(args.ttlMs === undefined ? {} : { ttlMs: args.ttlMs }) });
      if (!acquired.allowed) return respond(acquired);
      const advisory = port.advisoryOverlaps(args.repositoryIdentity, args.runId, args.declaredPaths);
      return respond(allow(advisory.length > 0 ? ReasonCode.SEMANTIC_CONFLICT_ADVISORY : ReasonCode.OK, { claims: acquired.value, advisoryOverlaps: advisory }));
    }),
  );
  server.registerTool(
    "resource_release",
    { description: "Release held claims.", inputSchema: { ...mutation, ...runIdentity, claimId: z.string().nullable().optional() } },
    async (args) => writeOwned("resource_release", args, () => {
      if (args.claimId) return respond(port.releaseClaim(args.claimId, args.runId));
      const released = port.releaseRunClaims(args.runId);
      return released.allowed ? ok({ released: released.value }) : respond(released);
    }),
  );
  server.registerTool(
    "task_receipt_submit",
    {
      description:
        "Open or close a task execution receipt. A started receipt runs under its worker session's own provider and model: omit them, or state the session's.",
      inputSchema: { ...mutation, ...runIdentity, taskId: z.string(), phase: z.enum(["started", "activity", "finished"]), executionId: z.string().nullable().optional(), provider: z.string().min(1).optional(), model: z.string().min(1).optional(), workerSessionId: z.string(), workerProcessId: z.number().int().nullable().optional(), repositoryId: z.string().nullable().optional(), worktreeId: z.string().nullable().optional(), status: z.enum(["SUCCEEDED", "FAILED", "ABANDONED", "TIMEOUT"]).optional(), failureClass: z.enum(["transient", "repairable", "contract", "security", "policy", "capacity", "infrastructure", "unknown_observed"]).optional(), resultDigest: z.string().nullable().optional() },
    },
    async (args) => writeOwned("task_receipt_submit", args, async (peer, fenced) => {
      // #512 — a runtime-managed execution's started and finished receipts are the control plane's.
      // The CTO may not open one for a task the runtime runs, nor close one with a status of its choosing.
      if (
        (args.phase === "started" &&
          (port.taskIsRuntimeManaged(args.taskId) || (args.executionId != null && port.executionIsRuntimeManaged(args.executionId)))) ||
        (args.phase === "finished" && args.executionId != null && port.executionIsRuntimeManaged(args.executionId))
      ) {
        return respond(deny(
          ReasonCode.COMPLETION_AUTHORITY_DENIED,
          "the control plane owns this runtime-managed execution's receipts; task_receipt_submit may not open or finish it",
          { taskId: args.taskId, executionId: args.executionId ?? null, phase: args.phase },
        ));
      }
      if (args.phase === "started") {
        return respond(
          await port.startTaskExecution({
            runId: args.runId,
            taskId: args.taskId,
            ownerBindingGeneration: fenced.bindingGeneration,
            workerSessionId: args.workerSessionId,
            workerProcessId: args.workerProcessId ?? null,
            provider: args.provider,
            model: args.model,
            repositoryId: args.repositoryId ?? null,
            worktreeId: args.worktreeId ?? null,
            concurrencyWidth: port.taskRunningWidth(args.runId) + 1,
          }),
        );
      }
      if (!args.executionId) return respond(deny(ReasonCode.INVALID_ARGUMENT, "activity and finish need an execution id", { phase: args.phase }));
      return args.phase === "activity"
        ? respond(port.recordTaskActivity(args.executionId, args.runId))
        : respond(port.finishTaskExecution(args.executionId, { status: args.status ?? "SUCCEEDED", resultDigest: args.resultDigest ?? null, failureClass: args.failureClass ?? null }, args.runId));
    }),
  );
  server.registerTool(
    "task_worker_run",
    {
      description:
        "Run one worker turn for a task: the control plane launches the task's WORKER session in the claimed worktree, verifies and commits its change, and owns the receipts. Returns the execution id at once; read it with task_execution_get. " +
        "A task whose PLAN writeTarget declares imports ([{path, size, sha256: 'sha256:<hex>'}], each path inside writeTarget.paths) first gets those files copied into the worktree: stage each one as <ACP state root>/imports/<runId>/<taskId>/<hex> (a directory only you can write). This declaration is the CTO PLAN's attestation authorizing those exact opaque, potentially active bytes; it binds their identity only: raw bytes are not shown to blind review, so their content is not reviewed, and structural parsing does not attest full format conformance, safety, passivity, non-executability or freedom from polyglots. Every byte is checked against the manifest before anything is written; a missing, mismatched or symlinked file, or a path outside the target, refuses the turn and writes nothing. A text file is reviewed as part of the diff (a task imports at most IMPORT_MAX_TEXT_BYTES of text). Binary manifest review is fail-closed to exact .png and .ttf paths/signatures whose bounded structural parse places every byte in a parsed structure or zero padding (field contents are not interpreted); unknown, mismatched, malformed, unsupported, and policy-refused top-level native/archive signatures are refused as defense in depth. The files are committed with the worker's change and the receipt binds the manifest.",
      inputSchema: {
        ...mutation,
        ...runIdentity,
        taskId: z.string().min(1),
        claimId: z.string().min(1),
        timeoutMs: z.number().int().positive().max(WORKER_TURN_MAX_TIMEOUT_MS).optional(),
      },
    },
    async (args) => writeOwned("task_worker_run", args, async (peer, fenced) => {
      return respond(await port.startWorkerTurn({
        runId: args.runId,
        taskId: args.taskId,
        claimId: args.claimId,
        ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
        ownerSessionId: fenced.sessionId,
        ownerBindingGeneration: fenced.bindingGeneration,
      }));
    }),
  );
  server.registerTool(
    "task_worker_provision",
    {
      description:
        "Staff a READY task of an ACTIVE run you own with its first worker: a fresh session the control plane constitutes, admits capacity for, and binds as the task's WORKER. Returns the worker session id to name in task_receipt_submit.",
      inputSchema: {
        ...mutation, ...runIdentity,
        taskId: z.string().min(1),
        // Required, never defaulted: the control plane does not choose a provider for the CTO.
        provider: z.string().min(1),
        model: z.string().min(1).optional(),
      },
    },
    async (args) => writeOwned("task_worker_provision", args, async (peer, fenced) => {
      return respond(await port.provisionWorker({
        runId: args.runId,
        taskId: args.taskId,
        provider: args.provider,
        model: args.model,
        ownerBindingGeneration: fenced.bindingGeneration,
        // The same fence, asked again after the capacity await and inside the bind transaction.
        fence: () => owner(peer, args.runId),
      }));
    }),
  );
  server.registerTool(
    "task_execution_get",
    {
      description:
        "Read one task execution of a run you own: its state, and either its success digest with the inputs it was computed from or its failure diagnostics.",
      inputSchema: { ...runIdentity, executionId: z.string().min(1) },
    },
    async (args) => read("task_execution_get", (peer) => {
      const fenced = owner(peer, args.runId);
      return fenced.allowed ? respond(port.workerExecution(args.executionId, args.runId)) : respond(fenced);
    }),
  );
  server.registerTool(
    "task_correction_register",
    {
      description:
        "Register that a SUCCEEDED correction task of a run you own replaces one FAILED or SUCCEEDED task of the same run and work unit, and meets its acceptance: name the correction as taskId and, in corrects, the replaced task's taskId and the acceptanceDigest contract_get answers for it. The correction's PLAN spec must name that task in correctionOf.taskId. " +
        "A FAILED task then stops counting as unfinished. A SUCCEEDED task is bound with its correction to both SUCCEEDED commit receipts, and at candidate freeze only the correction's commit is a task result; in a chain only its last correction is. Both tasks and their executions stay as they are, and result_submit still runs verification and blind review and the CEO still decides. " +
        "Refused for a task correcting itself, a cycle, a task another correction already replaces, a correction already registered for another task, another run or work unit, an acceptance that does not match, a task that is neither FAILED nor SUCCEEDED, a correction that is not SUCCEEDED, and for a SUCCEEDED task, either task with no commit receipt, the two in different repositories, or another task outside the chain that depends on or starts from a task the chain supersedes (CORRECTION_ORIGINAL_HAS_DEPENDENTS, which the freeze also refuses). The same relation again is answered as registered, with no second record.",
      inputSchema: {
        ...mutation,
        ...runIdentity,
        taskId: z.string().min(1),
        corrects: z.object({ taskId: z.string().min(1), acceptanceDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/) }).strict(),
      },
    },
    async (args) => writeOwned("task_correction_register", args, (_peer, fenced) =>
      respond(port.registerTaskCorrection({
        runId: args.runId,
        correctionTaskId: args.taskId,
        corrects: args.corrects,
        owner: { sessionId: fenced.sessionId, bindingGeneration: fenced.bindingGeneration },
      }))),
  );
  server.registerTool(
    "result_submit",
    { description: "Submit a candidate for automatic verification and blind review.", inputSchema: { ...mutation, ...runIdentity, resultSummary: z.string(), recommendation: z.string(), residualRisk: z.array(z.string()).default([]), runScopedCommands: z.array(z.record(z.unknown())).default([]) } },
    // A long review: each real step renews the submission's lease and, when the caller asked with a
    // progressToken, is a progress notice to it; a replay of its key while it runs is answered as in flight.
    async (args, extra) => writeOwned("result_submit", args, async (peer, fenced, fingerprint) => {
      const commands = args.runScopedCommands.map((command) => parseVerificationCommand(command));
      const onProgress = progressNotifier(extra);
      const outcome = await port.submitResult({ runId: args.runId, ownerSessionId: fenced.sessionId, ownerBindingGeneration: fenced.bindingGeneration, resultSummary: args.resultSummary, recommendation: args.recommendation, residualRisk: args.residualRisk, ...(commands.length === 0 ? {} : { runScopedCommands: commands }), ...(onProgress === undefined ? {} : { onProgress }),
        replayIdentity: { idempotencyKey: args.idempotencyKey, requestFingerprint: fingerprint } });
      // A failed verification reaches the CTO with its excerpts, not the whole capture the review reads. #1402 — a run
      // with private review evidence is answered with its projection (`privateEvidenceAnswer`): verification counts and
      // no report, so nothing to strip; it is answered as it is.
      return respond(outcome.allowed && outcome.value.stage === "VERIFICATION_FAILED"
        && (outcome.value as { report?: VerificationReport }).report !== undefined
        ? { ...outcome, value: { ...outcome.value, report: reportWithoutCapturedOutput(outcome.value.report) } } : outcome);
    }, true,
    // #1344 B — a replay whose response was never stored (its daemon ended first) is answered from what the key's
    // attempt recorded, after the same request and current owner authority passed; a stored response replays unchanged.
    (fingerprint, _reservationVerified, stored) => {
      if (stored !== undefined) return null;
      const replay = port.resultSubmitReplay(args.runId, args.idempotencyKey, fingerprint);
      return replay === null ? null : respond(replay);
    }),
  );
  server.registerTool(
    "escalation_open",
    { description: "Escalate a decision to the CEO.", inputSchema: { ...mutation, ...runIdentity, question: z.string(), options: z.array(z.string()).min(1), ctoRecommendation: z.string(), whyItMatters: z.string(), blocksCriticalPath: z.boolean() } },
    async (args) => writeOwned("escalation_open", args, (peer, fenced) => {
      return respond(port.openEscalation({ runId: args.runId, question: args.question, options: args.options, ctoRecommendation: args.ctoRecommendation, whyItMatters: args.whyItMatters, blocksCriticalPath: args.blocksCriticalPath, openedBySessionId: fenced.sessionId, openedAt: new Date().toISOString() }));
    }),
  );
  server.registerTool(
    "handoff_submit",
    { description: "Submit a structured CTO handoff.", inputSchema: { ...mutation, projectId: z.string(), handoff: z.object({ projectStatus: z.string(), activeManifestDigest: z.string().nullable(), recentDecisions: z.array(z.string()).default([]), openBlockers: z.array(z.string()).default([]), queuedWork: z.array(z.string()).default([]), repositoryFacts: z.array(z.object({ identity: z.string(), branch: z.string().nullable(), head: z.string().nullable() })).default([]), knownRisks: z.array(z.string()).default([]), recommendedNextAction: z.string() }) } },
    async (args) => write("handoff_submit", args,
      async () => respond(await port.prepareSwitchover(args.projectId, args.handoff)),
      peer => primary(peer, args.projectId)),
  );
  server.registerTool(
    "handoff_ack",
    {
      description: "Acknowledge a handoff as the authenticated incoming CTO.",
      inputSchema: {
        ...mutation,
        handoffId: z.string(),
        messageId: z.string().min(1),
        payloadDigest: z.string().min(1),
        bindingGeneration: z.number().int().positive(),
      },
    },
    async (args) => guarded(async () => {
      const authenticated = peerFor("handoff_ack");
      if (!authenticated.allowed) return respond(authenticated);
      const peer = authenticated.value;
      const acknowledge = (replayOnly = false): Decision<unknown> => {
        if (!peer.sessionId || !peer.sessionIncarnation) return deny(ReasonCode.MCP_PEER_UNAUTHENTICATED, "CTO MCP peer is missing a session incarnation");
        if (!port.sessionIsCurrent(peer.sessionId, peer.sessionIncarnation)) {
          return deny(ReasonCode.MCP_PEER_UNAUTHENTICATED, "CTO MCP session incarnation is not current");
        }
        if (access.pendingHandoffId && access.pendingHandoffId !== args.handoffId) {
          return deny(
            ReasonCode.HANDOFF_ACK_REQUIRED,
            "pending handoff recipient may acknowledge only its delivered handoff",
            { expected: access.pendingHandoffId, got: args.handoffId },
          );
        }
        const kind = port.handoffKind(args.handoffId);
        if (!kind) return deny(ReasonCode.NOT_FOUND, "unknown handoff", { handoffId: args.handoffId });
        if (kind === "BOOTSTRAP") return port.acknowledgeBootstrap(args.handoffId, peer.sessionId, peer.sessionIncarnation, {
          messageId: args.messageId, bindingGeneration: args.bindingGeneration, payloadDigest: args.payloadDigest,
        }, replayOnly);
        const sessionSecret = (peer as SessionSecretPeer).sessionSecret;
        if (!sessionSecret) {
          return deny(
            ReasonCode.MCP_PEER_UNAUTHENTICATED,
            "CTO MCP peer has no session credential for a normal handoff acknowledgement",
            { handoffId: args.handoffId },
          );
        }
        return (replayOnly ? port.reacknowledgeCto : port.acknowledgeCto)(args.handoffId, {
          sessionId: peer.sessionId,
          sessionIncarnation: peer.sessionIncarnation,
          sessionSecret,
          messageId: args.messageId,
          payloadDigest: args.payloadDigest,
          bindingGeneration: args.bindingGeneration,
        });
      };
      return port.mutation.execute(peer, args.idempotencyKey, () => respond(acknowledge()), {
        toolName: "handoff_ack", arguments: args,
        // Domain re-ACK validates the package's current role/generation, including switchover
        // recipients that were unbound at the first ACK. It must remain a replay-only check.
        authority: () => {
          const current = peerFor("handoff_ack");
          return current.allowed ? allow(ReasonCode.OK, port.handoffAuthority(args.messageId)) : current;
        },
        replayAuthority: () => {
          const decision = acknowledge(true);
          return decision.allowed ? decision : deny(ReasonCode.HANDOFF_ACK_REQUIRED,
            "cached ACK requires the same package, principal and current authority");
        },
      });
    }),
  );
  server.registerTool(
    "cto_handoff_write",
    {
      description:
        `Write the handoff for the fresh conversation that will replace this long one. At most ${CTO_HANDOFF_MAX_BYTES} bytes of plain text: what is in flight, ` +
        `what you decided and why, what to do first, what to watch for. It is stored for this project and becomes the new conversation's first prompt; calling it again replaces it. Current PRIMARY_CTO only.`,
      inputSchema: { text: z.string().min(1) },
    },
    async (args) => read("cto_handoff_write", (peer) => respond(port.writeCtoHandoff(peer, args.text))),
  );
  server.registerTool(
    "capacity_get",
    { description: "Normalized provider capacity.", inputSchema: { ...mutation, refresh: z.boolean().default(false) } },
    async (args) => write("capacity_get", args, async () => {
      if (args.refresh) await port.refreshCapacity();
      return ok({ providers: port.capacity(), continuityMode: port.continuityMode() });
    }, peer => peer.binding
      ? allow(ReasonCode.OK, { ...peer.binding })
      : deny(ReasonCode.MCP_PEER_UNAUTHENTICATED, "capacity_get requires current socket binding authority")),
  );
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
