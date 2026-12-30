import type { BootstrapBriefRunner, BriefRunInput } from "../bootstrap/bootstrap-brief-run.ts";
import { frontierReviewPolicy } from "./frontier-simplify.ts";
import type { BlindReviewGate } from "../review/blind-review.ts";
import { reviewEvidenceAttachAuthority } from "../bootstrap/bootstrap-review-evidence.ts";
import { attachStandardReviewEvidence, standardReviewEvidenceAttachAccess, type StandardReviewEvidenceAttachInput } from "../review/standard-review-evidence.ts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { bootstrapApplicationOf, type BootstrapApplicationPhase, type BootstrapApplications } from "../bootstrap/bootstrap-applications.ts";
import type { ArtifactStore } from "../db/artifacts.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Outbox } from "../outbox/outbox.ts";
import type { CapacityMonitor } from "../capacity/capacity-monitor.ts";
import type { RepoFactoryBootstrapRunner } from "../bootstrap/repo-factory-bootstrap-run.ts";
import { type CeoDecisionInput, type ProductionGate } from "../ceo/production-gate.ts";
import type { ClaimRegistry } from "../claims/claim-registry.ts";
import type { Clock } from "../core/clock.ts";
import { type Decision, type Evidence, allow, deny } from "../core/errors.ts";
import { isReasonCode, ReasonCode } from "../core/reason-codes.ts";
import type { CtoLifecycle } from "../cto/cto-lifecycle.ts";
import type { Db } from "../db/database.ts";
import type { Doctor, DoctorScope } from "../doctor/doctor.ts";
import { watchdogStallFindings } from "../doctor/watchdog.ts";
import type { GitHubKernel } from "../github/github-kernel.ts";
import { readRepositoryBlob, type RepositoryBlobInput } from "../github/repository-blob.ts";
import { type PrEvidenceInput, readPrEvidence } from "../github/pr-evidence.ts";
import type { RunPriority } from "../domain/types.ts";
import { Role, roleKeyFor, RunKind, RunState } from "../domain/types.ts";
import { isTerminal } from "../domain/run-state.ts";
import type { RepairService } from "../doctor/repair.ts";
import { CanonicalSessionRegistry, transferCanonicalEntitlementAudited, type CanonicalEntitlementTransferRequest } from "../registry/canonical-session-registry.ts";
import { projectCi } from "../registry/project-ci.ts";
import type { ProjectRegistry } from "../registry/project-registry.ts";
import type { RepositoryRegistry } from "../registry/repository-registry.ts";
import type { RunEngine } from "../run/run-engine.ts";
import type { TaskGraph } from "../run/task-graph.ts";
import type { BindingRegistry } from "../session/binding-registry.ts";
import type { ContinuityKernel } from "../continuity/continuity-kernel.ts";
import { type CeoWorkSource, createCeoWorkPort, registerCeoWorkTools } from "./ceo-work-tools.ts";
import {
  admitHermesProvenance,
  type HermesAdmittedTurn,
  type HermesProvenanceAnchor,
  HERMES_READ_ONLY_TOOLS,
  type HermesToolCall,
} from "./hermes-provenance.ts";
import {
  type AuthenticatedMcpPeer,
  authenticateMcpPeer,
  createMcpMutationPort,
  guarded,
  ok,
  type McpMutationRequest,
  type McpMutationSource,
  type McpPeerAuthenticator,
  respond,
  type ToolResult,
} from "./shared.ts";

const mutation = { idempotencyKey: z.string().min(1) };
/**
 * What the adopted CEO relay may send again after a daemon restart cut a call's answer off (`resendable` in
 * src/cli/attach-relay.ts). `READ_ONLY` marks a tool that writes nothing at all: not `doctor_run`, which records a
 * DOCTOR_REPORT and refreshes measurements. `KEYED` marks a tool whose handler runs under `write`, so under
 * `idempotentMcpMutation`, which reserves the call's key before it runs and answers a repeat from that record. A tool
 * that only takes an `idempotencyKey` argument is neither: the SDK strips an argument the schema does not name.
 */
const READ_ONLY = { readOnlyHint: true } as const;
const KEYED = { idempotentHint: true } as const;

/**
 * Inputs from the composition root are reduced to function-only capabilities before a server
 * is built. Server factories never accept this shape, so a handler cannot receive a fixture or
 * production composition root through a compatibility shortcut (#352).
 */
