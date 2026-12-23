import type { Db } from "../db/database.ts";
import { type Decision, allow, deny } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { ExecutionMode, RunKind, RunState, type RunRow } from "../domain/types.ts";
import type { HermesAdmittedTurn } from "../mcp/hermes-provenance.ts";
import { type CtoMcpSource, createCtoMcpPort } from "../mcp/cto-server.ts";
import type { RunEngine } from "../run/run-engine.ts";
import { type BriefPublicText, compileBootstrapBrief } from "./bootstrap-brief.ts";

/**
 * A new project from the CEO's brief, in one call. ACP staffs and pins the run's BOOTSTRAP_CTO exactly as a
 * dispatch does, but sends it no RUN_DISPATCH, so no turn of it runs. ACP then makes the two submissions that
 * owner would make, in process and through the same functions its tools call — `plan_submit`'s inline path
 * and `result_submit`'s pipeline — with that owner's session and generation, so the freeze, CONFIRM, the
 * GitHub runner and activation see the owner they expect. Nothing else changes after CONFIRM.
 *
 * Any refusal after the run exists cancels it, so nothing half-made is left and the repository is free for
 * the next try. A corrected brief for a run waiting for CONFIRM goes through the same two submissions under
 * the same operation id, superseding the earlier candidate.
 */

/** The audit kind that says ACP, not a session, submitted a run's PLAN and result from the CEO's brief. */
export const BOOTSTRAP_BRIEF_SUBMITTED = "BOOTSTRAP_BRIEF_SUBMITTED";

const RESULT_SUMMARY = "ACP compiled this PLAN from the CEO's brief.";
const RECOMMENDATION = "CONFIRM to create the repository.";

const ENDED_STATES = Object.freeze(["COMPLETED", "FAILED", "CANCELLED"]);

/**
 * The live project-less bootstrap run, other than `exceptRunId`, whose current PLAN creates `identity`; null
 * when there is none. A second PLAN for the same repository is refused with this run's id.
 */
export const liveBootstrapRunFor = (db: Pick<Db, "get">, identity: string, exceptRunId: string | null): string | null =>
  db.get<{ run_id: string }>(
    `SELECT r.run_id FROM runs r JOIN run_artifacts a ON a.run_id = r.run_id AND a.kind = 'PLAN' AND a.superseded = 0
      WHERE r.kind = 'PROJECT_BOOTSTRAP' AND r.project_id IS NULL AND r.state NOT IN (${ENDED_STATES.map(() => "?").join(",")})
        AND r.run_id <> ? AND lower(json_extract(a.content_json, '$.projectManifest.repositories[0].remote')) = lower(?)
      LIMIT 1`,
    [...ENDED_STATES, exceptRunId ?? "", identity],
  )?.run_id ?? null;

/** Whether ACP planned this run from the CEO's brief: its owner never runs a turn. */
export const plannedFromBrief = (db: Pick<Db, "get">, runId: string): boolean =>
  db.get(`SELECT 1 AS hit FROM audit_events WHERE run_id = ? AND kind = ? LIMIT 1`, [runId, BOOTSTRAP_BRIEF_SUBMITTED]) !== undefined;

export const repositoryInUse = (runId: string, identity: string): Decision<never> =>
  deny(ReasonCode.CONFLICT, `run ${runId} is already a live bootstrap of ${identity}; finish or cancel it first`, {
    refusal: "BOOTSTRAP_REPOSITORY_IN_USE", heldByRunId: runId, repositoryIdentity: identity,
  });

export interface BriefRunAnswer {
  runId: string;
  candidateSnapshotDigest: string;
  repository: string;
  readme: string;
  issues: Array<{ title: string; body: string }>;
}

export interface BriefRunInput {
  brief: unknown;
  contract: Parameters<RunEngine["create"]>[0]["contract"];
  executionMode?: ExecutionMode;
  hermesTurn?: HermesAdmittedTurn;
}

const answerOf = (runId: string, candidateSnapshotDigest: string, repository: string, text: BriefPublicText): BriefRunAnswer => ({
  runId, candidateSnapshotDigest, repository, readme: text.readme,
  issues: text.issues.map(({ title, body }) => ({ title, body })),
});

export class BootstrapBriefRunner {
  constructor(private readonly source: CtoMcpSource) {}

  /** `run_create` with a brief: a run at READY_FOR_CEO_REVIEW, or a refusal that left nothing behind. */
  async create(input: BriefRunInput): Promise<Decision<BriefRunAnswer>> {
    // Compiled first, before anything exists: a brief that does not compile creates nothing.
    const probe = compileBootstrapBrief({ runId: "run_brief-probe", brief: input.brief });
    if (!probe.allowed) return probe;
    const held = liveBootstrapRunFor(this.source.db, probe.value.repository, null);
    if (held) return repositoryInUse(held, probe.value.repository);
    const created = this.source.runs.create({
      kind: RunKind.PROJECT_BOOTSTRAP,
      executionMode: input.executionMode ?? ExecutionMode.STANDARD,
      contract: input.contract,
      ...(input.hermesTurn === undefined ? {} : { hermesTurn: input.hermesTurn }),
    });
    if (!created.allowed) return created as Decision<never>;
    const runId = created.value.runId;
    const dispatched = await this.source.runs.dispatch(runId, {
      silentOwner: true, ...(input.hermesTurn === undefined ? {} : { hermesTurn: input.hermesTurn }),
    });
    if (!dispatched.allowed) return this.#cancelled(runId, dispatched);
    return this.#guarded(runId, () => this.#submit(dispatched.value, input.brief));
  }

