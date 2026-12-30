import type { RoleBinding } from "./types.ts";

/**
 * A model the owner retired: since 2026-12-12 every GPT model but `gpt-6.3-astra` (earlier: `gpt-6.1-*`, 2026-11-21).
 * Nothing is staffed, reviewed or launched on one; what still names one is refused or released, and the replacement is
 * `gpt-6.3-astra`. Claude models are not GPT models and are never retired here.
 */
export const isRetiredModel = (model: string): boolean => model.startsWith("gpt-") && model !== "gpt-6.3-astra";

/**
 * The retired session a binding runs on, or null: not retired, or no such session. A binding runs on its
 * live session (`sessionId`, which a same-generation runtime move changes), never on the one its assignment
 * row first recorded. Read for a task's worker through `currentBindingOf`.
 */
export const retiredSessionOf = (
  binding: { readonly sessionId: string },
  sessions: { get(sessionId: string): { readonly provider: string; readonly model: string } | null | undefined },
): { provider: string; model: string } | null => {
  const session = sessions.get(binding.sessionId);
  return session && isRetiredModel(session.model) ? { provider: session.provider, model: session.model } : null;
};

/**
 * #1486 — a role's newest binding as it runs, with the retired runtime it runs on (`retiredSessionOf`), or null
 * when the role was never held. Read through `latest`, on the session the binding last ran, ACTIVE or revoked:
 * `history` keeps the session its row first recorded, which a same-generation move leaves behind. Staffing,
 * `contract_get` and the standard work continuation read a task's worker through this alone, so none of them
 * judges a session the others do not.
 */
export const currentBindingOf = (
  roleKey: string,
  bindings: { latest(roleKey: string): RoleBinding | null },
  sessions: Parameters<typeof retiredSessionOf>[1],
): { binding: RoleBinding; retired: { provider: string; model: string } | null } | null => {
  const binding = bindings.latest(roleKey);
  return binding === null ? null : { binding, retired: retiredSessionOf(binding, sessions) };
};