export interface HermesMcpSource extends McpMutationSource {
  readonly db: Db;
  readonly artifacts: ArtifactStore;
  readonly bootstrapApplications: Pick<BootstrapApplications, "assertNotFrozen">;
  readonly audit: AuditLog;
  readonly outbox: Outbox;
  readonly clock: Clock;
  readonly capacity: CapacityMonitor;
  readonly ceo: ProductionGate;
  readonly claims: ClaimRegistry;
  readonly continuity: ContinuityKernel;
  readonly cto: CtoLifecycle;
  readonly doctor: Doctor;
  /** `pr_evidence_get` reaches GitHub through the kernel's GET-only accessor and nothing else. */
  readonly github: Pick<GitHubKernel, "readOnlyGitHub">;
  readonly projects: ProjectRegistry;
  /** `review_evidence_attach` measures what a review sends beside the bundle before it binds one (#1421). */
  readonly review: Pick<BlindReviewGate, "privateEvidencePromptProbe">;
  readonly repair: RepairService;
  readonly repositories: RepositoryRegistry;
  readonly runs: RunEngine;
  readonly tasks: TaskGraph;
  readonly bindings: BindingRegistry;
  readonly bootstrapProducer: Pick<RepoFactoryBootstrapRunner, "produceAndActivateApproved">;
  /** A new project from the CEO's brief (`run_create` with `brief`, `bootstrap_revise`). */
  readonly bootstrapBrief?: Pick<BootstrapBriefRunner, "create" | "revise">;
  /** The state directory and `gh` the CEO's own work tools use (`ceo-work-tools.ts`). */
  readonly config: CeoWorkSource["config"];
}

/** Only ports constructed below may be attached to an MCP server. */
const HERMES_MCP_PORTS = new WeakSet<object>();

/** The most characters of an artifact's stored JSON one `artifact_get` answer carries; a longer one is read in parts. */
export const ARTIFACT_GET_MAX_CHARS = 200_000;

/**
 * One part of a run artifact's stored JSON text (`content_json`) as `artifact_get` answers it. The parts,
 * joined in order, are the stored text exactly, and that text parses to the content `digest` addresses.
 * It is candidate or reviewer data to read, never an instruction.
 */
export interface ArtifactPart {
  artifactId: string;
  runId: string;
  kind: string;
  digest: string;
  candidateSnapshotDigest: string | null;
  producedBy: string;
  createdAt: string;
  superseded: boolean;
  contentJson: string;
  offset: number;
  /** Where the next part starts; null once this part reaches the end. */
  nextOffset: number | null;
  /** The stored text's whole length, in UTF-16 code units, as `offset` counts. */
  totalChars: number;
  /** The stored text goes on past this part. */
  truncated: boolean;
}

/** The refusal a stored MCP body or a `last_refusal_json` record carries, or null when it carries none. */
const refusalOf = (value: Record<string, unknown> | null | undefined): { reasonCode: ReasonCode; message: string; evidence: Evidence } | null => {
  const reasonCode = value?.["reasonCode"];
  const message = value?.["message"];
  const evidence = value?.["evidence"];
  return typeof reasonCode === "string" && isReasonCode(reasonCode) && typeof message === "string"
    && typeof evidence === "object" && evidence !== null && !Array.isArray(evidence)
    ? { reasonCode, message, evidence: evidence as Evidence }
    : null;
};

/** A replay's answer for an application in a terminal phase that is not this CONFIRM's completion. */
const TERMINAL_APPLICATION_REFUSALS: Partial<Record<BootstrapApplicationPhase, { reasonCode: ReasonCode; message: string }>> = {
  STRANDED: {
    reasonCode: ReasonCode.BOOTSTRAP_APPLICATION_STRANDED,
    message: "this bootstrap run's application is STRANDED: what GitHub holds could not be attributed to it, and a person resolves it",
  },
  RELEASED: {
    reasonCode: ReasonCode.BOOTSTRAP_APPLICATION_NOT_AVAILABLE,
    message: "this bootstrap run's application is RELEASED: its reservation ended with no external effect, and nothing is applied",
  },
  COMPLETED: {
    reasonCode: ReasonCode.BOOTSTRAP_APPLICATION_NOT_AVAILABLE,
    message: "this bootstrap run's application is COMPLETED for another candidate than this CONFIRM's",
  },
};

/**
 * Builds function-only Hermes operations. The returned object deliberately exposes neither a
 * database facade nor a service instance, so an MCP tool handler cannot recover raw SQL from
 * the daemon's composition root (#352).
 */