  /** A corrected brief for a run ACP planned from a brief and that waits for CONFIRM. */
  async revise(runId: string, brief: unknown): Promise<Decision<BriefRunAnswer>> {
    const run = this.source.runs.get(runId);
    if (!run) return deny(ReasonCode.NOT_FOUND, "unknown run", { runId });
    if (!this.source.audit.forRun(runId).some((row) => row.kind === BOOTSTRAP_BRIEF_SUBMITTED)) {
      return deny(ReasonCode.INVALID_ARGUMENT, "only a run ACP planned from a brief takes a corrected brief", { runId, refusal: "BRIEF_RUN_REQUIRED" });
    }
    if (run.state !== RunState.READY_FOR_CEO_REVIEW) {
      return deny(ReasonCode.RUN_TRANSITION_ILLEGAL, `a corrected brief is accepted while the run waits for CONFIRM, not while it is ${run.state}`, { runId, state: run.state });
    }
    const probe = compileBootstrapBrief({ runId, brief });
    if (!probe.allowed) return probe;
    const reopened = this.source.runs.invalidateCandidate(runId, "the CEO corrected the bootstrap brief", { correctedBrief: true }, false);
    if (!reopened.allowed) return this.#cancelled(runId, reopened);
    return this.#guarded(runId, () => this.#submit(reopened.value, brief));
  }

  /** A submission that throws instead of refusing still cancels the run, so the repository is free again. */
  async #guarded(runId: string, submit: () => Promise<Decision<BriefRunAnswer>>): Promise<Decision<BriefRunAnswer>> {
    try {
      return await submit();
    } catch (error) {
      return this.#cancelled(runId, deny(ReasonCode.INTERNAL_ERROR, `planning the brief failed: ${error instanceof Error ? error.message : String(error)}`, { runId }));
    }
  }

  async #submit(run: RunRow, brief: unknown): Promise<Decision<BriefRunAnswer>> {
    const runId = run.runId;
    const compiled = compileBootstrapBrief({ runId, brief });
    if (!compiled.allowed) return this.#cancelled(runId, compiled);
    const held = liveBootstrapRunFor(this.source.db, compiled.value.repository, runId);
    if (held) return this.#cancelled(runId, repositoryInUse(held, compiled.value.repository));
    if (run.ownerSessionId === null || run.ownerBindingGeneration === null) {
      return this.#cancelled(runId, deny(ReasonCode.RUN_OWNER_NOT_PINNED, "the run has no pinned owner", { runId }));
    }
    const port = createCtoMcpPort(this.source);
    const planned = port.submitBootstrapPlan(runId, compiled.value.plan, compiled.value.tasks);
    if (!planned.allowed) return this.#cancelled(runId, planned);
    // No await between the PLAN and the result: no recovery pass can see a PLAN without a result.
    const result = await this.source.pipeline.submitResult({
      runId, ownerSessionId: run.ownerSessionId, ownerBindingGeneration: run.ownerBindingGeneration,
      resultSummary: RESULT_SUMMARY, recommendation: RECOMMENDATION,
    });
    if (!result.allowed) return this.#cancelled(runId, result);
    if (result.value.stage !== "COMPLETED_REVIEW") {
      return this.#cancelled(runId, deny(ReasonCode.INVALID_ARGUMENT, `the compiled PLAN did not reach CEO review (${result.value.stage})`, {
        runId, refusal: "BRIEF_NOT_AT_CEO_REVIEW", stage: result.value.stage,
        ...("reasonCode" in result.value ? { reasonCode: result.value.reasonCode } : {}),
      }));
    }
    const snapshotDigest = result.value.snapshotDigest;
    this.source.audit.record({
      kind: BOOTSTRAP_BRIEF_SUBMITTED, runId, sessionId: run.ownerSessionId, roleKey: run.ownerRoleKey,
      evidence: { by: "ACP", from: "CEO brief", bootstrapOperationId: compiled.value.bootstrapOperationId,
        repositoryIdentity: compiled.value.repository, candidateSnapshotDigest: snapshotDigest },
    });
    return allow(ReasonCode.OK, answerOf(runId, snapshotDigest, compiled.value.repository, compiled.value.publicText));
  }

  /** The refusal, after the run is cancelled so that nothing half-made is left. */
  #cancelled<T>(runId: string, refusal: Decision<unknown>): Decision<T> {
    const cancelled = this.source.runs.cancel(runId, "the CEO's brief could not be planned");
    return deny(refusal.reasonCode, refusal.allowed ? "refused" : refusal.message, {
      ...(refusal.allowed ? {} : refusal.evidence), runId, runCancelled: cancelled.allowed,
    });
  }
}
