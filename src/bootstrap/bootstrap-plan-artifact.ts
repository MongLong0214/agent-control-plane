import { digestOf, sha256 } from "../core/digest.ts";
import { allow, deny, type Decision } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { Db } from "../db/database.ts";
import { Role, roleKeyFor, type RoleBinding } from "../domain/types.ts";
import type { AuthenticatedMcpPeer } from "../mcp/shared.ts";
import type { HermesAdmittedTurn } from "../mcp/hermes-provenance.ts";
import type { BindingRegistry } from "../session/binding-registry.ts";

/**
 * The stored rows of the hand-carried bootstrap PLAN input that earlier runs used (stage, attach, resume
 * review). Nothing writes them any more; they are still read so old runs' artifacts and messages keep their
 * meaning. A new project's PLAN comes inline from `plan_submit` or from the CEO's brief.
 */
export const BOOTSTRAP_PLAN_INPUT_SCHEMA = "acp.bootstrap-plan-input.v1";
export const BOOTSTRAP_PLAN_CANDIDATE_SCHEMA = "acp.bootstrap-plan-candidate.v1";
interface PlanAttachment {
  schema: typeof BOOTSTRAP_PLAN_INPUT_SCHEMA;
  runId: string;
  contractDigest: string;
  sha256: string;
  bodyBase64: string;
}
export const isBootstrapPlanAttachment = (content: unknown): content is PlanAttachment =>
  typeof content === "object" && content !== null && "schema" in content && content.schema === BOOTSTRAP_PLAN_INPUT_SCHEMA;
/** Both input subtypes share HANDOFF storage but are never activation handoff packages. */
export const isBootstrapPlanInputArtifact = (content: unknown): boolean => isBootstrapPlanAttachment(content)
  || (typeof content === "object" && content !== null && "schema" in content && (content.schema === BOOTSTRAP_PLAN_CANDIDATE_SCHEMA || content.schema === "acp.bootstrap-review-evidence-candidate.v1" || content.schema === "acp.bootstrap-review-evidence-attached.v1" || content.schema === "acp.bootstrap-review-context.v1"));

/** The complete attachment identity check also runs before MCP argument validation and replay. */
export const bootstrapPlanAttachAuthority = (
  source: { bindings: Pick<BindingRegistry, "active"> }, peer: AuthenticatedMcpPeer, turn: HermesAdmittedTurn | undefined,
): Decision<{ ceo: RoleBinding; turn: HermesAdmittedTurn }> => {
  const ceo = source.bindings.active(roleKeyFor(Role.CEO));
  if (!peer.sessionId || !peer.sessionIncarnation || !ceo || ceo.sessionId !== peer.sessionId
      || ceo.sessionIncarnation !== peer.sessionIncarnation || (turn?.principal !== "owner" && turn?.principal !== "peer")) {
    return deny(ReasonCode.MCP_PEER_UNAUTHENTICATED, "attaching input requires the current CEO's authenticated Hermes owner or peer turn");
  }
  return allow(ReasonCode.OK, { ceo, turn });
};

/** Exact attachment identity and bytes, also checked at outbox receipt/claim and handover. */
export const resumeReviewAttachmentMatches = (
  db: Pick<Db, "get" | "all">, runId: string, payload: unknown,
): boolean => {
  try {
    const p = payload as { runId: string; contractDigest: string; bootstrapPlanDigest: string; attachmentDigest: string };
    if (p.runId !== runId) return false;
    const run = db.get<{ contract_digest: string }>("SELECT contract_digest FROM runs WHERE run_id = ?", [runId]);
    if (!run || run.contract_digest !== p.contractDigest) return false;
    const rows = db.all<{ digest: string; content_json: string }>(
      `SELECT digest, content_json FROM run_artifacts WHERE run_id = ? AND kind = 'HANDOFF' AND superseded = 0
        ORDER BY created_at DESC, rowid DESC`, [runId]);
    const attachments = rows.map(a => ({ digest: a.digest, content: JSON.parse(a.content_json) as PlanAttachment }))
      .filter(a => isBootstrapPlanAttachment(a.content));
    if (attachments.length !== 1) return false;
    const a = attachments[0]!;
    const bytes = Buffer.from(a.content.bodyBase64, "base64");
    return a.digest === p.attachmentDigest && digestOf(a.content) === a.digest
      && a.content.runId === runId && a.content.contractDigest === p.contractDigest
      && a.content.sha256 === p.bootstrapPlanDigest && sha256(bytes) === p.bootstrapPlanDigest
      && bytes.toString("base64") === a.content.bodyBase64
      && Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes)
      && JSON.parse(bytes.toString("utf8")).runId === runId
      && !!db.get(`SELECT 1 FROM audit_events WHERE run_id = ? AND kind = 'BOOTSTRAP_PLAN_ATTACHED'
        AND json_extract(evidence_json, '$.digest') = ? AND json_extract(evidence_json, '$.payloadDigest') = ?`,
      [runId, a.digest, p.bootstrapPlanDigest]);
  } catch { return false; }
};