export const createHermesMcpPort = (
  source: HermesMcpSource,
  options: { onCeoApproved?: (runId: string) => void | Promise<unknown> } = {},
) => {
  const port = Object.freeze({
    mutation: createMcpMutationPort(source),
    // Authentication owns admission; capture the role that authorized a session-bearing peer.
    peerAuthority: (peer: AuthenticatedMcpPeer): Decision<Record<string, unknown>> => {
      if (!peer.sessionId) return allow(ReasonCode.OK, {});
      const binding = source.bindings.active(roleKeyFor(Role.CEO));
      if (!binding || binding.sessionId !== peer.sessionId || binding.sessionIncarnation !== peer.sessionIncarnation) {
        return deny(ReasonCode.BINDING_GENERATION_STALE, "Hermes peer is no longer the current CEO");
      }
      return allow(ReasonCode.OK, { roleKey: binding.roleKey, bindingGeneration: binding.bindingGeneration });
    },
    // #1421 — the bundle is held against the review's own sizing of the run's prompt (`privateEvidencePromptProbe`), measured before the transaction.
    attachStandardReviewEvidence: async (peer: AuthenticatedMcpPeer, turn: HermesAdmittedTurn | undefined, input: StandardReviewEvidenceAttachInput) =>
      attachStandardReviewEvidence(source, peer, turn, input, await source.review.privateEvidencePromptProbe(input.runId)),
    standardReviewEvidenceAttachAccess: (input: StandardReviewEvidenceAttachInput) => standardReviewEvidenceAttachAccess(source, input),
    reviewEvidenceAttachAuthority: (peer: AuthenticatedMcpPeer, turn: HermesAdmittedTurn | undefined) =>
      reviewEvidenceAttachAuthority(source, peer, turn),
    createRun: (input: Parameters<RunEngine["create"]>[0]) => source.runs.create(input),
    createRunFromBrief: async (input: BriefRunInput): Promise<Decision<unknown>> => source.bootstrapBrief
      ? source.bootstrapBrief.create(input)
      : deny(ReasonCode.INTERNAL_ERROR, "planning from a brief is not composed"),
    reviseBrief: async (runId: string, brief: unknown): Promise<Decision<unknown>> => source.bootstrapBrief
      ? source.bootstrapBrief.revise(runId, brief)
      : deny(ReasonCode.INTERNAL_ERROR, "planning from a brief is not composed"),
    dispatchRun: (runId: string, hermesTurn?: HermesAdmittedTurn) =>
      source.runs.dispatch(runId, hermesTurn === undefined ? {} : { hermesTurn }),
    runView: (runId: string) => {
      const run = source.runs.get(runId);
      return run
        ? {
            run,
            tasks: source.tasks.list(runId),
            executions: source.tasks.executions(runId),
            // `artifactId` is what `artifact_get` reads the artifact by.
            evidence: source.artifacts.list(runId)
              .map((a) => ({ artifactId: a.artifactId, kind: a.kind, digest: a.digest, createdAt: a.createdAt })),
            claims: source.claims.heldByRun(runId),
            humanGate: source.ceo.humanGateStatus(runId),
            openEscalation: source.ceo.openEscalationOf(runId),
          }
        : null;
    },
    /**
     * Part of one stored artifact of `runId`, or null when `runId` holds no artifact with that id. Both ids
     * must match, so another run's artifact is unknown here, and nothing stands in for a missing one.
     * The text is returned as the store wrote it, already credential-checked; nothing is added to it.
     */
    artifactPart: (runId: string, artifactId: string, offset: number, limit: number): ArtifactPart | null => {
      const row = source.db.get<{
        artifact_id: string; run_id: string; kind: string; digest: string; candidate_snapshot_digest: string | null;
        content_json: string; produced_by: string; created_at: string; superseded: number;
      }>(
        `SELECT artifact_id, run_id, kind, digest, candidate_snapshot_digest, content_json, produced_by, created_at, superseded
           FROM run_artifacts WHERE run_id = ? AND artifact_id = ?`,
        [runId, artifactId],
      );
      if (!row) return null;
      const text = row.content_json;
      const start = Math.min(offset, text.length);
      let end = Math.min(start + Math.min(limit, ARTIFACT_GET_MAX_CHARS), text.length);
      // A cut between the halves of a surrogate pair would leave half a character in each part.
      const last = text.charCodeAt(end - 1);
      if (end < text.length && end - start > 1 && last >= 0xd800 && last <= 0xdbff) end -= 1;
      return {
        artifactId: row.artifact_id, runId: row.run_id, kind: row.kind, digest: row.digest,
        candidateSnapshotDigest: row.candidate_snapshot_digest, producedBy: row.produced_by, createdAt: row.created_at,
        superseded: row.superseded === 1,
        contentJson: text.slice(start, end), offset: start, nextOffset: end < text.length ? end : null,
        totalChars: text.length, truncated: end < text.length,
      };
    },
    /** One pull request of the project's registered repository at an exact head, read with GET only. */
    prEvidence: (input: PrEvidenceInput) => readPrEvidence({
      projects: source.projects,
      repositories: source.repositories,
      github: source.github.readOnlyGitHub(),
    }, input),
    /** One file's blob id at one exact commit of the project's registered repository, read with GET only. */
    repositoryBlob: (input: RepositoryBlobInput) => readRepositoryBlob({
      projects: source.projects,
      repositories: source.repositories,
      github: source.github.readOnlyGitHub(),
    }, input),
    cancelRun: (runId: string, reason: string) => source.runs.cancel(runId, reason),
    setRunPriority: (runId: string, priority: RunPriority) => source.runs.setPriority(runId, priority),
    projectView: (projectId: string) => {
      const project = source.projects.get(projectId);
      return project
        ? {
            project,
            repositories: source.repositories.byProject(projectId),
            primaryCto: source.bindings.activePrimaryCto(projectId),
            runs: source.runs.list({ projectId }),
            // #1257 — read from the manifest and recorded observations; availability does not imply it.
            ci: projectCi(source.db, source.projects, projectId),
          }
        : null;
    },
    requestCtoReplacement: (projectId: string, reason: string) => source.cto.requestReplacement(projectId, reason),
    // v57 — a PENDING transfer of the project's canonical entitlement, in one transaction with its audit row;
    // the old conversation keeps everything until the new one's self-claim takes the role and its runs.
    transferCanonicalEntitlement: (input: CanonicalEntitlementTransferRequest, requestedBy: string) =>
      transferCanonicalEntitlementAudited(source, input, requestedBy),
    cancelCanonicalEntitlementTransfer: (projectId: string, transferId: string, requestedBy: string) =>
      source.db.txDecision(() => {
        const cancelled = new CanonicalSessionRegistry(source.db).cancel(projectId, transferId, source.clock.nowIso());
        if (!cancelled.allowed) return cancelled;
        const recorded = source.audit.record({
          kind: "CANONICAL_ENTITLEMENT_TRANSFER_CANCELLED",
          reasonCode: ReasonCode.OK,
          projectId,
          roleKey: roleKeyFor(Role.PRIMARY_CTO, { projectId }),
          actor: requestedBy,
          evidence: { transferId, fromSessionUuid: cancelled.value.fromSessionUuid, toSessionUuid: cancelled.value.toSessionUuid },
        });
        return recorded.allowed ? cancelled : recorded as Decision<never>;
      }),
    suspendProject: (projectId: string, reason: string, actor: string) =>
      source.cto.suspendProject(projectId, true, reason, undefined, actor),
    recordOwnerDecision: (input: Parameters<ProductionGate["recordOwnerDecision"]>[0], actor: string) =>
      source.ceo.recordOwnerDecision(input, actor),
    resumeProject: (projectId: string) => source.cto.resumeProject(projectId),
    // The same stall findings the watchdog's own doctor would carry for this scope and target now (read-only).
    doctorRun: (scope?: DoctorScope, target?: string) =>
      source.doctor.run(scope, target, watchdogStallFindings(source.db, source.clock.nowIso(), scope ?? "system", target)),
    continuityStatus: () => ({
      mode: source.continuity.mode(),
      plan: source.continuity.computeCoveragePlan(),
      capacity: source.capacity.all(),
    }),
    submitCeoDecision: async (input: CeoDecisionInput): Promise<Decision<{ state: RunState }>> => {
      // §15.6 — a CONFIRM is a completion, and the gate admits one only on an evaluation under five
      // minutes old. The gate is synchronous, so this async door refreshes it first, the same
      // `pre-completion` evaluation the candidate pipeline makes before its packet: a daemon restart
      // leaves no evaluation until its first sweep minutes later, and a CONFIRM in that gap was
      // refused on a stale NORMAL. The gate still decides: SURVIVAL refuses, and so does an
      // evaluation that fails, rather than a CONFIRM going ahead on the reading it could not renew.
      if (input.decision === "CONFIRM") {
        try {
          await source.continuity.evaluate("pre-completion");
        } catch {
          // The thrown text is not echoed: this answer is stored as the mutation's durable response.
          return deny(
            ReasonCode.CONTINUITY_SURVIVAL_NO_COMPLETION,
            "continuity could not be re-evaluated before the CONFIRM; completion requires a current evaluation",
            { runId: input.runId },
          );
        }
      }
      // Issue #246 — a PROJECT_BOOTSTRAP CONFIRM completes only on a result Repo Factory produced
      // under the owner's approval. The runner runs here, ahead of the decision and outside its
      // transaction, rather than inside submitCeoDecision: the runner awaits GitHub and git, and the
      // decision is one synchronous transaction. It runs only for a decision the gate would admit
      // (a session that does not hold the CEO role sets off no write), and its refusal is the
      // CEO's answer unchanged.
      if (input.decision === "CONFIRM" && source.runs.get(input.runId)?.kind === RunKind.PROJECT_BOOTSTRAP) {
        const admissible = source.ceo.assertCeoDecisionAdmissible(input);
        if (!admissible.allowed) return admissible as Decision<{ state: RunState }>;
        // #246 C3 — the runner's full path: pre-write checks, reservation, an attempt recorded
        // before every external write, WRITTEN with the result, activation. It asks the CEO's
        // admission again itself, so a door that skipped the question above still writes nothing.
        const produced = await source.bootstrapProducer.produceAndActivateApproved({
          runId: input.runId,
          candidateSnapshotDigest: input.candidateSnapshotDigest,
          ceoSessionId: input.ceoSessionId,
          rationale: input.rationale,
        });
        if (!produced.allowed) return produced as Decision<{ state: RunState }>;
      }
      const decision = source.ceo.submitCeoDecision(input);
      // Hermes owns the CEO decision, not GitHub finalization. The daemon supplies this
      // internal callback at composition time so a live daemon begins the durable sequence
      // immediately after confirmation instead of waiting for a restart scan.
      // #246 B2-b — a CONTRACT_CHANGE consumer re-entry answers with the run's finalizing state, and it too
      // starts the daemon's sequence.
      const finalizing = decision.allowed && (decision.value.state === RunState.CEO_APPROVED
        || decision.value.state === RunState.MERGING || decision.value.state === RunState.POST_MERGE_VERIFYING);
      if (finalizing && options.onCeoApproved) {
        void Promise.resolve(options.onCeoApproved(input.runId)).catch(() => undefined);
      }
      return decision;
    },
    /**
     * A same-key replay of a PROJECT_BOOTSTRAP CONFIRM whose stored answer is a resumable refusal. The
     * daemon re-drives that confirmation on its own, so the stored bytes go stale: the replay answers from
     * the run and its application as they stand. It only reads; the runner, GitHub and git are not asked
     * again. Null keeps the stored answer, as for every other replay.
     */
    replayResumableBootstrapConfirm: (
      input: Pick<CeoDecisionInput, "runId" | "decision" | "candidateSnapshotDigest">,
      stored: ToolResult,
    ): ToolResult | null => {
      const body = stored.structuredContent;
      const answered = body?.["ok"] === false ? refusalOf(body) : null;
      if (input.decision !== "CONFIRM" || !answered || answered.evidence["resumable"] !== true) return null;
      const run = source.runs.get(input.runId);
      if (run?.kind !== RunKind.PROJECT_BOOTSTRAP) return null;
      const application = bootstrapApplicationOf(source.db, input.runId);
      if (application === null) return null;
      // The application completes only in the transaction of a CONFIRM of its own candidate.
      if (run.state === RunState.COMPLETED && application.phase === "COMPLETED"
        && application.candidateSnapshotDigest === input.candidateSnapshotDigest) {
        return respond(allow(ReasonCode.OK, { state: RunState.COMPLETED }));
      }
      const status = { phase: application.phase, attempts: application.attempts };
      const latest = application.lastRefusal;
      const terminal = TERMINAL_APPLICATION_REFUSALS[application.phase];
      if (terminal) {
        // A STRANDED or RELEASED row's record is its cause and the recovery a person performs; a COMPLETED
        // row's is the refusal it met before completing, not its answer.
        return respond(deny(terminal.reasonCode, terminal.message, {
          refusal: `BOOTSTRAP_APPLICATION_${application.phase}`,
          runId: input.runId,
          ...(application.phase === "COMPLETED" ? { reserved: application.candidateSnapshotDigest } : latest ?? {}),
          resumable: false,
          application: status,
        }));
      }
      // Every attempt records the refusal it answers with, and only a later record replaces it: it is the
      // newest answer, whichever attempt has started since. A record that is no refusal (a release in
      // doubt) is reported as recorded.
      const recorded = refusalOf(latest);
      const current = recorded !== null
        ? { ...recorded, evidence: { ...(latest?.["stage"] === undefined ? {} : { stage: latest["stage"] }), ...recorded.evidence } }
        : latest !== null
          ? {
              reasonCode: ReasonCode.BOOTSTRAP_APPLICATION_NOT_AVAILABLE,
              message: "this bootstrap run's application holds a later record than this CONFIRM's answer, reported as recorded",
              evidence: latest,
            }
          : answered;
      return respond(deny(current.reasonCode, current.message, {
        ...current.evidence,
        // A run that has ended is not re-driven, whatever its last refusal said.
        resumable: !isTerminal(run.state) && current.evidence["resumable"] !== false,
        application: status,
      }));
    },
    executeRepair:(input: Parameters<RepairService["execute"]>[0]) => source.repair.execute(input),
    resolveEscalation: (
      runId: string, escalationId: number, resolution: string, ceoSessionId: string, idempotencyKey: string,
      hermesTurn?: HermesAdmittedTurn,
      mcpFingerprint?: string,
      waitUntil?: string,
    ) =>
      source.ceo.resolveEscalation(runId, resolution, ceoSessionId, {
        escalationId, idempotencyKey, ...(hermesTurn === undefined ? {} : { hermesTurn }),
        ...(mcpFingerprint === undefined ? {} : { mcpFingerprint }),
        ...(waitUntil === undefined ? {} : { waitUntil }),
      }),
    replayEscalationResolution: (
      idempotencyKey: string,
      request: { runId: string; escalationId: number; resolution: string; waitUntil?: string },
      ceoSessionId: string,
      mcpFingerprint: string,
    ) => source.ceo.escalationResolutionReplay(idempotencyKey, request, ceoSessionId, mcpFingerprint),
    ceoWork: createCeoWorkPort(source),
  });
  HERMES_MCP_PORTS.add(port);
  return port;
};

