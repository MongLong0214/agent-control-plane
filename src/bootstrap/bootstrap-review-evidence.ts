import { deny } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { AuthenticatedMcpPeer } from "../mcp/shared.ts";
import type { HermesAdmittedTurn } from "../mcp/hermes-provenance.ts";
import type { BindingRegistry } from "../session/binding-registry.ts";
import { bootstrapPlanAttachAuthority } from "./bootstrap-plan-artifact.ts";

export { BOOTSTRAP_REVIEW_EVIDENCE_MAX_BYTES } from "../core/mcp-limits.ts";

/** The current authenticated CEO, as `review_evidence_attach` requires it. */
export const reviewEvidenceAttachAuthority = (source: { bindings: Pick<BindingRegistry, "active"> }, peer: AuthenticatedMcpPeer, turn: HermesAdmittedTurn | undefined): ReturnType<typeof bootstrapPlanAttachAuthority> => {
  const identity = bootstrapPlanAttachAuthority(source, peer, turn);
  if (!identity.allowed) return identity;
  if (peer.binding && (peer.binding.roleKey !== identity.value.ceo.roleKey
      || peer.binding.bindingGeneration !== identity.value.ceo.bindingGeneration)) {
    return deny(ReasonCode.BINDING_GENERATION_STALE, "review evidence attachment requires the current authenticated CEO binding");
  }
  return identity;
};
