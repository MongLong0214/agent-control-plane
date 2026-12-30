import { execFileSync } from "node:child_process";

import type { Clock } from "../core/clock.ts";
import { digestOf } from "../core/digest.ts";
import { type Decision, allow, deny, fail } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { OwnerApprovalReceipt, OwnerAuthorityPort } from "../ceo/owner-authority.ts";
import { type AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import { OUTBOX_LIFECYCLE, transition } from "../domain/lifecycles.ts";
import type { MessageKind } from "../outbox/envelope.ts";
import { HOLDER_CLAIMED_KINDS } from "../outbox/envelope.ts";
import { IngressGuard } from "../ingress/ingress-guard.ts";
import { isClean, tryRevParse } from "../git/git.ts";
import type { RepositoryRegistry } from "../registry/repository-registry.ts";
import type { RepoFactoryBootstrapRunner } from "../bootstrap/repo-factory-bootstrap-run.ts";

export type RepairAuthorization = "HERMES" | "OWNER";

/** settle_unknown_turn: a turn claimed this recently may still be answered, so it is not the operator's to settle yet. */
const UNKNOWN_TURN_MIN_AGE_MS = 24 * 60 * 60 * 1000;
/** settle_unknown_turn: the evidence note is short, identifying text, not a transcript. */
const UNKNOWN_TURN_NOTE_MAX = 200;

/** The exact admitted ingress operation used for owner-authorised repair. */
export const REPAIR_OWNER_APPROVAL_OPERATION = "repair_execute";

/** PRD §25.7 — the operation contract every repair must satisfy. */
export interface RepairOperation {
  id: string;
  risk: "LOW" | "MEDIUM" | "HIGH";
  authorization: RepairAuthorization;
  description: string;
  expectedEffect: string;
  undo: string;
  preconditions: string[];
}

export interface RepairRequest {
  operationId: string;
  parameters: Record<string, string>;
  authorizedBy: RepairAuthorization;
  /** Required whenever an OWNER operation is requested: an admitted ingress receipt. */
  ownerApproval?: OwnerApprovalReceipt | null;
  /** @deprecated Identity tuples are never authority; use `ownerApproval`. */
  owner?: { channel: string; actor: string } | null;
  runId?: string | null;
  dryRun: boolean;
}

const assertRepairApproval = (
  request: RepairRequest,
  receipt: OwnerApprovalReceipt,
): Decision<void> => {
  const expectedParameters = {
    operationId: request.operationId,
    parameters: request.parameters,
    dryRun: request.dryRun,
  };
  if (
    receipt.runId !== (request.runId ?? null) ||
    receipt.operation !== REPAIR_OWNER_APPROVAL_OPERATION ||
    receipt.parameterDigest !== digestOf(expectedParameters) ||
    receipt.approved !== true
  ) {
    return deny(
      ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE,
      "owner repair receipt does not bind this exact repair operation",
      {
        operationId: request.operationId,
        receiptOperation: receipt.operation,
        receiptRunId: receipt.runId,
      },
    );
  }
  return allow(ReasonCode.OK, undefined);
};

export interface RepairReceipt {
  operationId: string;
  parameters: Record<string, string>;
  dryRun: boolean;
  authorizedBy: RepairAuthorization;
  preconditionsChecked: Array<{ precondition: string; satisfied: boolean; evidence: unknown }>;
  effect: string;
  changes: number;
  performedAt: string;
  digest: string;
}

/**
 * PRD §25.7 — the doctor diagnoses, repair acts, and the two never merge.
 *
 * Every operation is on an explicit allowlist with a declared risk and authorization
 * level. Anything that could destroy work requires the owner; Hermes may authorise only
 * low-risk cleanup. Dry run is always available and is the default for high risk.
 */
export class RepairService {
  private readonly operations: Readonly<Record<string, RepairOperation>> = {
    retry_outbox: {
      id: "retry_outbox",
      risk: "LOW",
      authorization: "HERMES",
      description: "Reset delivery attempts on pending outbox messages, or only a target's: parameters messageId or roleKey",
      expectedEffect: "pending messages are retried on the next delivery pass",
      undo: "none; delivery remains idempotent",
      preconditions: ["messages are PENDING and unexpired"],
    },
    // A Buzz turn its CTO never answered nor acknowledged stays TURN_OUTCOME_UNKNOWN for good (#1605). This settles the one
    // `nonce` names, with the operator's classification of it and the evidence for that: never on age alone, never in bulk.
    settle_unknown_turn: {
      id: "settle_unknown_turn",
      risk: "LOW",
      authorization: "HERMES",
      description:
        "Settle one Buzz turn whose outcome was never recorded: parameters nonce, classification (INFORMATIONAL or SUPERSEDED) and note (the evidence, e.g. the later event that covered it)",
      expectedEffect:
        "exactly that turn's claim gets settledAt and an OPERATOR_SETTLED_UNKNOWN_TURN settlement with the classification and note, an INGRESS_TURN_SETTLED record is written, and the doctor stops counting it; its owner or peer message, when still SENT, becomes ACKED with it (one EXPIRED or otherwise terminal is left as it is)",
      undo: "none; the claim, its identity, the admitted payload and the message body stay in their rows",
      preconditions: [
        "nonce, classification and note are the only parameters, and nonce names a claimed Buzz turn",
        `classification is INFORMATIONAL or SUPERSEDED, and note is not blank and at most ${UNKNOWN_TURN_NOTE_MAX} characters`,
        "the turn has no repliedAt, noReplyAt or settledAt",
        "the turn was claimed more than 24 hours ago",
        "the turn's message (outbox message_id = its turnRequestId), when there is one, was delivered or is terminal: SENT, ACKED, EXPIRED or REJECTED, never PENDING or IN_FLIGHT; a turn with no such row (a direct-to-CEO request) has nothing left to deliver",
      ],
    },
    clear_repository_drift: {
      id: "clear_repository_drift",
      risk: "MEDIUM",
      authorization: "HERMES",
      description: "Accept the observed head as the new registry baseline",
      expectedEffect: "the drift warning clears; pending candidates stay stale regardless",
      undo: "re-observe the repository",
      preconditions: ["the repository is readable"],
    },
  };

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly audit: AuditLog,
    // Step 4 stubs: the control plane still passes artifacts, claims, worktrees, the write guard and its repair authority.
    _artifacts: unknown,
    _claims: unknown,
    _worktrees: unknown,
    private readonly repositories: RepositoryRegistry,
    _guard: unknown,
    _repairAuthority: unknown,
    private readonly ports: { ownerAuthority: OwnerAuthorityPort; bootstrapRecovery?: unknown },
  ) {}

  catalog(): RepairOperation[] {
    return Object.values(this.operations);
  }

  async execute(request: RepairRequest): Promise<Decision<RepairReceipt>> {
    const operation = this.operations[request.operationId];
    if (!operation) {
      return deny(ReasonCode.REPAIR_NOT_ALLOWLISTED, "unknown repair operation", {
        operationId: request.operationId,
        allowlist: Object.keys(this.operations),
      });
    }
    let ownerReceipt: OwnerApprovalReceipt | null = null;
    if (operation.authorization === "OWNER") {
      if (request.authorizedBy !== "OWNER" || !request.ownerApproval) {
        return deny(
          ReasonCode.REPAIR_REQUIRES_OWNER,
          "this repair can destroy work and requires an admitted owner ingress receipt",
          {
            operationId: operation.id,
            risk: operation.risk,
            authorizedBy: request.authorizedBy,
            actor: request.ownerApproval?.actor ?? request.owner?.actor ?? null,
          },
        );
      }

      const exactApproval = assertRepairApproval(request, request.ownerApproval);
      if (!exactApproval.allowed) return exactApproval;
      const admitted = this.ports.ownerAuthority.assertApproval(request.ownerApproval);
      if (!admitted.allowed) return admitted as Decision<RepairReceipt>;
      ownerReceipt = request.ownerApproval;
    }

    const plan = await this.plan(operation, request);
    if (plan.preconditions.some((precondition) => !precondition.satisfied)) {
      this.audit.record({
        kind: "REPAIR_REFUSED",
        reasonCode: ReasonCode.REPAIR_PRECONDITION_UNMET,
        runId: request.runId ?? null,
        actor: request.authorizedBy,
        evidence: { operationId: operation.id, preconditions: plan.preconditions },
      });
      return deny(ReasonCode.REPAIR_PRECONDITION_UNMET, "repair preconditions are not satisfied", {
        operationId: operation.id,
        preconditions: plan.preconditions,
      });
    }

    if (ownerReceipt) {
      const consumed = this.ports.ownerAuthority.consumeApproval(ownerReceipt, null);
      if (!consumed.allowed) return consumed as Decision<RepairReceipt>;
    }

    const outcome = await plan.perform(request.dryRun);
    // A repair whose effect was refused at the moment of acting changed nothing, and says so.
    if (outcome.refusal !== undefined) {
      this.audit.record({
        kind: "REPAIR_REFUSED",
        reasonCode: outcome.refusal.reasonCode,
        runId: request.runId ?? null,
        actor: request.authorizedBy,
        evidence: { operationId: operation.id, refusal: outcome.refusal.evidence },
      });
      return outcome.refusal;
    }

    return this.recordReceipt(operation, request, plan.preconditions, outcome);
  }

  private recordReceipt(
    operation: RepairOperation,
    request: RepairRequest,
    preconditions: RepairReceipt["preconditionsChecked"],
    outcome: { changes: number; evidence: unknown },
    requireAudit = false,
  ): Decision<RepairReceipt> {
    const receipt: RepairReceipt = {
      operationId: operation.id,
      parameters: request.parameters,
      dryRun: request.dryRun,
      authorizedBy: request.authorizedBy,
      preconditionsChecked: preconditions,
      effect: operation.expectedEffect,
      changes: outcome.changes,
      performedAt: this.clock.nowIso(),
      digest: digestOf({
        operation: operation.id,
        parameters: request.parameters,
        preconditions,
        evidence: outcome.evidence,
      }),
    };

    const recorded = this.audit.record({
      kind: request.dryRun ? "REPAIR_DRY_RUN" : "REPAIR_EXECUTED",
      runId: request.runId ?? null,
      actor: request.authorizedBy,
      evidence: {
        operationId: operation.id,
        risk: operation.risk,
        changes: outcome.changes,
        preconditions,
        target: outcome.evidence,
      },
    });

    if (requireAudit && !recorded.allowed) fail(recorded.reasonCode, recorded.message, recorded.evidence);
    return allow(ReasonCode.OK, receipt);
  }

  private async plan(operation: RepairOperation, request: RepairRequest): Promise<RepairPlan> {
    switch (operation.id) {
      case "retry_outbox": {
        const targeted = this.retryOutboxTarget(operation, request);
        if (targeted !== null) return targeted;
        const pending = this.db.all<{ message_id: string; expires_at: string }>(
          `SELECT message_id, expires_at FROM outbox WHERE status = 'PENDING' AND attempts > 0`,
        );
        const now = this.clock.nowIso();
        const eligible = pending.filter((message) => message.expires_at > now);
        const evidence = {
          pending: pending.map((message) => ({ messageId: message.message_id, expiresAt: message.expires_at })),
          eligibleMessageIds: eligible.map((message) => message.message_id),
        };
        return {
          preconditions: [checked(operation.preconditions[0]!, eligible.length > 0, evidence)],
          perform: async (dryRun) => {
            if (dryRun) return { changes: eligible.length, evidence };
            let changes = 0;
            for (const message of eligible) {
              changes += this.db.run(
                `UPDATE outbox SET attempts = 0, last_error = NULL
                  WHERE message_id = ? AND status = 'PENDING' AND expires_at > ?`,
                [message.message_id, now],
              ).changes;
            }
            return { changes, evidence };
          },
        };
      }
      case "settle_unknown_turn":
        return this.settleUnknownTurn(operation, request);
      case "clear_repository_drift": {
        const identity = request.parameters["identity"];
        const repository = identity ? this.repositories.byIdentity(identity) : null;
        let head: string | null = null;
        let clean = false;
        let probeError: string | null = null;
        if (repository) {
          try {
            head = await tryRevParse(repository.checkoutPath, "HEAD");
            clean = head !== null && await isClean(repository.checkoutPath);
          } catch (err) {
            probeError = safeErrorMessage(err);
          }
        }
        const evidence = {
          identity: identity ?? null,
          found: repository !== null,
          checkoutPath: repository?.checkoutPath ?? null,
          observedHead: head,
          clean,
          probeError,
        };
        return {
          preconditions: [checked(
            operation.preconditions[0]!,
            repository !== null && head !== null && clean && probeError === null,
            evidence,
          )],
          perform: async (dryRun) => {
            const changes = repository && head && repository.driftState !== "IN_SYNC" ? 1 : 0;
            if (!dryRun && repository && head) this.repositories.acknowledgeHead(repository.repositoryId, head);
            return { changes, evidence };
          },
        };
      }
      default:
        throw new Error(`missing repair plan for ${operation.id}`);
    }
  }

  /**
   * retry_outbox scoped to a target: the message `messageId` names, whatever its status, or the undelivered
   * rows of `roleKey`, PENDING or EXPIRED, so an expired one is listed and not hidden (with both, that message
   * only if it is that role's).
   * Null without a target, which keeps the unscoped reset.
   * Only a row a retry can deliver is reset, and every other target row is listed with why not
   * (`retryOutboxRefusal`). The evidence names the target's rows and nothing else.
   */
  private retryOutboxTarget(operation: RepairOperation, request: RepairRequest): RepairPlan | null {
    const messageId = request.parameters["messageId"];
    const roleKey = request.parameters["roleKey"];
    if (messageId === undefined && roleKey === undefined) return null;
    const now = this.clock.nowIso();
    const where = [
      messageId !== undefined ? "message_id = ?" : "status IN ('PENDING', 'EXPIRED')",
      ...(roleKey !== undefined ? ["role_key = ?"] : []),
    ];
    const rows = this.db.all<{
      message_id: string; kind: string; status: string; attempts: number; expires_at: string;
      role_key: string; binding_generation: number; target_session_id: string;
    }>(
      `SELECT message_id, kind, status, attempts, expires_at, role_key, binding_generation, target_session_id
         FROM outbox WHERE ${where.join(" AND ")} ORDER BY created_at, message_id`,
      [...(messageId !== undefined ? [messageId] : []), ...(roleKey !== undefined ? [roleKey] : [])],
    );
    // Keys the audit record keeps: it stores no `messages` and redacts any key ending in `key`.
    const listed = rows.map((row) => ({
      messageId: row.message_id, kind: row.kind, status: row.status, attempts: row.attempts, expiresAt: row.expires_at,
      role: row.role_key, bindingGeneration: row.binding_generation, targetSessionId: row.target_session_id,
      ...retryOutboxRefusal(row, now),
    }));
    const eligible = listed.filter((message) => !("refusal" in message));
    const evidence = {
      target: { messageId: messageId ?? null, role: roleKey ?? null },
      found: rows.length > 0,
      rows: listed,
      eligibleMessageIds: eligible.map((message) => message.messageId),
    };
    return {
      preconditions: [checked(operation.preconditions[0]!, eligible.length > 0, evidence)],
      perform: async (dryRun) => {
        if (dryRun) return { changes: eligible.length, evidence };
        let changes = 0;
        for (const message of eligible) {
          changes += this.db.run(
            `UPDATE outbox SET attempts = 0, last_error = NULL
              WHERE message_id = ? AND status = 'PENDING' AND expires_at > ?`,
            [message.messageId, now],
          ).changes;
        }
        return { changes, evidence };
      },
    };
  }

  /**
   * settle_unknown_turn: as `withdrawBacklogCeoNotice`, every precondition is read again in the transaction that writes, and
   * a turn that no longer reads exactly as the plan saw it is refused with nothing changed. The settlement and its record
   * are `IngressGuard.settleTurn`'s, the one writer of a named settlement; the admitted payload stays in the row.
   */
  private settleUnknownTurn(operation: RepairOperation, request: RepairRequest): RepairPlan {
    const planned = this.readUnknownTurn(operation, request.parameters);
    return {
      preconditions: planned.checks,
      perform: async (dryRun) => {
        if (dryRun) return { changes: planned.acksMessage ? 2 : 1, evidence: planned.evidence };
        const settled = this.db.txDecision((): Decision<void> => {
          const current = this.readUnknownTurn(operation, request.parameters);
          const unmet = current.checks.filter((check) => !check.satisfied).map((check) => check.precondition);
          if (unmet.length > 0 || digestOf(current.evidence) !== digestOf(planned.evidence)) {
            return deny(ReasonCode.REPAIR_PRECONDITION_UNMET, "the turn changed before it was settled; nothing changed", {
              planned: planned.evidence, observed: current.evidence, unmet,
            });
          }
          // The whole delivery closes, as an acknowledgement closes it: a message still SENT for this turn becomes ACKED
          // beside the settlement. Not through `completeForHolder`, whose exact-holder fence refuses a row whose holder
          // session has since gone, which is what an old turn's usually is. An EXPIRED or other terminal row stays.
          if (current.acksMessage) {
            const acked = transition(this.db, OUTBOX_LIFECYCLE, {
              from: ["SENT"], to: "ACKED", set: "acked_at = ?", setParams: [this.clock.nowIso()],
              where: "message_id = ?", params: [current.evidence.turnRequestId],
            });
            if (acked !== 1) {
              return deny(ReasonCode.REPAIR_PRECONDITION_UNMET, "the turn's message was not acknowledged; nothing changed", {
                messageId: current.evidence.turnRequestId, acked,
              });
            }
          }
          return new IngressGuard(this.db, this.clock, this.audit, {}).settleTurn("buzz", current.evidence.nonce, {
            kind: "OPERATOR_SETTLED_UNKNOWN_TURN",
            classification: current.evidence.classification as "INFORMATIONAL" | "SUPERSEDED",
            note: current.evidence.rationale,
          });
        });
        if (!settled.allowed) return { changes: 0, evidence: planned.evidence, refusal: settled as Decision<never> };
        return { changes: planned.acksMessage ? 2 : 1, evidence: planned.evidence };
      },
    };
  }

  private readUnknownTurn(operation: RepairOperation, parameters: Record<string, string>) {
    const nonce = parameters["nonce"] ?? "";
    const classification = parameters["classification"] ?? "";
    const note = (parameters["note"] ?? "").trim();
    const row = this.db.get<{ received_at: string; turn_claim_json: string | null }>(
      `SELECT received_at, turn_claim_json FROM inbound_messages WHERE channel = 'buzz' AND nonce = ?`,
      [nonce],
    );
    let claim: Record<string, unknown> | null = null;
    try {
      const parsed = row?.turn_claim_json ? (JSON.parse(row.turn_claim_json) as unknown) : null;
      claim = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      claim = null;
    }
    const turnRequestId = typeof claim?.["turnRequestId"] === "string" ? claim["turnRequestId"] : null;
    // The owner or peer message this turn was delivered as: its id is the claim's turn request id.
    const message = turnRequestId === null ? undefined : this.db.get<{ kind: string; status: string }>(
      `SELECT kind, status FROM outbox WHERE message_id = ?`, [turnRequestId],
    );
    // The note under `rationale`, which the audit log scrubs rather than refuses: it is free text.
    const evidence = {
      nonce,
      found: row !== undefined,
      claimed: claim !== null,
      turnRequestId,
      messageKind: message?.kind ?? null,
      messageStatus: message?.status ?? null,
      receivedAt: row?.received_at ?? null,
      repliedAt: claim?.["repliedAt"] ?? null,
      noReplyAt: claim?.["noReplyAt"] ?? null,
      settledAt: claim?.["settledAt"] ?? null,
      classification,
      rationale: note,
    };
    const [named, classified, unresolved, old, delivered] = operation.preconditions;
    const claimedBefore = new Date(Date.parse(this.clock.nowIso()) - UNKNOWN_TURN_MIN_AGE_MS).toISOString();
    const checks = [
      checked(named!, Object.keys(parameters).sort().join(",") === "classification,nonce,note" && claim !== null, evidence),
      checked(classified!, (classification === "INFORMATIONAL" || classification === "SUPERSEDED") &&
        note.length > 0 && note.length <= UNKNOWN_TURN_NOTE_MAX, evidence),
      checked(unresolved!, claim !== null && claim["repliedAt"] === undefined && claim["noReplyAt"] === undefined &&
        claim["settledAt"] === undefined, evidence),
      checked(old!, row !== undefined && row.received_at < claimedBefore, evidence),
      // A message not yet delivered can still be shown to the CTO (`windowBacklog` reads PENDING rows), so settling its turn
      // would close an instruction the CTO may yet act on.
      checked(delivered!, message === undefined || ["SENT", "ACKED", "EXPIRED", "REJECTED"].includes(message.status), evidence),
    ];
    const acksMessage = message?.status === "SENT" && HOLDER_CLAIMED_KINDS.has(message.kind as MessageKind);
    return { evidence, checks, acksMessage };
  }

}