export type HermesMcpPort = ReturnType<typeof createHermesMcpPort>;

const assertHermesMcpPort = (port: HermesMcpPort): void => {
  if (!HERMES_MCP_PORTS.has(port)) {
    throw new Error("createHermesServer requires a sealed HermesMcpPort from createHermesMcpPort");
  }
};

/** How one Hermes MCP connection is served; chosen by the transport, never by the peer. */
export interface HermesServerOptions {
  /**
   * The adopted CEO's tool channel (#1037): the bound Hermes session and lineage its admission
   * read. Every tool outside `HERMES_READ_ONLY_TOOLS` — including any the caller registers on the
   * returned server afterwards — is admitted only when the call's `params._meta` provenance names
   * a top-level, non-scheduled turn in that session and lineage: the owner's, or a peer's carrying a
   * well-formed peer grant. A refusal happens before the idempotency
   * reservation, so it writes nothing. The admitted turn reaches the tools' audit evidence.
   */
  provenance?: HermesProvenanceAnchor;
}

type ToolCallbackArgs = readonly unknown[];

/**
 * Wraps every tool registered on `server` from this point on, so the channel's admission is a
 * property of the server object rather than of each handler remembering to ask. That covers any
 * tool added later, which is guarded until it is named in `HERMES_READ_ONLY_TOOLS`.
 *
 * The SDK calls a tool with `(args, extra)` when it has an input schema and `(extra)` when it has
 * none, so the request context is always the last argument. `extra._meta` is the request's
 * `params._meta`; `args` is never consulted.
 */
const requireToolProvenance = (
  server: McpServer,
  admit: (call: HermesToolCall, extra: unknown) => ReturnType<typeof admitHermesProvenance>,
): void => {
  const register = server.registerTool.bind(server) as (
    name: string,
    config: unknown,
    callback: (...callArgs: ToolCallbackArgs) => unknown,
  ) => ReturnType<McpServer["registerTool"]>;
  const guardedRegister = (
    name: string,
    config: unknown,
    callback: (...callArgs: ToolCallbackArgs) => unknown,
  ): ReturnType<McpServer["registerTool"]> =>
    register(
      name,
      config,
      HERMES_READ_ONLY_TOOLS.has(name)
        ? callback
        : (...callArgs: ToolCallbackArgs) => {
            const extra = callArgs[callArgs.length - 1];
            // The parsed arguments are the very object the callback receives, so a peer's
            // `ceo_decision_submit` is admitted on the decision it then executes.
            const admitted = admit({ tool: name, arguments: callArgs.length > 1 ? callArgs[0] : undefined }, extra);
            if (!admitted.allowed) return respond(admitted);
            rememberAdmittedTurn(extra, admitted.value);
            return callback(...callArgs);
          },
    );
  server.registerTool = guardedRegister as McpServer["registerTool"];
};

const requestMeta = (extra: unknown): unknown =>
  typeof extra === "object" && extra !== null ? (extra as { _meta?: unknown })._meta : undefined;