interface RepairPlan {
  preconditions: RepairReceipt["preconditionsChecked"];
  /** `refusal` when the effect itself was refused at the moment of acting: nothing changed. */
  perform(dryRun: boolean): Promise<{ changes: number; evidence: unknown; refusal?: Decision<never> }>;
}

/** Step 4 leftover: only `bootstrap/cancelled-reservation-release.ts` still names this; it goes with `bootstrap/`. */
export type BootstrapCheckoutRecoveryPort = Pick<
  RepoFactoryBootstrapRunner,
  "inspectReservationRelease" | "releaseReservation" | "recordReleaseInDoubt"
>;

const checked = (precondition: string, satisfied: boolean, evidence: unknown): RepairReceipt["preconditionsChecked"][number] => ({
  precondition,
  satisfied,
  evidence,
});

/**
 * #1442 — why `retry_outbox` cannot deliver an outbox row, or null when it can: a holder-claimed kind is
 * delivered by its holder's Buzz channel, never by the delivery pass; an expired row is never resent; and a row
 * with no failed attempt is the delivery pass's to send.
 */
export const retryOutboxRefusal = (
  row: { kind: string; status: string; attempts: number; expires_at: string },
  now: string,
): { refusal: string; reason: string } | null => {
  if ((HOLDER_CLAIMED_KINDS as ReadonlySet<string>).has(row.kind)) {
    return {
      refusal: "HOLDER_CLAIMED",
      reason: `a ${row.kind} is delivered by its holder's Buzz channel, and a retry cannot deliver it`,
    };
  }
  if (row.status === "EXPIRED" || (row.status === "PENDING" && row.expires_at <= now)) {
    return { refusal: "EXPIRED", reason: `it expired at ${row.expires_at}, and an expired message is never resent` };
  }
  if (row.status !== "PENDING") return { refusal: "NOT_PENDING", reason: `it is ${row.status}, not PENDING` };
  if (row.attempts === 0) return { refusal: "NO_FAILED_ATTEMPT", reason: "no delivery attempt has failed; the delivery pass sends it" };
  return null;
};