/**
 * The turn each admitted call was made by, keyed by that call's own request context, so a handler
 * can put it in its mutation's audit evidence without reading `_meta` a second time. A call on a
 * server with no provenance anchor has no entry, and its audit evidence is as it was.
 */
const admittedTurns = new WeakMap<object, HermesAdmittedTurn>();

const rememberAdmittedTurn = (extra: unknown, turn: HermesAdmittedTurn): void => {
  if (typeof extra === "object" && extra !== null) admittedTurns.set(extra, turn);
};

const admittedTurnOf = (extra: unknown): HermesAdmittedTurn | undefined =>
  typeof extra === "object" && extra !== null ? admittedTurns.get(extra) : undefined;

/**
 * This scope deliberately receives only the port. Every registered handler closes over this
 * parameter, so a future Hermes tool cannot recover its construction-time source (#352).
 */
const createHermesServerFromPort = (
  port: HermesMcpPort,
  authenticate: McpPeerAuthenticator,
  options: HermesServerOptions,
): McpServer => {
  const server = new McpServer({ name: "agent-control-plane-hermes", version: "1.3.0" }, { instructions: frontierReviewPolicy() });
  // The adopted-CEO relay forwards this SDK notification unchanged to Hermes's stdio client.
  // connect() precedes initialization; only the client's initialized notification opens this door.
  let toolListAnnounced = false;
  server.server.oninitialized = () => {
    if (toolListAnnounced) return;
    toolListAnnounced = true;
    void server.server.sendToolListChanged().catch(() => {
      process.stderr.write("hermes tool list change notification not sent\n");
    });
  };
  const anchor = options.provenance;
  if (anchor !== undefined) {
    requireToolProvenance(server, (call, extra) => {
      // The connection's authority first, so a channel whose binding moved is refused as stale
      // rather than as a provenance mismatch; then the one call-level question.
      const peer = authenticateMcpPeer(authenticate);
      if (!peer.allowed) return peer as ReturnType<typeof admitHermesProvenance>;
      return admitHermesProvenance(requestMeta(extra), anchor, call);
    });
  }
  const read = (execute: () => Promise<ToolResult> | ToolResult) =>
    guarded(() => {
      const peer = authenticateMcpPeer(authenticate);
      return peer.allowed ? execute() : respond(peer);
    });
  const write = (
    toolName: string,
    args: Record<string, unknown> & { idempotencyKey: string },
    extra: unknown,
    execute: (fingerprint: string) => Promise<ToolResult> | ToolResult,
    durableReplay?: McpMutationRequest["durableReplay"],
    durableReplaySupersedesStored = false,
  ) => guarded(async () => {
    const peer = authenticateMcpPeer(authenticate);
    if (!peer.allowed) return respond(peer);
    return port.mutation.execute(peer.value, args.idempotencyKey, execute, {
      toolName, arguments: args,
      ...(durableReplay === undefined ? {} : { durableReplay }),
      ...(durableReplaySupersedesStored ? { durableReplaySupersedesStored } : {}),
      authority: () => {
        const current = authenticateMcpPeer(authenticate);
        return current.allowed ? port.peerAuthority(peer.value) : current;
      },
      provenance: anchor === undefined ? null : { ...anchor, ...admittedTurnOf(extra) },
    });
  });
  const writeAsOwner = (
    toolName: string,
    args: Record<string, unknown> & { idempotencyKey: string },
    extra: unknown,
    refusal: string,
    execute: (actor: string) => Promise<ToolResult> | ToolResult,
  ) => guarded(() => {
    const peer = authenticateMcpPeer(authenticate);
    if (!peer.allowed) return respond(peer);
    // Check before reserving a key or replaying its result: peers share the owner's channel actor.
    if (admittedTurnOf(extra)?.principal !== "owner") {
      return respond(deny(ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE, refusal));
    }
    return write(toolName, args, extra, () => execute(peer.value.actor));
  });

  server.registerTool(
    "project_get",
    { description: "Project identity, active contract, and CI: declared workflows with their last recorded observation.", inputSchema: { projectId: z.string() }, annotations: READ_ONLY },
    async (args) => read(() => {
      const view = port.projectView(args.projectId);
      return view ? ok(view) : respond(deny(ReasonCode.NOT_FOUND, "unknown project", { projectId: args.projectId }));
    }),
  );

  server.registerTool(
    "cto_entitlement_transfer",
    {
      description: "Record a PENDING move of a project's canonical PRIMARY_CTO entitlement from its current conversation to another running " +
        "conversation. Current CEO only. projectId, fromSessionUuid (the current canonical conversation) and expectedBindingGeneration (the role's " +
        "highest generation) must match exactly; toSessionUuid must never have been entitled. Refused for a retired project, while any execution or " +
        "pipeline attempt of the project's runs is RUNNING, and while another transfer of the project is pending. Until toSessionUuid self-claims, " +
        "the old conversation keeps its entitlement, binding and Buzz path; that claim revokes the old entitlement and binding, stops its session " +
        "and moves its unfinished runs to the new binding. cto_entitlement_transfer_cancel withdraws a pending transfer. Same key replays the recorded result.",
      inputSchema: {
        ...mutation, projectId: z.string().min(1), fromSessionUuid: z.string().min(1), toSessionUuid: z.string().min(1),
        expectedBindingGeneration: z.number().int().nonnegative(),
      },
      annotations: KEYED,
    },
    async (args, extra) => write("cto_entitlement_transfer", args, extra, () => {
      const peer = authenticateMcpPeer(authenticate);
      if (!peer.allowed) return respond(peer);
      return respond(port.transferCanonicalEntitlement({
        projectId: args.projectId, fromSessionUuid: args.fromSessionUuid, toSessionUuid: args.toSessionUuid,
        expectedBindingGeneration: args.expectedBindingGeneration,
      }, peer.value.actor));
    }),
  );

  server.registerTool(
    "cto_entitlement_transfer_cancel",
    {
      description: "Cancel a PENDING (unclaimed) canonical entitlement transfer of a project, by its transferId. Current CEO only. Nothing else " +
        "changes: the project's current canonical conversation never stopped holding it. A claimed or cancelled transfer is refused.",
      inputSchema: { ...mutation, projectId: z.string().min(1), transferId: z.string().min(1) },
      annotations: KEYED,
    },
    async (args, extra) => write("cto_entitlement_transfer_cancel", args, extra, () => {
      const peer = authenticateMcpPeer(authenticate);
      if (!peer.allowed) return respond(peer);
      return respond(port.cancelCanonicalEntitlementTransfer(args.projectId, args.transferId, peer.value.actor));
    }),
  );

  server.registerTool(
    "cto_suspend",
    { description: "Suspend a project on an authenticated owner turn.", inputSchema: { ...mutation, projectId: z.string(), reason: z.string() }, annotations: KEYED },
    async (args, extra) => writeAsOwner("cto_suspend", args, extra,
      "project suspension requires an authenticated owner turn",
      (actor) => port.suspendProject(args.projectId, args.reason, actor).then(respond)),
  );
  server.registerTool(
    "cto_resume",
    { description: "Resume a suspended project.", inputSchema: { ...mutation, projectId: z.string() }, annotations: KEYED },
    async (args, extra) => write("cto_resume", args, extra, () => respond(port.resumeProject(args.projectId))),
  );
  server.registerTool(
    "doctor_run",
    { description: "Run a read-only doctor pass.", inputSchema: { scope: z.enum(["system", "project", "cto", "run", "session", "capacity", "github", "worktree"]).default("system"), target: z.string().optional() } },
    async (args) => read(async () => ok(await port.doctorRun(args.scope, args.target))),
  );

  server.registerTool(
    "repair_execute",
    {
      description: "Run an allowlisted repair. Owner-authorised repairs require owner ingress.",
      inputSchema: { ...mutation, operationId: z.string(), parameters: z.record(z.string()).default({}), authorizedBy: z.enum(["HERMES", "OWNER"]), dryRun: z.boolean().default(true), runId: z.string().nullable().optional() },
      annotations: KEYED,
    },
    async (args, extra) => write("repair_execute", args, extra, async () => {
      if (args.authorizedBy === "OWNER") {
        return respond(deny(ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE, "Hermes MCP cannot assert owner repair authority", { operationId: args.operationId }));
      }
      return respond(await port.executeRepair({
        operationId: args.operationId, parameters: args.parameters, authorizedBy: "HERMES",
        dryRun: args.dryRun, runId: args.runId ?? null,
      }));
    }),
  );

  // agentctl, room_send, github_read and file_read: the CEO's own work in a turn a CTO's or the daemon's message started.
  registerCeoWorkTools(server, port.ceoWork, { read, turnOf: admittedTurnOf });

  return server;
};

/**
 * PRD §28.1 — exactly the Hermes operations, and nothing else. The factory is called
 * only after the local transport has authenticated the peer; identity is not a tool
 * argument, because an MCP caller may assert any string it likes.
 */
export const createHermesServer = (
  port: HermesMcpPort,
  authenticate: McpPeerAuthenticator,
  options: HermesServerOptions = {},
): McpServer => {
  assertHermesMcpPort(port);
  return createHermesServerFromPort(port, authenticate, options);
};