/**
 * #1096 — the live processes whose command line carries the worker session's id. It observes and signals nothing.
 * Step 4 leftover: only `run/worker-orphan-routing.ts` still calls it; it goes with `run/`.
 */
export const liveWorkerSessionCarriers = (
  db: Db,
  workerSessionId: string | null,
): { carriers: number[]; error: string | null } => {
  const incarnation = workerSessionId
    ? db.get<{ incarnation: string }>(`SELECT incarnation FROM sessions WHERE session_id = ?`, [workerSessionId])?.incarnation
    : undefined;
  // Claude carries the session as `--session-id <id>`. A Codex worker carries the same id as
  // the argv element after `--thread-source`. Either way it is one whole argument.
  const token = incarnation?.split("#", 1)[0] ?? "";
  return token === "" ? { carriers: [], error: "the worker session's id is unknown" } : processesCarrying(token);
};

/**
 * #1096 — live processes whose command line carries `token` as one whole argument, read from `ps`. It
 * observes and signals nothing; any failure to read the table is an error, never an empty answer.
 */
const processesCarrying = (token: string): { carriers: number[]; error: string | null } => {
  let listing: string;
  try {
    listing = execFileSync("/bin/ps", ["-axww", "-o", "pid=,command="], {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err) {
    return { carriers: [], error: safeErrorMessage(err) };
  }
  const carriers: number[] = [];
  for (const line of listing.split("\n")) {
    const [pid, ...command] = line.trim().split(/\s+/);
    if (command.includes(token) && Number(pid) !== process.pid) carriers.push(Number(pid));
  }
  return { carriers, error: null };
};

const safeErrorMessage = (err: unknown): string => {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/[\r\n\t]/g, " ").slice(0, 500);
};
